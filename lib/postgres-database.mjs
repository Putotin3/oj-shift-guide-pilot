import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

const { Pool, types } = pg;
// Shared by every runtime instance, including implicit one-statement mutations.
const WRITE_LOCK = '742193580921';
const UTC_TEXT = "to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')";
const ASCII_UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const ASCII_LOWER = 'abcdefghijklmnopqrstuvwxyz';
const SESSION_INIT = "SET search_path TO guidepay, pg_catalog; SET TIME ZONE 'UTC'; SET statement_timeout = '30s'; SET lock_timeout = '10s'";
const SQL_KEYWORDS = new Set('SELECT DISTINCT ALL FROM WHERE AND OR NOT IS NULL TRUE FALSE IN LIKE BETWEEN EXISTS JOIN LEFT RIGHT INNER OUTER CROSS ON AS GROUP BY HAVING ORDER ASC DESC LIMIT OFFSET UNION INTERSECT EXCEPT INSERT INTO VALUES UPDATE SET DELETE RETURNING CONFLICT DO NOTHING CREATE ALTER DROP TABLE SCHEMA IF PRIMARY KEY REFERENCES CHECK DEFAULT GENERATED ALWAYS IDENTITY BIGINT INTEGER TEXT REAL NUMERIC CASE WHEN THEN ELSE END COLLATE WITH RECURSIVE TRUNCATE CASCADE RESTRICT'.split(' '));

function adapterError(code, message) {
  return Object.assign(new Error(message), { code });
}

function safeError(error) {
  if (error?.code?.startsWith?.('GUIDEPAY_')) return error;
  const code = /^[A-Z0-9]{5}$/.test(error?.code || '') ? error.code : 'GUIDEPAY_DATABASE_ERROR';
  const message = code === '23505' ? 'UNIQUE constraint violation' : `Database operation failed (${code})`;
  const sanitized = adapterError(code, message);
  if (code === '23505' && ['uq_reviews_company_url', 'uq_transport_user_tour'].includes(error?.constraint)) sanitized.constraint = error.constraint;
  return sanitized;
}

function tokenize(sql) {
  const tokens = [];
  for (let i = 0; i < sql.length;) {
    const start = i;
    let kind = 'symbol';
    const c = sql[i];
    if (/\s/.test(c)) { kind = 'space'; while (/\s/.test(sql[i] || '') && i < sql.length) i++; }
    else if (sql.startsWith('--', i)) { kind = 'comment'; i = sql.indexOf('\n', i); if (i < 0) i = sql.length; }
    else if (sql.startsWith('/*', i)) {
      kind = 'comment'; i += 2; let depth = 1;
      while (i < sql.length && depth) { if (sql.startsWith('/*', i)) { depth++; i += 2; } else if (sql.startsWith('*/', i)) { depth--; i += 2; } else i++; }
      if (depth) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Unclosed SQL comment');
    } else if (c === "'" || c === '"') {
      kind = c === "'" ? 'literal' : 'identifier'; i++; let closed = false;
      while (i < sql.length) { if (sql[i++] === c) { if (sql[i] === c) i++; else { closed = true; break; } } }
      if (!closed) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Unclosed SQL quote');
    } else if (c === '$' && /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(i))) {
      kind = 'literal'; const tag = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)[0];
      i = sql.indexOf(tag, i + tag.length); if (i < 0) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Unclosed dollar quote'); i += tag.length;
    } else if (/\d/.test(c)) { kind = 'number'; const number = sql.slice(i).match(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/)[0]; i += number.length; }
    else if (/[A-Za-z_]/.test(c)) { kind = 'word'; i++; while (/[A-Za-z0-9_]/.test(sql[i] || '') && i < sql.length) i++; }
    else if (c === '$' && /\d/.test(sql[i + 1] || '')) { kind = 'parameter'; i += 2; while (/\d/.test(sql[i] || '') && i < sql.length) i++; }
    else { i += ['<=', '>=', '<>', '!=', '||', '::'].includes(sql.slice(i, i + 2)) ? 2 : 1; }
    tokens.push({ kind, text: sql.slice(start, i) });
  }
  return tokens;
}

