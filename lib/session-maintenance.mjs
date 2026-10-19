// Expiry is enforced by currentSession on every authenticated request. This
// timer only reclaims stale rows; each tick uses the adapter's normal write lock.
export function startSessionMaintenance(db, {
  now = Date.now, onError = () => {},
  schedule = setInterval, cancel = clearInterval,
} = {}) {
  let running = null;
  let stopped = false;
  const timer = schedule(() => {
    if (stopped || running) return;
    running = Promise.resolve().then(() => db.withRequest(() => db.prepare(`
      DELETE FROM sessions WHERE id IN (
        SELECT id FROM sessions WHERE expires_at <= ? ORDER BY expires_at,id LIMIT 500
      )`).run(now())))
      .catch(onError).finally(() => { running = null; });
  }, 60_000);
  timer.unref?.();
  return {
    async stop() {
      stopped = true;
      cancel(timer);
      await running;
    },
  };
}
