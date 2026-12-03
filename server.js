#!/usr/bin/env node
/*
 * Tiny Edgewater relay. Zero dependencies, Node 18+.
 *
 *   node server.js          then open  http://localhost:8787
 *
 * Why this exists: the aircraft and bus feeds do not send CORS headers, so a
 * browser page cannot read them directly. This relay fetches them and passes
 * the payload through untouched. It never invents, interpolates, or replays
 * data: if an upstream feed fails, the endpoint returns the error.
 *
 *   /api/aircraft  ADS-B within 5 nm of Edgewater (adsb.fi v3/v2, adsb.lol)
 *   /api/buses     NJ Transit MyBusNow vehicle positions for local routes
 *   /api/health    relay status and source health
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

if (typeof fetch !== 'function') {
  console.error('Node 18 or newer is required (this is ' + process.version + ').');
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const CENTER = { lat: 40.8235, lon: -73.977 };
const RADIUS_NM = Math.max(1, Math.min(25, Number(process.env.RADIUS_NM) || 5));
// NJ Transit routes mapped through or beside Edgewater in OpenStreetMap.
const ROUTES = ['158', '188', '156', '159', '181', '751', '755'];
// Bounding box covering Edgewater and immediate approaches.
const BOX = { s: 40.775, n: 40.87, w: -74.03, e: -73.94 };
const UA = 'TinyEdgewater/2.0 (personal local relay; +https://github.com/21e8-miner/tiny-edgewater)';
const STARTED_AT = Date.now();

const ADSB_SOURCES = [
  {
    name: 'adsb.fi',
    url: `https://opendata.adsb.fi/api/v3/lat/${CENTER.lat}/lon/${CENTER.lon}/dist/${RADIUS_NM}`,
  },
  {
    name: 'adsb.fi (v2)',
    url: `https://opendata.adsb.fi/api/v2/lat/${CENTER.lat}/lon/${CENTER.lon}/dist/${RADIUS_NM}`,
  },
  {
    name: 'adsb.lol',
    url: `https://api.adsb.lol/v2/point/${CENTER.lat}/${CENTER.lon}/${RADIUS_NM}`,
  },
];

// Cooldown map so a stalled upstream does not block every 5-second poll.
const sourceCooldown = new Map();
const COOLDOWN_MS = 60_000;

async function getText(url, ms = 5500) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, application/xml, text/xml, */*;q=0.5',
      },
    });
    if (!r.ok) throw new Error(new URL(url).host + ' answered HTTP ' + r.status);
    return await r.text();
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? new URL(url).host + ' timed out' : e.message);
  } finally {
    clearTimeout(timer);
  }
}

// One upstream request per TTL, shared by every caller. Errors are not cached.
const cache = new Map();
function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.p;
  const p = fn();
  cache.set(key, { at: Date.now(), p });
  p.catch(() => {
    if (cache.get(key) && cache.get(key).p === p) cache.delete(key);
  });
  return p;
}

function normalizeAircraftPayload(name, payload, fetchedAt = Date.now()) {
  const ac = Array.isArray(payload && payload.ac)
    ? payload.ac
    : Array.isArray(payload && payload.aircraft)
      ? payload.aircraft
      : null;
  if (!ac) throw new Error(name + ' returned no aircraft list');
  return {
    source: name,
    fetchedAt,
    feedNow: payload.now || null,
    radiusNm: RADIUS_NM,
    ac,
  };
}

function orderedAdsbSources(now = Date.now()) {
  const healthy = [];
  const cooling = [];
  for (const s of ADSB_SOURCES) {
    const until = sourceCooldown.get(s.name) || 0;
    if (until > now) cooling.push(s);
    else healthy.push(s);
  }
  return [...healthy, ...cooling];
}

async function aircraft() {
  const errors = [];
  for (const src of orderedAdsbSources()) {
    try {
      const raw = await getText(src.url, 5000);
      const parsed = JSON.parse(raw);
      sourceCooldown.delete(src.name);
      return normalizeAircraftPayload(src.name, parsed);
    } catch (e) {
      sourceCooldown.set(src.name, Date.now() + COOLDOWN_MS);
      errors.push(src.name + ': ' + e.message);
    }
  }
  throw new Error(errors.join('; '));
}

