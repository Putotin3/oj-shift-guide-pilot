// Part 25: LINE Messaging API adapter.
// Official pattern only: POST {baseUrl}/v2/bot/message/push with a channel
// access token bearer. Disabled by default; no invented live endpoints.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { isApprovedLiveUrl, assertLiveUrl } from './live-url.mjs';

const LINE_USER_ID_PATTERN = /^U[0-9a-f]{32}$/i;
const LINE_PUSH_PATH = '/v2/bot/message/push';
const MAX_MESSAGE_CHARS = 1900;

export function isValidLineUserId(value) {
  return LINE_USER_ID_PATTERN.test(String(value || '').trim());
}

export function loadLineConfig(env = process.env) {
  const enabled = env.GUIDEPAY_LINE_ENABLED === '1';
  const transportRaw = String(env.GUIDEPAY_LINE_TRANSPORT || '').trim().toLowerCase();
  const transport = transportRaw === 'live' || transportRaw === 'mock' ? transportRaw : null;
  const config = {
    enabled,
    transport,
    baseUrl: String(env.GUIDEPAY_LINE_BASE_URL || 'https://api.line.me').trim().replace(/\/+$/, ''),
    channelAccessToken: String(env.GUIDEPAY_LINE_CHANNEL_ACCESS_TOKEN || ''),
    mockLogPath: String(env.GUIDEPAY_LINE_MOCK_LOG || '').trim(),
    mockFail: env.GUIDEPAY_LINE_MOCK_FAIL === '1'
  };
  config.configured = enabled && (
    (transport === 'live' && Boolean(config.channelAccessToken) && isApprovedLiveUrl(config.baseUrl, 'line')) ||
    (transport === 'mock' && Boolean(config.mockLogPath))
  );
  return config;
}

export function linePublicConfig(config) {
  if (!config || !config.enabled) {
    return { enabled: false, transport: null, configured: false, hasToken: false };
  }
  return {
    enabled: true,
    transport: config.transport,
    configured: Boolean(config.configured),
    hasToken: config.transport === 'live' ? Boolean(config.channelAccessToken) : false
  };
}

export function maskLineUserId(value) {
  const raw = String(value || '');
  if (!raw) return '';
  if (raw.length <= 10) return `${raw.slice(0, 2)}…`;
  return `${raw.slice(0, 6)}…${raw.slice(-4)}`;
}

export function lineMessageText({ title, body, language = 'ja' }) {
  const text = `${String(title || '').trim()}\n${String(body || '').trim()}`.trim();
  return text.slice(0, MAX_MESSAGE_CHARS);
}

export function createLineMockTransport(config) {
  return {
    name: 'mock',
    async push(lineUserId, text) {
      if (config.mockFail) {
        throw Object.assign(new Error('line_api_failure'), { lineCode: 'api_failure' });
      }
      try {
        mkdirSync(dirname(config.mockLogPath), { recursive: true });
        appendFileSync(config.mockLogPath, `${JSON.stringify({ at: new Date().toISOString(), to: lineUserId, text })}\n`);
      } catch {
        throw Object.assign(new Error('line_mock_log_unavailable'), { lineCode: 'api_failure' });
      }
      return { ok: true };
    }
  };
}

export function createLineLiveTransport(config, fetchImpl = globalThis.fetch) {
  assertLiveUrl(config.baseUrl, 'line');
  return {
    name: 'live',
    async issueLinkToken(lineUserId){
      if(!isValidLineUserId(lineUserId))throw Object.assign(new Error('line_recipient_invalid'),{lineCode:'invalid_recipient',retryable:false});
      let response;
      try{response=await fetchImpl(`${config.baseUrl}/v2/bot/user/${encodeURIComponent(lineUserId)}/linkToken`,{method:'POST',redirect:'error',headers:{Authorization:`Bearer ${config.channelAccessToken}`},signal:AbortSignal.timeout(15000)});}catch{throw Object.assign(new Error('line_api_unreachable'),{lineCode:'unreachable',retryable:true});}
      if(!response.ok)throw Object.assign(new Error('line_link_token_failed'),{lineCode:response.status===429?'rate_limited':'api_failure',retryable:response.status===429||response.status>=500});
      const data=await response.json();
      if(typeof data.linkToken!=='string'||data.linkToken.length<10||data.linkToken.length>512)throw Object.assign(new Error('line_link_token_invalid'),{lineCode:'invalid_response',retryable:false});
      return data.linkToken;
    },
    async push(lineUserId, text, retryKey) {
      let response;
      try {
        response = await fetchImpl(`${config.baseUrl}${LINE_PUSH_PATH}`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Authorization': `Bearer ${config.channelAccessToken}`,
            'Content-Type': 'application/json',
            ...(retryKey?{'X-Line-Retry-Key':retryKey}:{})
          },
          body: JSON.stringify({
            to: lineUserId,
            messages: Array.isArray(text)?text:[{ type: 'text', text }]
          }),
          signal: AbortSignal.timeout(15000)
        });
      } catch {
        throw Object.assign(new Error('line_api_unreachable'), { lineCode: 'unreachable',retryable:true });
      }
      if(response.status===409&&retryKey&&response.headers.get('x-line-accepted-request-id'))return {ok:true,alreadyAccepted:true};
      if (!response.ok) {
        throw Object.assign(new Error(`line_api_status_${response.status}`), {
          lineCode: response.status === 429 ? 'rate_limited' : 'api_failure',
          retryable:response.status===408||response.status===429||response.status>=500
        });
      }
      return { ok: true };
    }
  };
}

export function createLineTransport(config, fetchImpl) {
  if (!config || !config.enabled || !config.configured) return null;
  return config.transport === 'mock' ? createLineMockTransport(config) : createLineLiveTransport(config, fetchImpl);
}