/** Translate only the runtime's deliberately supported SQLite SQL subset. */
export function compileSql(sql) {
  if (typeof sql !== 'string' || !sql.trim()) throw adapterError('GUIDEPAY_SQL_DIALECT', 'SQL must be nonempty text');
  const raw = tokenize(sql);
  let parameterCount = 0;
  if (raw.some(t => t.kind === 'parameter') && raw.some(t => t.text === '?' && t.kind === 'symbol')) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Mixed SQL parameter styles');
  for (const t of raw) if (t.kind === 'symbol' && t.text === '?') { t.kind = 'parameter'; t.text = `$${++parameterCount}`; }
  const originalParameterCount = parameterCount || Math.max(0, ...raw.filter(t => t.kind === 'parameter').map(t => Number(t.text.slice(1))));
  const tokens = raw.filter(t => t.kind !== 'space' && t.kind !== 'comment');
  const word = (i, value) => tokens[i]?.kind === 'word' && tokens[i].text.toUpperCase() === value;
  let ignore = false;
  if (word(0, 'INSERT') && word(1, 'OR')) {
    if (!word(2, 'IGNORE')) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Unsupported INSERT OR behavior');
    tokens.splice(1, 2); ignore = true;
  }
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== 'word') continue;
    const name = tokens[i].text.toUpperCase();
    if (['PRAGMA', 'SQLITE_MASTER', 'SQLITE_SCHEMA', 'AUTOINCREMENT', 'STRFTIME', 'JULIANDAY', 'IFNULL', 'GROUP_CONCAT', 'ROWID', 'LAST_INSERT_ROWID', 'REPLACE', 'GLOB'].includes(name)) throw adapterError('GUIDEPAY_SQL_DIALECT', `Unsupported SQLite construct: ${name}`);
    if (name === 'CURRENT_TIMESTAMP') tokens[i] = { kind: 'expression', text: UTC_TEXT };
    if (['DATE', 'DATETIME', 'MAX', 'MIN'].includes(name) && tokens[i + 1]?.text === '(') {
      let depth = 1, end = i + 2, commas = 0;
      for (; end < tokens.length && depth; end++) { if (tokens[end].text === '(') depth++; else if (tokens[end].text === ')') depth--; else if (depth === 1 && tokens[end].text === ',') commas++; }
      if (depth) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Unclosed SQL function');
      if (name === 'MAX' || name === 'MIN') { if (commas) tokens[i].text = name === 'MAX' ? 'GREATEST' : 'LEAST'; continue; }
      if (commas) throw adapterError('GUIDEPAY_SQL_DIALECT', 'SQLite date modifiers are unsupported');
      const arg = tokens.slice(i + 2, end - 1);
      const isNow = arg.length === 1 && arg[0].kind === 'literal' && arg[0].text.toLowerCase() === "'now'";
      if (!isNow && !(arg.length === 1 && ['word', 'identifier', 'parameter', 'literal'].includes(arg[0].kind)) && !(arg.length === 3 && arg[1].text === '.' && ['word', 'identifier'].includes(arg[0].kind) && ['word', 'identifier'].includes(arg[2].kind))) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Unsupported SQLite date argument');
      const expression = isNow ? "statement_timestamp() AT TIME ZONE 'UTC'" : `(NULLIF((${arg.map(t => t.text).join(' ')})::text, '')::timestamptz AT TIME ZONE 'UTC')`;
      const format = name === 'DATE' ? 'YYYY-MM-DD' : 'YYYY-MM-DD HH24:MI:SS';
      tokens.splice(i, end - i, { kind: 'expression', text: `to_char(${expression}, '${format}')` });
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    if (word(i, 'LIKE')) {
      let start = i - 1;
      if (tokens[start - 1]?.text === '.') start -= 2;
      if (!['word', 'identifier'].includes(tokens[start]?.kind) || !['parameter', 'literal'].includes(tokens[i + 1]?.kind)) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Only simple LIKE comparisons are supported');
      const left = tokens.slice(start, i).map(t => t.text).join(' '), right = tokens[i + 1].text;
      const fold = value => `translate((${value})::text, '${ASCII_UPPER}', '${ASCII_LOWER}')`;
      tokens.splice(start, i + 2 - start, { kind: 'expression', text: `${fold(left)} LIKE ${fold(right)}` }); i = start; continue;
    }
    if (!word(i, 'COLLATE')) continue;
    if (!word(i + 1, 'NOCASE') || tokens[i - 2]?.text !== '=' || !['word', 'identifier', 'parameter', 'literal'].includes(tokens[i - 1]?.kind)) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Only simple NOCASE equality is supported');
    let start = i - 3;
    if (tokens[start - 1]?.text === '.') start -= 2;
    if (!['word', 'identifier'].includes(tokens[start]?.kind)) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Unsupported NOCASE expression');
    const left = tokens.slice(start, i - 2).map(t => t.text).join(' '), right = tokens[i - 1].text;
    const fold = value => `translate((${value})::text, '${ASCII_UPPER}', '${ASCII_LOWER}')`;
    tokens.splice(start, i + 2 - start, { kind: 'expression', text: `${fold(left)} = ${fold(right)}` }); i = start;
  }
  if (ignore) {
    if (tokens.some((t, i) => t.text.toUpperCase() === 'ON' && word(i + 1, 'CONFLICT'))) throw adapterError('GUIDEPAY_SQL_DIALECT', 'Conflicting INSERT conflict clauses');
    if (tokens.at(-1)?.text === ';') tokens.pop();
    tokens.push({ kind: 'expression', text: 'ON CONFLICT DO NOTHING' });
  }
  // The application's schema uses lower snake_case; mixed-case SQL identifiers
  // are its SQLite result aliases. PostgreSQL otherwise folds these row keys.
  for (let i = 0; i < tokens.length; i++) { const token = tokens[i]; if (token.kind === 'word' && /[a-z]/.test(token.text) && /[A-Z]/.test(token.text) && !SQL_KEYWORDS.has(token.text.toUpperCase()) && tokens[i + 1]?.text !== '(') { token.kind = 'identifier'; token.text = `"${token.text}"`; } }
  const result = tokens.map(t => t.text).join(' ');
  return { sql: result, parameterCount: originalParameterCount, hasReturning: tokens.some((_, i) => word(i, 'RETURNING')), insertTable: word(0, 'INSERT') && word(1, 'INTO') && tokens[2]?.kind === 'word' ? tokens[2].text.toLowerCase() : null };
}

