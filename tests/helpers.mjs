import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';
import { DatabaseSync } from 'node:sqlite';
import * as collections from '../lib/async-collections.mjs';

export const serverSource = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
export function functions(source, globals = {}, sourceType = 'module') {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType });
  const context = vm.createContext({ ...collections, ...globals });
  const declarations = ast.body.filter(node => node.type === 'FunctionDeclaration');
  vm.runInContext(declarations.map(node => source.slice(node.start, node.end)).join('\n'), context);
  return context;
}
export function database() {
  const sqlite = new DatabaseSync(':memory:');
  const queries = [];
  const db = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return Object.fromEntries(['get', 'all', 'run'].map(mode => [mode, (...args) => {
        queries.push({ sql, args, mode });
        return statement[mode](...args);
      }]));
    },
    withRequest: fn => fn(),
  };
  return { sqlite, db, queries };
}
export const plain = value => JSON.parse(JSON.stringify(value));
export function pageFunctions(name, globals) {
  const html = readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
  const source = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n');
  const context = functions(source, globals, 'script');
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  return { source, context,
    bootContaining(text) {
      const statement = ast.body.find(node => node.type === 'ExpressionStatement' && source.slice(node.start, node.end).includes(text));
      if (!statement) throw new Error('Boot statement not found: ' + text);
      return vm.runInContext(source.slice(statement.start, statement.end), context);
    },
  };
}

export function serverContext(db, globals = {}) {
  const ast = parse(serverSource, { ecmaVersion: 'latest', sourceType: 'module' });
  const c = functions(serverSource, { db, URL, Buffer, ...globals });
  const roles = ast.body.find(node => node.type === 'VariableDeclaration' && node.declarations[0].id.name === 'ROLE_PERMISSIONS');
  vm.runInContext(serverSource.slice(roles.start, roles.end), c);
  const declaration = ast.body.find(node => node.type === 'VariableDeclaration' && node.declarations[0].id.name === 'server');
  const callback = declaration.declarations[0].init.arguments[0];
  c.handle = vm.runInContext(serverSource.slice(callback.start, callback.end), c);
  Object.assign(c, { operationalLog() {}, ...globals });
  return c;
}

export async function request(context, url, { sid, method = 'GET', csrf } = {}) {
  const response = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, end(body) { this.body = body; this.writableEnded = true; } };
  const headers = { host: 'localhost', ...(sid ? { cookie: `guidepay_session=${sid}` } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}) };
  await context.handle({ url, method, headers, socket: {} }, response);
  return { status: response.statusCode, headers: response.headers, body: (() => { try { return JSON.parse(response.body); } catch { return response.body; } })() };
}
