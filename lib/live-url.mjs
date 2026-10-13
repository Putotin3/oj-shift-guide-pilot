const HOSTS = { line: new Set(['api.line.me']), bokun: new Set(['api.bokun.io']) };

export function isApprovedLiveUrl(value, provider) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && HOSTS[provider]?.has(url.hostname) === true &&
      !url.port && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  } catch { return false; }
}

export function assertLiveUrl(value, provider) {
  if (!isApprovedLiveUrl(value, provider)) throw new Error(`${provider}_invalid_live_url`);
}