export function buildPoolOptions({ connectionString, allowInsecureLocalTest = false, sslCa, env = process.env } = {}) {
  let url;
  try { url = new URL(connectionString); } catch { throw adapterError('GUIDEPAY_DATABASE_CONFIG', 'A valid Postgres connection URL is required'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname.slice(1)) throw adapterError('GUIDEPAY_DATABASE_CONFIG', 'A valid Postgres connection URL is required');
  // pg's URL parser can override a separately supplied TLS configuration.
  for (const key of url.searchParams.keys()) if (/^ssl/i.test(key)) throw adapterError('GUIDEPAY_DATABASE_CONFIG', 'Configure TLS through verified adapter options, not URL parameters');
  for (const key of url.searchParams.keys()) if (key !== 'application_name') throw adapterError('GUIDEPAY_DATABASE_CONFIG', 'Unsupported connection URL parameter');
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  if (allowInsecureLocalTest && (!loopback || env.NODE_ENV === 'production')) throw adapterError('GUIDEPAY_DATABASE_CONFIG', 'Insecure test connections require loopback outside production');
  const customTypes = { getTypeParser(oid, format) {
    if (format !== 'binary' && oid === 20) return value => { const n = Number(value); if (!Number.isSafeInteger(n)) throw adapterError('GUIDEPAY_DATABASE_RANGE', 'Database integer exceeds safe range'); return n; };
    if (format !== 'binary' && oid === 1700) return value => { const n = Number(value); if (!Number.isFinite(n)) throw adapterError('GUIDEPAY_DATABASE_RANGE', 'Database numeric exceeds safe range'); return n; };
    return types.getTypeParser(oid, format);
  } };
  return { connectionString: url.toString(), max: 4, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000, statement_timeout: 30000, query_timeout: 35000, options: '-c timezone=UTC -c lock_timeout=10000', ssl: allowInsecureLocalTest ? false : { rejectUnauthorized: true, ...(sslCa ? { ca: sslCa } : {}) }, types: customTypes };
}

export function createPostgresDatabase(options = {}) {
  const pool = options.pool || new Pool(buildPoolOptions(options));
  const context = new AsyncLocalStorage();
  const identityColumns = new Map();
  let closed = false;
  let idlePoolError = false;
  let savepointCounter = 0;
  pool.on?.('error', () => { idlePoolError = true; });

  async function query(client, sql, parameters = []) {
    try { return await client.query(sql, parameters); } catch (error) { const state = context.getStore(); if (state?.client === client && state.active) state.failed = true; throw safeError(error); }
  }

  async function acquire() {
    let client;
    try {
      client = await pool.connect();
      // Reassert the fixed schema on every checkout. No URL or caller data is interpolated.
      await query(client, SESSION_INIT);
      return client;
    } catch (error) { if (client) client.release(error); throw safeError(error); }
  }

  async function releaseTransaction(state, command) {
    const client = state.client;
    let broken;
    try { await query(client, command); } catch (error) { broken = error; throw error; }
    finally { state.client = null; state.active = false; state.failed = false; client.release(broken); }
  }

  function scheduleDeferred(task) {
    context.exit(() => setImmediate(() => {
      withRequest(task.fn).then(task.resolve, error => task.reject(safeError(error)));
    }));
  }

  async function withRequest(fn) {
    if (context.getStore()?.ended) throw adapterError('GUIDEPAY_TRANSACTION_SCOPE', 'Request database scope has ended');
    if (context.getStore()) return fn();
    return context.run({ client: null, active: false, failed: false, ended: false, savepointDepth: 0, deferred: [] }, async () => {
      const state = context.getStore(); let failed = false;
      try { return await fn(); } catch (error) { failed = true; throw error; }
      finally {
        try {
          if (state.active) { await releaseTransaction(state, 'ROLLBACK'); if (!failed) throw adapterError('GUIDEPAY_TRANSACTION_LEAK', 'Uncommitted request transaction was rolled back'); }
        } finally {
          state.ended = true;
          for (const task of state.deferred.splice(0)) scheduleDeferred(task);
        }
      }
    });
  }

  function defer(fn) {
    if (typeof fn !== 'function') throw adapterError('GUIDEPAY_DEFER_CALLBACK', 'Deferred work requires a callback');
    const state = context.getStore();
    if (state?.ended) throw adapterError('GUIDEPAY_TRANSACTION_SCOPE', 'Request database scope has ended');
    let resolve, reject;
    const promise = new Promise((resolveTask, rejectTask) => { resolve = resolveTask; reject = rejectTask; });
    // Mark failures handled even when fire-and-forget callers ignore the result.
    // Callers can still await/catch the original promise and see its safe error.
    promise.catch(() => {});
    const task = { fn, resolve, reject };
    if (state) state.deferred.push(task); else scheduleDeferred(task);
    return promise;
  }

  async function savepoint(fn) {
    if (typeof fn !== 'function') throw adapterError('GUIDEPAY_SAVEPOINT_CALLBACK', 'Savepoint work requires a callback');
    const state = context.getStore();
    if (state?.ended) throw adapterError('GUIDEPAY_TRANSACTION_SCOPE', 'Request database scope has ended');
    if (!state?.active) return withRequest(async () => {
      await begin();
      const owner = context.getStore();
      try { const value = await savepoint(fn); await releaseTransaction(owner, 'COMMIT'); return value; }
      catch (error) { if (owner.active) await releaseTransaction(owner, 'ROLLBACK'); throw safeError(error); }
    });
    if (state.failed) throw adapterError('GUIDEPAY_TRANSACTION_ABORTED', 'Transaction failed; rollback is required');
    const client = state.client, previousFailed = state.failed;
    const name = `guidepay_sp_${++savepointCounter}`;
    await query(client, `SAVEPOINT ${name}`);
    state.savepointDepth++;
    try {
      const value = await fn();
      if (state.failed) throw adapterError('GUIDEPAY_TRANSACTION_ABORTED', 'Savepoint work failed; rollback is required');
      await query(client, `RELEASE SAVEPOINT ${name}`);
      return value;
    } catch (error) {
      try {
        await query(client, `ROLLBACK TO SAVEPOINT ${name}`);
        await query(client, `RELEASE SAVEPOINT ${name}`);
        state.failed = previousFailed;
      } catch (rollbackError) { state.failed = true; throw safeError(rollbackError); }
      throw safeError(error);
    } finally { state.savepointDepth--; }
  }

  async function begin() {
    const state = context.getStore();
    if (!state) throw adapterError('GUIDEPAY_TRANSACTION_SCOPE', 'Transactions require withRequest');
    if (state.ended) throw adapterError('GUIDEPAY_TRANSACTION_SCOPE', 'Request database scope has ended');
    if (state.active) throw adapterError('GUIDEPAY_TRANSACTION_STATE', 'Nested transactions are unsupported');
    state.client = await acquire();
    state.active = true; state.failed = false;
    try { await query(state.client, 'BEGIN'); await query(state.client, `SELECT pg_advisory_xact_lock(${WRITE_LOCK}::bigint)`); }
    catch (error) { try { await releaseTransaction(state, 'ROLLBACK'); } catch {} throw error; }
  }

  async function identityColumn(client, table) {
    if (!identityColumns.has(table)) {
      const result = await query(client, `SELECT a.attname AS column_name FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey) WHERE i.indrelid=to_regclass($1) AND i.indisprimary AND i.indnatts=1 AND a.attname='id' AND a.atttypid IN (20,21,23)`, [table]);
      identityColumns.set(table, result.rows.length === 1 ? 'id' : null);
    }
    return identityColumns.get(table);
  }

  async function execute(compiled, parameters, mode) {
    if (closed) throw adapterError('GUIDEPAY_DATABASE_CLOSED', 'Database is closed');
    if (parameters.length !== compiled.parameterCount) throw adapterError('GUIDEPAY_SQL_PARAMETERS', 'SQL parameter count mismatch');
    const state = context.getStore();
    if (state?.ended) throw adapterError('GUIDEPAY_TRANSACTION_SCOPE', 'Request database scope has ended');
    if (state?.failed) throw adapterError('GUIDEPAY_TRANSACTION_ABORTED', 'Transaction failed; rollback is required');
    const mutation = /^(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(compiled.sql);
    let client = state?.client, own = false, started = false, broken;
    if (!client) { client = await acquire(); own = true; }
    try {
      if (own && mutation) { await query(client, 'BEGIN'); started = true; await query(client, `SELECT pg_advisory_xact_lock(${WRITE_LOCK}::bigint)`); }
      let sql = compiled.sql;
      if (mode === 'run' && compiled.insertTable && !compiled.hasReturning && await identityColumn(client, compiled.insertTable)) sql = sql.replace(/;\s*$/, '') + ' RETURNING id';
      const result = await query(client, sql, parameters);
      if (started) { await query(client, 'COMMIT'); started = false; }
      if (mode === 'get') return result.rows[0];
      if (mode === 'all') return result.rows;
      return { changes: result.rowCount ?? 0, lastInsertRowid: compiled.insertTable ? result.rows[0]?.id : undefined };
    } catch (error) {
      if (error.code === 'GUIDEPAY_DATABASE_ERROR' || /^(08|57P)/.test(error.code || '')) broken = error;
      if (started) { try { await query(client, 'ROLLBACK'); } catch (rollbackError) { broken = rollbackError; } }
      throw safeError(error);
    } finally { if (own) client.release(broken); }
  }

  return {
    prepare(sql) { const compiled = compileSql(sql); return { get: (...args) => execute(compiled, args, 'get'), all: (...args) => execute(compiled, args, 'all'), run: (...args) => execute(compiled, args, 'run') }; },
    async exec(sql) {
      const command = sql.trim().replace(/;$/, '').toUpperCase();
      if (['BEGIN', 'BEGIN IMMEDIATE', 'BEGIN TRANSACTION'].includes(command)) return begin();
      if (command === 'COMMIT' || command === 'ROLLBACK') {
        const state = context.getStore();
        if (!state?.active) throw adapterError('GUIDEPAY_TRANSACTION_STATE', 'No active transaction');
        if (state.savepointDepth) throw adapterError('GUIDEPAY_SAVEPOINT_STATE', 'Transaction control is forbidden inside savepoint work');
        if (command === 'COMMIT' && state.failed) throw adapterError('GUIDEPAY_TRANSACTION_ABORTED', 'Transaction failed; rollback is required');
        return releaseTransaction(state, command);
      }
      return execute(compileSql(sql), [], 'run');
    },
    withRequest,
    defer,
    savepoint,
    async close() { closed = true; await pool.end(); },
    get health() { return { idlePoolError, closed }; },
  };
}

export function createPostgresDatabaseFromEnv(env = process.env, options = {}) {
  return createPostgresDatabase({ ...options, env, connectionString: env.SUPABASE_DB_URL || env.DATABASE_URL, sslCa: options.sslCa || env.SUPABASE_DB_CA, allowInsecureLocalTest: options.allowInsecureLocalTest ?? (env.GUIDEPAY_POSTGRES_ALLOW_INSECURE_LOCAL_TEST === '1') });
}
