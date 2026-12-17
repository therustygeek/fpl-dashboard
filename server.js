'use strict';
// Personal FPL dashboard server: zero dependencies, Node 18+.
// Proxies the official FPL API server-side with TTL caching, in-flight de-duplication,
// stale-on-error fallback and a back-off after HTTP 429.
require('./add-scorers-tab.js');
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const BASE = process.env.FPL_BASE || 'https://fantasy.premierleague.com/api';
const PUB = path.join(__dirname, 'public');

const cache = new Map();     // key -> {data, t}
const inflight = new Map();  // key -> Promise
let cooldownUntil = 0;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
};

async function load(key, upstream, ttl) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.t < ttl * 1000) return { data: hit.data, fetchedAt: hit.t, stale: false, cached: true };
  if (inflight.has(key)) return inflight.get(key);

  const p = (async () => {
    try {
      if (Date.now() < cooldownUntil) throw Object.assign(new Error('Rate limited by FPL; backing off briefly'), { status: 429 });
      const r = await fetch(BASE + upstream, {
        headers: { 'User-Agent': 'Mozilla/5.0 (personal-fpl-dashboard)', Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if (r.status === 429) cooldownUntil = Date.now() + 30000;
      if (!r.ok) {
        const msg = r.status === 404 ? 'Not found (check manager ID or gameweek)'
          : r.status === 503 ? 'FPL API is being updated, try again shortly'
          : r.status === 429 ? 'Rate limited by FPL; backing off briefly'
          : 'Upstream HTTP ' + r.status;
        throw Object.assign(new Error(msg), { status: r.status });
      }
      const data = await r.json();
      const t = Date.now();
      cache.set(key, { data, t });
      return { data, fetchedAt: t, stale: false, cached: false };
    } catch (err) {
      if (hit) return { data: hit.data, fetchedAt: hit.t, stale: true, error: err.message };
      throw err;
    } finally { inflight.delete(key); }
  })();
  inflight.set(key, p);
  return p;
}

const routes = [
  [/^\/api\/bootstrap$/, () => ['bootstrap', '/bootstrap-static/', 300]],
  [/^\/api\/fixtures$/, () => ['fixtures', '/fixtures/', 600]],
  [/^\/api\/entry\/(\d+)$/, m => ['entry' + m[1], `/entry/${m[1]}/`, 120]],
  [/^\/api\/entry\/(\d+)\/history$/, m => ['hist' + m[1], `/entry/${m[1]}/history/`, 300]],
  [/^\/api\/entry\/(\d+)\/transfers$/, m => ['tr' + m[1], `/entry/${m[1]}/transfers/`, 300]],
  [/^\/api\/entry\/(\d+)\/picks\/(\d{1,2})$/, m => [`picks${m[1]}_${m[2]}`, `/entry/${m[1]}/event/${m[2]}/picks/`, 120]],
  [/^\/api\/live\/(\d{1,2})$/, m => ['live' + m[1], `/event/${m[1]}/live/`, 60]],
  [/^\/api\/element\/(\d+)$/, m => ['el' + m[1], `/element-summary/${m[1]}/`, 1800]],
];

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (p === '/api/health') return send(res, 200, { ok: true, cached: cache.size, backoff: Math.max(0, cooldownUntil - Date.now()) });
  if (p.startsWith('/api/')) {
    for (const [re, fn] of routes) {
      const m = p.match(re);
      if (!m) continue;
      const [key, upstream, ttl] = fn(m);
      try { return send(res, 200, await load(key, upstream, ttl)); }
      catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: e.message, status: e.status || null }); }
    }
    return send(res, 404, { error: 'Unknown endpoint' });
  }
  const file = path.normalize(path.join(PUB, p === '/' ? 'index.html' : p));
  if (!file.startsWith(PUB)) return send(res, 403, 'Forbidden', 'text/plain');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not found', 'text/plain');
    send(res, 200, buf, MIME[path.extname(file)] || 'application/octet-stream');
  });
}).listen(PORT, () => console.log(`FPL dashboard running at http://localhost:${PORT}`));
