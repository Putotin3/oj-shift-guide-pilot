import { createHash, scrypt, timingSafeEqual } from 'node:crypto';

let activeHashes = 0;
export async function verifyPassword(password, encoded) {
  if (typeof encoded !== 'string' || !/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/i.test(encoded)) return false;
  if (activeHashes >= 4) throw Object.assign(new Error('password_busy'), { code: 'password_busy' });
  activeHashes++;
  try {
    const [, salt, hash] = encoded.split('$');
    const actual = await new Promise((resolve, reject) => scrypt(password, Buffer.from(salt, 'hex'), 64, (error, key) => error ? reject(error) : resolve(key)));
    return timingSafeEqual(Buffer.from(hash, 'hex'), actual);
  } finally { activeHashes--; }
}


// Same reservation limits and expiry, with Postgres transaction serialization.
// The versioned migration owns table creation; runtime has no DDL capability.
export function createLoginLimiter(db, clock=Date.now) {
  const get=db.prepare('SELECT attempts,expires_at FROM auth_attempt_limits WHERE bucket=?');
  const put=db.prepare('INSERT INTO auth_attempt_limits(bucket,attempts,expires_at) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET attempts=auth_attempt_limits.attempts+1');
  const digest=value=>createHash('sha256').update(value).digest('hex');
  return {
    async reserve(ip,email) {
      const now=clock();
      const keys=[['pair:'+digest(JSON.stringify([ip,email])),5],['ip:'+digest(ip),100],['account:'+digest(email),20],['global',1000]];
      await db.exec('BEGIN IMMEDIATE');
      try {
        await db.prepare('DELETE FROM auth_attempt_limits WHERE expires_at<=?').run(now);
        let blocked=Number((await db.prepare('SELECT COUNT(*) n FROM auth_attempt_limits').get()).n)+keys.length>10000;
        for(const [key,limit] of keys) if(((await get.get(key))?.attempts||0)>=limit)blocked=true;
        if(blocked){await db.exec('COMMIT');return null;}
        const reservations=[];
        for(const [key] of keys){await put.run(key,now+15*60*1000);reservations.push([key,(await get.get(key)).expires_at]);}
        await db.exec('COMMIT');return reservations;
      } catch(error){await db.exec('ROLLBACK');throw error;}
    },
    async succeed(reservations) {
      const release=db.prepare('UPDATE auth_attempt_limits SET attempts=GREATEST(0,attempts-1) WHERE bucket=? AND expires_at=?');
      for(const [key,expiry] of reservations)await release.run(key,expiry);
      reservations.length=0;
    }
  };
}
