/*
 * Optional Cloudflare Worker relay for public Tiny Edgewater deployments.
 *
 * Deploy with Wrangler (`wrangler deploy`) or paste into the Cloudflare Workers
 * dashboard, then connect your GitHub Pages site via:
 *   https://<user>.github.io/tiny-edgewater/?relay=https://<your-worker>.workers.dev
 *
 * Never invents, interpolates, or replays data.
 */

const CENTER = { lat: 40.8235, lon: -73.977 };
const RADIUS_NM = 5;
const ROUTES = ['158', '188', '156', '159', '181', '751', '755'];
const BOX = { s: 40.775, n: 40.87, w: -74.03, e: -73.94 };
const UA = 'TinyEdgewater/2.0 (Cloudflare Worker relay)';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function getText(url, ms = 5500) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: { 'User-Agent': UA, Accept: '*/*' },
    });
    if (!r.ok) throw new Error(new URL(url).host + ' answered HTTP ' + r.status);
    return await r.text();
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? new URL(url).host + ' timed out' : e.message);
  } finally {
    clearTimeout(timer);
  }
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

async function fetchAircraft() {
  const sources = [
    ['adsb.fi', `https://opendata.adsb.fi/api/v3/lat/${CENTER.lat}/lon/${CENTER.lon}/dist/${RADIUS_NM}`],
    ['adsb.fi (v2)', `https://opendata.adsb.fi/api/v2/lat/${CENTER.lat}/lon/${CENTER.lon}/dist/${RADIUS_NM}`],
    ['adsb.lol', `https://api.adsb.lol/v2/point/${CENTER.lat}/${CENTER.lon}/${RADIUS_NM}`],
  ];
  const errors = [];
  for (const [name, url] of sources) {
    try {
      const j = JSON.parse(await getText(url, 5000));
      const ac = Array.isArray(j.ac) ? j.ac : Array.isArray(j.aircraft) ? j.aircraft : null;
      if (!ac) throw new Error(name + ' returned no aircraft list');
      return { source: name, fetchedAt: Date.now(), feedNow: j.now || null, radiusNm: RADIUS_NM, ac };
    } catch (e) {
      errors.push(name + ': ' + e.message);
    }
  }
  throw new Error(errors.join('; '));
}

async function fetchBuses() {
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
        if (!/<buses\b|<bus\b|<time\b/i.test(xml)) throw new Error('non-XML response');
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
  return { source: 'NJ Transit MyBusNow', fetchedAt: Date.now(), feedTime, routes: ROUTES, buses: all, errors };
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Method not allowed' }, 405);
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/api/health') {
        return json({ ok: true, service: 'tiny-edgewater-worker', version: '2.0.0', routes: ROUTES, radiusNm: RADIUS_NM });
      }
      if (pathname === '/api/aircraft') return json(await fetchAircraft());
      if (pathname === '/api/buses') return json(await fetchBuses());
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: e.message }, 502);
    }
  },
};
