import { createHmac, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isApprovedLiveUrl, assertLiveUrl } from './live-url.mjs';

const DATETIME_PATTERN = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2})?)?(Z|[+-]\d{2}:?\d{2})?$/;
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const CANCELLED_PATTERN = /CANCEL/i;

export function isValidBokunProductId(value) {
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(String(value || ''));
}

export function loadBokunConfig(env = process.env) {
  const enabled = env.GUIDEPAY_BOKUN_ENABLED === '1';
  const transportRaw = String(env.GUIDEPAY_BOKUN_TRANSPORT || '').trim().toLowerCase();
  const transport = transportRaw === 'live' || transportRaw === 'mock' ? transportRaw : null;
  const config = {
    enabled,
    transport,
    baseUrl: String(env.GUIDEPAY_BOKUN_BASE_URL || '').trim(),
    accessKey: String(env.GUIDEPAY_BOKUN_ACCESS_KEY || ''),
    secretKey: String(env.GUIDEPAY_BOKUN_SECRET_KEY || ''),
    fixturePath: String(env.GUIDEPAY_BOKUN_FIXTURE_PATH || '').trim()
  };
  config.configured = enabled && (
    (transport === 'live' && Boolean(config.accessKey && config.secretKey) && isApprovedLiveUrl(config.baseUrl, 'bokun')) ||
    (transport === 'mock' && Boolean(config.fixturePath))
  );
  return config;
}

export function bokunPublicConfig(config) {
  if (!config || !config.enabled) {
    return { enabled: false, transport: null, configured: false };
  }
  return {
    enabled: true,
    transport: config.transport,
    configured: Boolean(config.configured),
    hasCredentials: config.transport === 'live'
      ? Boolean(config.accessKey && config.secretKey)
      : false
  };
}

function pickField(source, keys) {
  for (const key of keys) {
    const value = source?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function nestedId(source, key) {
  const value = source?.[key];
  if (value && typeof value === 'object') {
    return pickField(value, ['id', 'productId', 'activityId']);
  }
  return undefined;
}

function participantTotal(item) {
  const direct = pickField(item, ['participantCount', 'participantsCount', 'numberOfParticipants']);
  if (direct !== undefined) return Number(direct);
  const list = item.participants;
  if (Array.isArray(list)) {
    let total = 0;
    let explicit = false;
    for (const entry of list) {
      const count = Number(entry?.count ?? entry?.quantity ?? entry?.number);
      if (Number.isFinite(count)) { total += count; explicit = true; }
      else if (entry && typeof entry === 'object') { total += 1; explicit = true; }
    }
    if (explicit) return total;
    return list.length;
  }
  return NaN;
}

export function normalizeBokunPayload(raw) {
  const bookings = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.bookings)
      ? raw.bookings
      : raw && typeof raw === 'object' && (raw.bookingId !== undefined || raw.id !== undefined)
        ? [raw]
        : [];
  const events = [];
  for (const booking of bookings) {
    if (!booking || typeof booking !== 'object') continue;
    const bookingIdRaw = pickField(booking, ['bookingId', 'booking_id', 'id']);
    if (bookingIdRaw === undefined) continue;
    const bookingId = String(bookingIdRaw);
    const statusRaw = String(pickField(booking, ['status', 'state']) ?? '');
    const status = CANCELLED_PATTERN.test(statusRaw) ? 'cancelled' : 'scheduled';
    const hasItemEnvelope = Array.isArray(booking.activityBookings) || Array.isArray(booking.items);
    const items = Array.isArray(booking.activityBookings) ? booking.activityBookings : Array.isArray(booking.items) ? booking.items : [];
    if (!hasItemEnvelope) {
      events.push({
        bookingId, itemId: '', productId: '', status,
        startDateTime: '', endDateTime: null, participantCount: NaN, structurallyValid: false
      });
      continue;
    }
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const productIdRaw = pickField(item, ['productId', 'product_id'])
        ?? nestedId(item, 'product')
        ?? pickField(item, ['activityId', 'activity_id'])
        ?? nestedId(item, 'activity');
      const itemIdRaw = pickField(item, ['id', 'itemId', 'activityBookingId']);
      events.push({
        bookingId,
        itemId: itemIdRaw === undefined ? '' : String(itemIdRaw),
        productId: productIdRaw === undefined ? '' : String(productIdRaw),
        status,
        startDateTime: String(pickField(item, ['startTime', 'startDateTime', 'startDate', 'date']) ?? ''),
        endDateTime: (() => { const v = pickField(item, ['endTime', 'endDateTime']); return v === undefined ? null : String(v); })(),
        participantCount: participantTotal(item),
        structurallyValid: Boolean(productIdRaw !== undefined)
      });
    }
  }
  return { events };
}

function validIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

function timeMinutes(value) {
  const [h, m] = String(value).split(':').map(Number);
  return h * 60 + m;
}

function tokyoPartsFromInstant(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(ms));
  const get = type => parts.find(p => p.type === type)?.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

export function tokyoDateTimeParts(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const match = raw.match(DATETIME_PATTERN);
  if (!match) return null;
  if (match[2] === undefined) return null;
  if (match[4]) {
    const ms = Date.parse(raw.replace(' ', 'T'));
    if (Number.isNaN(ms)) return null;
    const parts = tokyoPartsFromInstant(ms);
    return validIsoDate(parts.date) && TIME_PATTERN.test(parts.time) ? parts : null;
  }
  const time = `${match[2]}:${match[3]}`;
  if (!TIME_PATTERN.test(time) || !validIsoDate(match[1])) return null;
  return { date: match[1], time };
}

export function deriveBokunSchedule(event) {
  if (!event.structurallyValid) return { error: 'invalid_booking' };
  const start = tokyoDateTimeParts(event.startDateTime);
  if (!start) return { error: 'invalid_booking' };
  let endTime = null;
  if (event.endDateTime !== null && event.endDateTime !== undefined && event.endDateTime !== '') {
    const end = tokyoDateTimeParts(event.endDateTime);
    if (!end || end.date !== start.date || timeMinutes(end.time) <= timeMinutes(start.time)) {
      return { error: 'invalid_booking' };
    }
    endTime = end.time;
  }
  const guestCount = Number(event.participantCount);
  if (!Number.isSafeInteger(guestCount) || guestCount < 0 || guestCount > 9999) {
    return { error: 'invalid_booking' };
  }
  return { date: start.date, startTime: start.time, endTime, guestCount };
}

export function bokunEventContentHash(event, schedule) {
  const canonical = JSON.stringify({
    bookingId: String(event.bookingId),
    itemId: String(event.itemId || ''),
    productId: String(event.productId || ''),
    status: event.status,
    date: schedule.date,
    startTime: schedule.startTime,
    endTime: schedule.endTime,
    guestCount: schedule.guestCount
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function bokunExternalRef(event) {
  return `${String(event.bookingId)}/${String(event.itemId || '')}`;
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '{}';
  }
}

export function createMockTransport(config) {
  return {
    name: 'mock',
    async fetchEvents() {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(config.fixturePath, 'utf8'));
      } catch {
        throw Object.assign(new Error('bokun_source_unavailable'), { bokunCode: 'api_failure' });
      }
      return normalizeBokunPayload(parsed).events;
    }
  };
}

export function createLiveTransport(config, fetchImpl = globalThis.fetch) {
  assertLiveUrl(config.baseUrl, 'bokun');
  const pageSize = 100;
  const maxPages = 20;
  function signature(method, pathWithQuery, dateValue) {
    return createHmac('sha1', config.secretKey)
      .update(`${dateValue}${config.accessKey}${method}${pathWithQuery}`)
      .digest('base64');
  }
  return {
    name: 'live',
    async fetchEvents() {
      const collected = [];
      for (let page = 1; page <= maxPages; page += 1) {
        const pathWithQuery = `/booking.json/search?lang=EN&currency=JPY&page=${page}`;
        const dateValue = new Date().toISOString().replace('T', ' ').slice(0, 19);
        let response;
        try {
          response = await fetchImpl(`${config.baseUrl}${pathWithQuery}`, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json;charset=UTF-8',
              'X-Bokun-Date': dateValue,
              'X-Bokun-AccessKey': config.accessKey,
              'X-Bokun-Signature': signature('POST', pathWithQuery, dateValue)
            },
            body: JSON.stringify({ page, pageSize }),
            signal: AbortSignal.timeout(15000)
          });
        } catch {
          throw Object.assign(new Error('bokun_api_unreachable'), { bokunCode: 'api_failure' });
        }
        if (!response.ok) {
          throw Object.assign(new Error(`bokun_api_status_${response.status}`), { bokunCode: 'api_failure' });
        }
        let parsed;
        try {
          parsed = await response.json();
        } catch {
          throw Object.assign(new Error('bokun_api_invalid_json'), { bokunCode: 'api_failure' });
        }
        const bookings = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.bookings) ? parsed.bookings : [];
        collected.push(...bookings);
        if (bookings.length < pageSize) break;
      }
      return normalizeBokunPayload(collected).events;
    }
  };
}

export function createBokunTransport(config, fetchImpl) {
  if (!config || !config.enabled || !config.configured) return null;
  return config.transport === 'mock' ? createMockTransport(config) : createLiveTransport(config, fetchImpl);
}

