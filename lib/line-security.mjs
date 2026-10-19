import {createHash,createHmac,timingSafeEqual,randomBytes,createCipheriv,createDecipheriv,hkdfSync} from 'node:crypto';

export const digest=value=>createHash('sha256').update(String(value)).digest('hex');
export const opaqueToken=()=>randomBytes(32).toString('base64url');
export function verifyLineSignature(raw,signature,secret){
  if(!Buffer.isBuffer(raw)||!secret||typeof signature!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(signature))return false;
  const provided=Buffer.from(signature,'base64'),expected=createHmac('sha256',secret).update(raw).digest();
  return provided.length===expected.length&&timingSafeEqual(provided,expected);
}
export async function readLineRawBody(req,limit=256*1024){
  const chunks=[];let size=0;
  for await(const chunk of req){const bytes=Buffer.from(chunk);size+=bytes.length;if(size>limit)throw Object.assign(new Error('line_payload_too_large'),{status:413});chunks.push(bytes);}
  return Buffer.concat(chunks);
}
function key(secret){if(!secret)throw new Error('line_not_configured');return Buffer.from(hkdfSync('sha256',secret,'oj-shift-line-v1','temporary-link-and-ack-payload',32));}
export function sealLinePayload(value,secret,context){
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key(secret),nonce);cipher.setAAD(Buffer.from(context));
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
  return [nonce,cipher.getAuthTag(),encrypted].map(part=>part.toString('base64url')).join('.');
}
export function openLinePayload(value,secret,context){
  const [nonce,tag,body,...extra]=String(value).split('.');if(extra.length||!nonce||!tag||!body)throw new Error('line_payload_invalid');
  const decipher=createDecipheriv('aes-256-gcm',key(secret),Buffer.from(nonce,'base64url'));decipher.setAAD(Buffer.from(context));decipher.setAuthTag(Buffer.from(tag,'base64url'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body,'base64url')),decipher.final()]).toString('utf8'));
}