function decodeXml(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function parseBuses(xml) {
  const tag = (block, name) => {
    const m = block.match(new RegExp('<' + name + '>([^<]*)</' + name + '>'));
    return m ? decodeXml(m[1].trim()) : '';
  };
  const feedTime = tag(xml, 'time');
  const buses = [];
  for (const m of xml.matchAll(/<bus>([\s\S]*?)<\/bus>/g)) {
    const b = m[1];
    const lat = parseFloat(tag(b, 'lat'));
    const lon = parseFloat(tag(b, 'lon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const deg = parseFloat(tag(b, 'dn'));
    buses.push({
      id: tag(b, 'id'),
      route: tag(b, 'rt'),
      lat,
      lon,
      headsign: tag(b, 'fs'),
      destination: tag(b, 'dd'),
      direction: tag(b, 'd'),
      heading: tag(b, 'dn'),
      headingDeg: Number.isFinite(deg) ? deg : null,
    });
  }
  return { feedTime, buses };
}

async function buses() {
  const errors = [];
  let feedTime = '';
  const seen = new Set();
  const all = [];

  await Promise.all(
    ROUTES.map(async (rt) => {
      try {
        const xml = await getText(
          'https://mybusnow.njtransit.com/bustime/map/getBusesForRoute.jsp?route=' + encodeURIComponent(rt),
          7500
        );
        if (!/<buses\b|<bus\b|<time\b/i.test(xml)) {
          throw new Error('upstream returned non-XML response');
        }
        const p = parseBuses(xml);
        if (p.feedTime) feedTime = p.feedTime;
        for (const b of p.buses) {
          if (b.lat >= BOX.s && b.lat <= BOX.n && b.lon >= BOX.w && b.lon <= BOX.e) {
            const key = b.id || `${b.route}:${b.lat}:${b.lon}`;
            if (seen.has(key)) continue;
            seen.add(key);
            all.push(b);
          }
        }
      } catch (e) {
        errors.push('route ' + rt + ': ' + e.message);
      }
    })
  );

  if (errors.length === ROUTES.length) {
    const blocked = errors.every((e) => /HTTP 403/.test(e));
    throw new Error(
      blocked
        ? 'NJ Transit MyBusNow returned HTTP 403 (upstream access restricted)'
        : errors.join('; ')
    );
  }

  return {
    source: 'NJ Transit MyBusNow',
    fetchedAt: Date.now(),
    feedTime,
    routes: ROUTES,
    buses: all,
    errors,
  };
}

function send(res, code, body, type = 'application/json; charset=utf-8', headOnly = false) {
  res.writeHead(code, {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (headOnly) return res.end();
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function resolveIndexPath() {
  const primary = path.join(__dirname, 'index.html');
  if (fs.existsSync(primary)) return primary;
  return path.join(__dirname, 'tiny-edgewater.html');
}

function createServer(handlers = {}) {
  const getAircraft = handlers.aircraft || (() => cached('ac', 4000, aircraft));
  const getBuses = handlers.buses || (() => cached('bus', 14000, buses));

  return http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      });
      return res.end();
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, { error: 'Method not allowed' });
    }

    const headOnly = req.method === 'HEAD';
    const url = new URL(req.url, 'http://localhost');

    try {
      if (url.pathname === '/api/health') {
        return send(
          res,
          200,
          {
            ok: true,
            service: 'tiny-edgewater-relay',
            version: '2.0.0',
            uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
            routes: ROUTES,
            radiusNm: RADIUS_NM,
          },
          'application/json; charset=utf-8',
          headOnly
        );
      }
      if (url.pathname === '/api/aircraft') {
        return send(res, 200, await getAircraft(), 'application/json; charset=utf-8', headOnly);
      }
      if (url.pathname === '/api/buses') {
        return send(res, 200, await getBuses(), 'application/json; charset=utf-8', headOnly);
      }
      if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/tiny-edgewater.html') {
        const html = fs.readFileSync(resolveIndexPath());
        return send(res, 200, html, 'text/html; charset=utf-8', headOnly);
      }
      send(res, 404, { error: 'Not found' }, 'application/json; charset=utf-8', headOnly);
    } catch (e) {
      send(res, 502, { error: e.message }, 'application/json; charset=utf-8', headOnly);
    }
  });
}

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`Tiny Edgewater is running at http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}`);
    console.log('Leave this window open. Press Ctrl+C to stop.');
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  parseBuses,
  decodeXml,
  normalizeAircraftPayload,
  createServer,
  CENTER,
  ROUTES,
  BOX,
};
