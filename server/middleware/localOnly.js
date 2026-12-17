const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const LOCAL_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

// Rejects DNS-rebinding Host headers and cross-origin browser requests while
// allowing same-origin / Vite-proxied / local CLI traffic with zero setup.
export function localOnly(req, res, next) {
  const host = req.headers?.host;
  if (!host || !LOCAL_HOST_RE.test(host)) {
    return res.status(403).json({ error: 'Forbidden host' });
  }

  const origin = req.headers?.origin;
  if (origin && !LOCAL_ORIGIN_RE.test(origin)) {
    return res.status(403).json({ error: 'Forbidden origin' });
  }

  const fetchSite = req.headers?.['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') {
    return res.status(403).json({ error: 'Forbidden cross-site request' });
  }

  next();
}
