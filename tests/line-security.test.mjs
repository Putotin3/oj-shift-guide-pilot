import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {verifyLineSignature,sealLinePayload,openLinePayload,readLineRawBody} from '../lib/line-security.mjs';
import {loadVerifiedLineConfig} from '../lib/line-config.mjs';
import {createLineLiveTransport} from '../lib/line.mjs';
import {publicVerifiedLineConfig} from '../lib/line-config.mjs';
import {productionConfigErrors} from '../lib/production-config.mjs';
const fakeSecret='fake-channel-secret-for-tests-only';

test('LINE verifies exact raw bytes and rejects missing/malformed/tampered signatures',async()=>{
  const raw=Buffer.from('{"events":[],"text":"a\\nb"}\n'),signature=createHmac('sha256',fakeSecret).update(raw).digest('base64');
  assert(verifyLineSignature(raw,signature,fakeSecret));
  for(const invalid of ['',signature+'=',signature.slice(1),' '.repeat(44)])assert(!verifyLineSignature(raw,invalid,fakeSecret));
  assert(!verifyLineSignature(Buffer.from(raw.toString().trim()),signature,fakeSecret));
  assert(!verifyLineSignature(raw,signature,'another-fake-secret'));
  assert.deepEqual(await readLineRawBody((async function*(){yield raw.subarray(0,4);yield raw.subarray(4);})()),raw);
  await assert.rejects(()=>readLineRawBody((async function*(){yield raw;})(),4),error=>error.status===413);
});
test('temporary LINE payloads are authenticated and context-separated without plaintext tokens',()=>{
  const data={linkToken:'fake-provider-link-token'},sealed=sealLinePayload(data,fakeSecret,'company1/job1');
  assert(!sealed.includes(data.linkToken));assert.deepEqual(openLinePayload(sealed,fakeSecret,'company1/job1'),data);
  assert.throws(()=>openLinePayload(sealed,fakeSecret,'company2/job1'));
  assert.throws(()=>openLinePayload(sealed,'rotated-fake-secret','company1/job1'));
});
test('live receive/send default off and production refuses implicit recipient scope',()=>{
  assert.equal(loadVerifiedLineConfig({}).sendEnabled,false);assert.equal(loadVerifiedLineConfig({}).receiveEnabled,false);
  assert.equal(loadVerifiedLineConfig({GUIDEPAY_LINE_ENABLED:'1',GUIDEPAY_LINE_SEND_ENABLED:'1'}).configured,false);
});
test('provider retry key is stable across failed requests; only provider-confirmed 409 is accepted',async()=>{
  const seen=[],key='00000000-0000-4000-8000-000000000001';let attempt=0;
  const transport=createLineLiveTransport({baseUrl:'https://api.line.me',channelAccessToken:'fake-token'},async(url,options)=>{seen.push({url,headers:options.headers});attempt++;return {ok:false,status:attempt===1?503:409,headers:new Headers(attempt===2?{'x-line-accepted-request-id':'fake-accepted-id'}:{})};});
  await assert.rejects(()=>transport.push('U'+'a'.repeat(32),'test',key),error=>error.retryable);
  assert.equal((await transport.push('U'+'a'.repeat(32),'test',key)).alreadyAccepted,true);
  await assert.rejects(()=>transport.push('U'+'a'.repeat(32),'test',key));
  assert(seen.every(row=>row.headers['X-Line-Retry-Key']===key));
});

test('production configuration scopes recipients, rejects unsafe URLs and never exposes server secrets',()=>{
  const env={GUIDEPAY_LINE_ENABLED:'1',GUIDEPAY_LINE_RECEIVE_ENABLED:'1',GUIDEPAY_LINE_SEND_ENABLED:'1',GUIDEPAY_LINE_TRANSPORT:'live',GUIDEPAY_LINE_COMPANY_ID:'1',GUIDEPAY_LINE_ALLOWED_USER_IDS:'2',GUIDEPAY_LINE_CHANNEL_SECRET:fakeSecret,GUIDEPAY_LINE_CHANNEL_ACCESS_TOKEN:'fake-token',GUIDEPAY_LINE_BOT_USER_ID:'U'+'a'.repeat(32),GUIDEPAY_LINE_OFFICIAL_ACCOUNT_ID:'@fake-test',GUIDEPAY_APP_BASE_URL:'https://example.invalid'};
  assert(loadVerifiedLineConfig(env).configured);assert.deepEqual(productionConfigErrors(env),[]);
  for(const change of [{GUIDEPAY_LINE_ALLOWED_USER_IDS:''},{GUIDEPAY_LINE_ALLOWED_USER_IDS:'2,nope'},{GUIDEPAY_LINE_COMPANY_ID:'0'},{GUIDEPAY_APP_BASE_URL:'http://example.invalid'},{GUIDEPAY_APP_BASE_URL:'https://example.invalid/leak'},{GUIDEPAY_LINE_BASE_URL:'https://api.line.me@evil.example.invalid'},{GUIDEPAY_LINE_TRANSPORT:'mock'}])assert(!loadVerifiedLineConfig({...env,...change}).configured);
  assert(productionConfigErrors({...env,GUIDEPAY_LINE_SEND_ENABLED:'true'}).includes('invalid_integration_flag'));
  const published=JSON.stringify(publicVerifiedLineConfig(loadVerifiedLineConfig(env)));assert(!published.includes(fakeSecret));assert(!published.includes('fake-token'));assert(!published.includes('2'));
});

test('official link-token transport uses a fixed recipient path and sanitizes provider failures',async()=>{
  const calls=[],transport=createLineLiveTransport({baseUrl:'https://api.line.me',channelAccessToken:'fake-token'},async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({linkToken:'fake-provider-link-token'})};});
  assert.equal(await transport.issueLinkToken('U'+'a'.repeat(32)),'fake-provider-link-token');assert.equal(calls[0].options.redirect,'error');assert.equal(calls[0].options.method,'POST');assert.equal(calls[0].url,'https://api.line.me/v2/bot/user/U'+'a'.repeat(32)+'/linkToken');
  await assert.rejects(()=>transport.issueLinkToken('../evil'),error=>error.lineCode==='invalid_recipient');
  const failure=createLineLiveTransport({baseUrl:'https://api.line.me',channelAccessToken:'fake-token'},async()=>{throw new Error('fake-sensitive-provider-body');});
  await assert.rejects(()=>failure.issueLinkToken('U'+'a'.repeat(32)),error=>error.retryable&&!error.message.includes('sensitive'));
});
