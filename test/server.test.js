'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseBuses,
  parseFaaStatus,
  decodeXml,
  normalizeAircraftPayload,
  normalizeOpenSkyPayload,
  createServer,
} = require('../server');

test('decodeXml decodes standard named and numeric entities', () => {
  assert.equal(decodeXml('GWB &amp; FT LEE &lt;EXP&gt; &#39;A&#39; &#x26;'), "GWB & FT LEE <EXP> 'A' &");
  assert.equal(decodeXml(''), '');
});

test('parseBuses extracts valid buses, decodes XML entities, and skips invalid coordinates', () => {
  const sample = `
    <buses>
      <time>1:15 PM</time>
      <bus>
        <id>5432</id>
        <rt>158</rt>
        <lat>40.8231</lat>
        <lon>-73.9772</lon>
        <fs>158 PORT AUTHORITY &amp; RIVER RD</fs>
        <dd>New York</dd>
        <d>South Bound</d>
        <dn>195</dn>
      </bus>
      <bus>
        <id>9999</id>
        <rt>158</rt>
        <lat>not-a-number</lat>
        <lon>-73.98</lon>
      </bus>
    </buses>
  `;
  const parsed = parseBuses(sample);
  assert.equal(parsed.feedTime, '1:15 PM');
  assert.equal(parsed.buses.length, 1);
  assert.deepEqual(parsed.buses[0], {
    id: '5432',
    route: '158',
    lat: 40.8231,
    lon: -73.9772,
    headsign: '158 PORT AUTHORITY & RIVER RD',
    destination: 'New York',
    direction: 'South Bound',
    heading: '195',
    headingDeg: 195,
  });
});

test('normalizeAircraftPayload supports v3 (ac), v2 (aircraft), and OpenSky state vectors', () => {
  const v3 = normalizeAircraftPayload('adsb.fi', { now: 123, ac: [{ hex: 'abc123' }] }, 1000);
  assert.equal(v3.source, 'adsb.fi');
  assert.equal(v3.ac.length, 1);

  const v2 = normalizeAircraftPayload('adsb.fi (v2)', { now: 456, aircraft: [{ hex: 'def456' }] }, 2000);
  assert.equal(v2.source, 'adsb.fi (v2)');
  assert.equal(v2.ac[0].hex, 'def456');

  const os = normalizeOpenSkyPayload({
    time: 1000,
    states: [['a02a69', 'UAL123 ', 'United States', 998, 999, -73.97, 40.82, 1000, false, 100, 180, 5, null, 1020, '1200']],
  }, 1000000);
  assert.equal(os.source, 'OpenSky Network');
  assert.equal(os.ac.length, 1);
  assert.equal(os.ac[0].hex, 'a02a69');
  assert.equal(os.ac[0].flight, 'UAL123');
  assert.equal(os.ac[0].alt_baro, 3281);
  assert.equal(os.ac[0].gs, 194);
  assert.equal(os.ac[0].seen_pos, 2);

  assert.throws(() => normalizeAircraftPayload('bad', {}), /returned no aircraft list/);
});

test('parseFaaStatus parses ground stops, ground delays, and arrival/departure delays for NYC metro airports', () => {
  const xml = `
    <AIRPORT_STATUS_INFORMATION>
      <Update_Time>Thu Dec 3 19:00:00 2026 GMT</Update_Time>
      <Delay_type><Name>Ground Delay Programs</Name><Ground_Delay_List>
        <Ground_Delay><ARPT>EWR</ARPT><Reason>wind</Reason><Avg>42 minutes</Avg><Max>1 hour</Max></Ground_Delay>
      </Ground_Delay_List></Delay_type>
      <Delay_type><Name>Ground Stop</Name><Ground_Stop_List>
        <Program><ARPT>TEB</ARPT><Reason>volume</Reason><End_Time>20:00 UTC</End_Time></Program>
      </Ground_Stop_List></Delay_type>
      <Delay_type><Name>General</Name><Arrival_Departure_Delay_List>
        <Delay><ARPT>LGA</ARPT><Reason>WX</Reason><Arrival_Departure Type="Arrival"><Min>16 min</Min><Max>30 min</Max><Trend>Increasing</Trend></Arrival_Departure></Delay>
      </Arrival_Departure_Delay_List></Delay_type>
    </AIRPORT_STATUS_INFORMATION>
  `;
  const parsed = parseFaaStatus(xml, 1000);
  const byCode = Object.fromEntries(parsed.airports.map((a) => [a.code, a]));
  assert.equal(byCode.TEB.status, 'ground_stop');
  assert.equal(byCode.EWR.status, 'ground_delay');
  assert.equal(byCode.LGA.status, 'delay');
  assert.equal(byCode.JFK.status, 'normal');
});

test('HTTP server serves health, SSE /api/stream, mocked APIs, index HTML, CORS, and 404/405', async () => {
  const srv = createServer({
    aircraft: async () => ({ source: 'mock', fetchedAt: 1, feedNow: 1, radiusNm: 5, ac: [{ hex: 'abc' }] }),
    buses: async () => ({ source: 'mock', fetchedAt: 1, feedTime: '', routes: ['158'], buses: [], errors: [] }),
    airports: async () => ({ source: 'mock', fetchedAt: 1, updateTime: 'now', airports: [{ code: 'TEB', name: 'Teterboro', status: 'normal', events: [] }] }),
    cameras: async () => ({ source: 'mock', fetchedAt: 1, cameras: [{ id: 'c1', name: 'Test Cam', lat: 40.82, lon: -73.95, imageUrl: 'https://example.com/1.jpg' }] }),
    extras: async () => ({ source: 'mock', fetchedAt: 1, elements: [] }),
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    const health = await fetch(base + '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('access-control-allow-origin'), '*');
    const hj = await health.json();
    assert.equal(hj.ok, true);
    assert.equal(hj.stream, true);

    const ac = await fetch(base + '/api/aircraft');
    assert.equal(ac.status, 200);
    assert.equal((await ac.json()).ac.length, 1);

    const ex = await fetch(base + '/api/extras');
    assert.equal(ex.status, 200);
    assert.deepEqual((await ex.json()).elements, []);

    const ap = await fetch(base + '/api/airports');
    assert.equal(ap.status, 200);
    assert.equal((await ap.json()).airports[0].code, 'TEB');

    const cam = await fetch(base + '/api/cameras');
    assert.equal(cam.status, 200);
    assert.equal((await cam.json()).cameras[0].id, 'c1');

    // Verify SSE /api/stream emits hello and aircraft events
    const ctl = new AbortController();
    const sseRes = await fetch(base + '/api/stream', { signal: ctl.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (!buf.includes('event: aircraft')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
    }
    ctl.abort();
    assert.match(buf, /event: hello/);
    assert.match(buf, /event: aircraft/);

    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.match(await home.text(), /Tiny Edgewater/);

    const legacy = await fetch(base + '/tiny-edgewater.html', { method: 'HEAD' });
    assert.equal(legacy.status, 200);

    const opt = await fetch(base + '/api/health', { method: 'OPTIONS' });
    assert.equal(opt.status, 204);

    const post = await fetch(base + '/api/health', { method: 'POST' });
    assert.equal(post.status, 405);

    const missing = await fetch(base + '/does-not-exist');
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
