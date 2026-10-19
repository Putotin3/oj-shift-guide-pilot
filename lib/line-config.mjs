import {isApprovedLiveUrl} from './live-url.mjs';

export function loadVerifiedLineConfig(env=process.env){
  const enabled=env.GUIDEPAY_LINE_ENABLED==='1',transport=env.GUIDEPAY_LINE_TRANSPORT||'live';
  const receiveEnabled=enabled&&env.GUIDEPAY_LINE_RECEIVE_ENABLED==='1';
  const sendEnabled=enabled&&env.GUIDEPAY_LINE_SEND_ENABLED==='1';
  const companyId=Number(env.GUIDEPAY_LINE_COMPANY_ID);
  const allowedUsers=String(env.GUIDEPAY_LINE_ALLOWED_USER_IDS||'').split(',').filter(Boolean).map(Number);
  const channelSecret=String(env.GUIDEPAY_LINE_CHANNEL_SECRET||'');
  const channelAccessToken=String(env.GUIDEPAY_LINE_CHANNEL_ACCESS_TOKEN||'');
  const botUserId=String(env.GUIDEPAY_LINE_BOT_USER_ID||'');
  const officialAccountId=String(env.GUIDEPAY_LINE_OFFICIAL_ACCOUNT_ID||'');
  let appOrigin='';try{const u=new URL(env.GUIDEPAY_APP_BASE_URL);if(u.protocol==='https:'&&!u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash)appOrigin=u.origin;}catch{}
  const baseUrl=String(env.GUIDEPAY_LINE_BASE_URL||'https://api.line.me').replace(/\/+$/,'');
  const validTransport=transport==='live'&&isApprovedLiveUrl(baseUrl,'line')||transport==='mock'&&env.NODE_ENV==='test';
  const configured=Boolean(enabled&&validTransport&&Number.isSafeInteger(companyId)&&companyId>0&&appOrigin&&channelSecret.length>=16&&/^U[0-9a-f]{32}$/i.test(botUserId)&&/^@[A-Za-z0-9._-]{3,50}$/.test(officialAccountId)&&allowedUsers.length>0&&allowedUsers.length<=1000&&allowedUsers.every(id=>Number.isSafeInteger(id)&&id>0)&&(!sendEnabled||channelAccessToken));
  return {enabled,receiveEnabled,sendEnabled,configured,transport,companyId,allowedUsers,channelSecret,channelAccessToken,botUserId,officialAccountId,appOrigin,baseUrl};
}
export function publicVerifiedLineConfig(config){return {enabled:Boolean(config.enabled&&config.configured),receiveEnabled:Boolean(config.receiveEnabled&&config.configured),sendEnabled:Boolean(config.sendEnabled&&config.configured)};}