function tourSnapshot(row) {
  if (!row) return null;
  return {
    title: row.title, tourType: row.tour_type, tourDate: row.tour_date,
    startTime: row.start_time, endTime: row.end_time, guestCount: Number(row.guest_count || 0),
    meetingPoint: row.meeting_point || '', status: row.status
  };
}

export async function applyBokunEvents({ db, companyId, events, mappingFor, ensurePeriod, onTourWrite = null, nowIso }) {
  const timestamp = () => (typeof nowIso === 'function' ? nowIso() : new Date().toISOString());
  const summary = { received: events.length, created: 0, updated: 0, cancelled: 0, duplicates: 0, errors: 0 };
  const outcomes = [];

  const selectRowStmt = db.prepare('SELECT * FROM bokun_bookings WHERE company_id=? AND booking_id=? AND item_id=?');
  const touchDuplicateStmt = db.prepare("UPDATE bokun_bookings SET last_action='duplicate',last_seen_at=?,synced_at=COALESCE(synced_at,?) WHERE id=?");
  const recordErrorNewStmt = db.prepare(`INSERT INTO bokun_bookings(company_id,booking_id,item_id,product_id,booking_status,sync_status,last_action,error_code,attempts,content_hash,safe_payload_json,first_seen_at,last_seen_at)
    VALUES(?,?,?,?,?,'error','error',?,1,?,?,?,?)`);
  const recordErrorExistingStmt = db.prepare("UPDATE bokun_bookings SET sync_status='error',last_action='error',error_code=?,attempts=attempts+1,content_hash=?,safe_payload_json=?,last_seen_at=? WHERE id=?");
  const successExistingStmt = db.prepare("UPDATE bokun_bookings SET product_id=?,booking_status=?,tour_id=?,sync_status='synced',last_action=?,error_code=NULL,attempts=0,content_hash=?,safe_payload_json=?,last_seen_at=?,synced_at=? WHERE id=?");
  const successNewStmt = db.prepare(`INSERT INTO bokun_bookings(company_id,booking_id,item_id,product_id,booking_status,tour_id,sync_status,last_action,error_code,attempts,content_hash,safe_payload_json,first_seen_at,last_seen_at,synced_at)
    VALUES(?,?,?,?,?,?,'synced',?,NULL,0,?,?,?,?,?)`);
  const findTourStmt = db.prepare("SELECT * FROM tours WHERE company_id=? AND source='bokun' AND external_id=?");
  const getTourStmt = db.prepare('SELECT * FROM tours WHERE id=?');
  const insertTourStmt = db.prepare(`INSERT INTO tours(company_id,schedule_period_id,source,external_id,title,tour_type,tour_date,start_time,end_time,guest_count,meeting_point,status,created_by,updated_by)
    VALUES(?,?,'bokun',?,?,?,?,?,?,?,?,?,NULL,NULL)`);
  const updateTourStmt = db.prepare("UPDATE tours SET schedule_period_id=?,title=?,tour_type=?,tour_date=?,start_time=?,end_time=?,guest_count=?,meeting_point=?,status=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?");
  const auditStmt = db.prepare('INSERT INTO audit_log(company_id,actor_user_id,action,entity_type,entity_id,before_json,after_json) VALUES(?,NULL,?,?,?,?,?)');

  function errorPayload(event) {
    return safeJson({
      bookingId: event.bookingId, itemId: event.itemId, productId: event.productId,
      status: event.status, startDateTime: event.startDateTime, endDateTime: event.endDateTime,
      participantCount: Number.isFinite(Number(event.participantCount)) ? Number(event.participantCount) : null
    });
  }

  function successPayload(event, schedule) {
    return safeJson({
      bookingId: event.bookingId, itemId: event.itemId, productId: event.productId,
      status: event.status, date: schedule.date, startTime: schedule.startTime,
      endTime: schedule.endTime, guestCount: schedule.guestCount
    });
  }

  async function failEvent(event, schedule, existing, errorCode) {
    const hash = schedule.error ? null : bokunEventContentHash(event, schedule);
    const payload = errorPayload(event);
    if (existing) (await recordErrorExistingStmt.run(errorCode, hash, payload, timestamp(), existing.id));
    else (await recordErrorNewStmt.run(companyId, String(event.bookingId), String(event.itemId || ''), String(event.productId || ''), event.status, errorCode, hash, payload, timestamp(), timestamp()));
    summary.errors += 1;
    return { outcome: 'error', errorCode };
  }

  async function resolveOrCreateTour(event, schedule, mapping) {
    const externalRef = bokunExternalRef(event);
    const desired = {
      title: mapping.title_template, tourType: mapping.tour_type, meetingPoint: mapping.meeting_point || '',
      date: schedule.date, startTime: schedule.startTime, endTime: schedule.endTime || '',
      guestCount: schedule.guestCount, status: event.status
    };
    let tour = (await findTourStmt.get(companyId, externalRef)) || null;
    if (!tour) {
      const period = (await ensurePeriod(desired.date));
      const result = (await insertTourStmt.run(companyId, period.id, externalRef, desired.title, desired.tourType,
        desired.date, desired.startTime, desired.endTime, desired.guestCount, desired.meetingPoint, desired.status));
      tour = (await getTourStmt.get(Number(result.lastInsertRowid)));
      (await onTourWrite?.(Number(period.id)));
      return { tour, before: null, created: true, changed: true };
    }
    const before = tourSnapshot(tour);
    const changed = ['title', 'tourType', 'tourDate', 'startTime', 'endTime', 'guestCount', 'meetingPoint', 'status']
      .some(key => String(before[key] ?? '') !== String(desired[key] ?? ''));
    if (changed) {
      const period = (await ensurePeriod(desired.date));
      (await updateTourStmt.run(period.id, desired.title, desired.tourType, desired.date, desired.startTime,
        desired.endTime, desired.guestCount, desired.meetingPoint, desired.status, tour.id));
      tour = (await getTourStmt.get(tour.id));
      (await onTourWrite?.(Number(period.id)));
    }
    return { tour, before, created: false, changed };
  }

  for (const event of events) {
    let outcome;
    (await db.exec('BEGIN IMMEDIATE'));
    try {
      const scheduleAttempt = deriveBokunSchedule(event);
      const existing = (await selectRowStmt.get(companyId, String(event.bookingId), String(event.itemId || '')));
      if (scheduleAttempt.error) {
        outcome = (await failEvent(event, scheduleAttempt, existing, scheduleAttempt.error));
      } else {
        const schedule = scheduleAttempt;
        const hash = bokunEventContentHash(event, schedule);
        if (existing && existing.sync_status === 'synced' && existing.content_hash === hash) {
          (await touchDuplicateStmt.run(timestamp(), timestamp(), existing.id));
          summary.duplicates += 1;
          outcome = { outcome: 'duplicate', tourId: existing.tour_id === null ? null : Number(existing.tour_id) };
        } else {
          const mapping = event.productId ? (await mappingFor(event.productId)) : null;
          if (!mapping) outcome = (await failEvent(event, schedule, existing, 'missing_mapping'));
          else if (!Number(mapping.is_active)) outcome = (await failEvent(event, schedule, existing, 'mapping_inactive'));
          else {
            const result = (await resolveOrCreateTour(event, schedule, mapping));
            const wasCancelledFlip = result.changed && !result.created
              && event.status === 'cancelled' && result.before && result.before.status !== 'cancelled';
            const action = result.created
              ? (event.status === 'cancelled' ? 'cancel' : 'create')
              : (wasCancelledFlip ? 'cancel' : 'update');
            if (existing) {
              (await successExistingStmt.run(String(event.productId || ''), event.status, result.tour.id, action, hash, successPayload(event, schedule), timestamp(), timestamp(), existing.id));
            } else {
              (await successNewStmt.run(companyId, String(event.bookingId), String(event.itemId || ''), String(event.productId || ''), event.status, result.tour.id, action, hash, successPayload(event, schedule), timestamp(), timestamp(), timestamp()));
            }
            if (result.created) {
              summary.created += 1;
              if (event.status === 'cancelled') summary.cancelled += 1;
              (await auditStmt.run(companyId, 'bokun.booking.create', 'bokun_booking', Number(result.tour.id), null, null));
            } else if (result.changed) {
              if (wasCancelledFlip) summary.cancelled += 1;
              else summary.updated += 1;
              (await auditStmt.run(companyId, wasCancelledFlip ? 'bokun.booking.cancel' : 'bokun.booking.update', 'bokun_booking', Number(result.tour.id), safeJson(result.before), safeJson(tourSnapshot(result.tour))));
            } else {
              summary.duplicates += 1;
            }
            outcome = { outcome: 'applied', kind: action, created: result.created, changed: result.changed, tourId: Number(result.tour.id) };
          }
        }
      }
      (await db.exec('COMMIT'));
    } catch (error) {
      try { (await db.exec('ROLLBACK')); } catch {}
      outcome = { outcome: 'error', errorCode: 'apply_failed', detail: String(error?.code || error?.name || 'unknown') };
      summary.errors += 1;
    }
    outcomes.push({ bookingId: String(event.bookingId), itemId: String(event.itemId || ''), ...outcome });
  }
  return { ...summary, outcomes };
}
