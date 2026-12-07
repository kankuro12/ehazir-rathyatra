const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { WebSocket, WebSocketServer } = require('ws');
const { open } = require('../db');
const { hashPassword } = require('../auth');
const { createAlerts } = require('../alerts');
const { createApp, connectMargaTrack, attachLive } = require('../server');

const listen = (srv) => new Promise((r) => srv.listen(0, () => r(srv)));
const until = async (fn) => { for (let i = 0; i < 100; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timeout'); };
const env = { COOKIE_SECURE: '0' };

async function setup() {
  const db = open(':memory:');
  db.prepare('INSERT INTO admins (username, pass) VALUES (?,?)').run('ops', hashPassword('correct horse battery'));
  const fired = [], pushed = [];
  const alerts = createAlerts(db, { env, onFire: (a) => fired.push(a), sendPush: async (sub, payload) => { pushed.push(JSON.parse(payload)); } });
  const server = await listen(http.createServer(createApp(db, { env, alerts })));
  return { db, alerts, fired, pushed, server, base: `http://localhost:${server.address().port}` };
}
async function login(base, password = 'correct horse battery') {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ops', password }) });
  if (!r.ok) return { status: r.status };
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const me = await fetch(base + '/api/admin/me', { headers: { cookie } }).then((x) => x.json());
  return { status: r.status, cookie, csrf: me.csrf, setCookie: r.headers.get('set-cookie') };
}

test('admin auth: login, httpOnly cookie, csrf, logout, protected page', async () => {
  const { server, base } = await setup();
  assert.strictEqual((await login(base, 'wrong password!!')).status, 401);
  const s = await login(base);
  assert.match(s.setCookie, /HttpOnly/); assert.match(s.setCookie, /SameSite=Strict/);

  const stops = await fetch(base + '/api/stops').then((r) => r.json());
  assert.strictEqual(stops.length, 41);
  const put = (h) => fetch(base + `/api/admin/stops/${stops[0].id}`, { method: 'PUT', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify({ ...stops[0], lat: 27.6 }) });
  assert.strictEqual((await put({})).status, 401);
  assert.strictEqual((await put({ cookie: s.cookie })).status, 403); // no csrf
  assert.strictEqual((await put({ cookie: s.cookie, 'x-csrf': 'x'.repeat(48) })).status, 403);
  assert.strictEqual((await put({ cookie: s.cookie, 'x-csrf': s.csrf })).status, 204);

  assert.strictEqual((await fetch(base + '/admin', { redirect: 'manual' })).status, 302);
  assert.strictEqual((await fetch(base + '/admin', { headers: { cookie: s.cookie } })).status, 200);
  assert.strictEqual((await fetch(base + '/admin.html')).status, 404); // private page never served statically

  await fetch(base + '/api/logout', { method: 'POST', headers: { cookie: s.cookie } });
  assert.strictEqual((await fetch(base + '/api/admin/me', { headers: { cookie: s.cookie } })).status, 401);
  server.close();
});

test('login is rate limited', async () => {
  const { server, base } = await setup();
  let last;
  for (let i = 0; i < 11; i++) last = await login(base, 'nope nope nope');
  assert.strictEqual(last.status, 429);
  server.close();
});

test('alerts: validation, message sends on save, place fires on entry per repeat rule, time fires when due, push', async () => {
  const { db, alerts, fired, pushed, server, base } = await setup();
  const s = await login(base);
  const post = (b) => fetch(base + '/api/admin/alerts', { method: 'POST', headers: { 'content-type': 'application/json', cookie: s.cookie, 'x-csrf': s.csrf }, body: JSON.stringify(b) });

  assert.strictEqual((await post({ title: 'x', trigger: 'place', lat: 27, lng: 83, radius_m: 10 })).status, 400); // radius too small
  assert.strictEqual((await post({ title: 'x', trigger: 'now', image: 'javascript:alert(1)' })).status, 400);

  const keys = { p256dh: 'p', auth: 'a' };
  assert.strictEqual(alerts.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys }), true);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://push.example/1', 'https://10.0.0.5/admin', 'https://fcm.googleapis.com.evil.com/x',
    'https://evil.com/fcm.googleapis.com', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x'])
    assert.strictEqual(alerts.subscribe({ endpoint: bad, keys }), false, bad);
  assert.strictEqual((await post({ title: 'Welcome', trigger: 'now', show_as: 'card', push: true })).status, 201);
  assert.strictEqual(fired.at(-1).title, 'Welcome');
  await until(() => pushed.length === 1);

  // place: 2 km around Butwal, once per day
  await post({ title: 'Rath reaching Butwal', trigger: 'place', lat: 27.7006, lng: 83.4483, radius_m: 2000, repeat: 'daily', push: true });
  const n = fired.length;
  alerts.onFix({ lat: 27.5, lng: 83.45 });            // outside
  assert.strictEqual(fired.length, n);
  alerts.onFix({ lat: 27.701, lng: 83.449 });          // enters
  assert.strictEqual(fired.at(-1).title, 'Rath reaching Butwal');
  alerts.onFix({ lat: 27.702, lng: 83.449 });          // still inside: no repeat
  alerts.onFix({ lat: 27.5, lng: 83.45 }); alerts.onFix({ lat: 27.701, lng: 83.449 }); // leaves + re-enters same day
  assert.strictEqual(fired.length, n + 1);
  await until(() => pushed.length === 2);

  // time: due in the past -> fires on tick, once
  await post({ title: 'Bhajan 6 PM', trigger: 'time', at: new Date(Date.now() - 1000).toISOString() });
  alerts.tick(); alerts.tick();
  assert.strictEqual(fired.filter((a) => a.title === 'Bhajan 6 PM').length, 1);

  const notices = await fetch(base + '/api/notices').then((r) => r.json());
  assert.deepStrictEqual(notices.map((a) => a.title).sort(), ['Bhajan 6 PM', 'Rath reaching Butwal', 'Welcome']);
  assert.ok(!('lat' in notices[0]), 'public notices do not leak alert areas');
  server.close(); db.close();
});

test('alert me: per-phone point, pushes only that phone on entering its radius, once per day', async () => {
  const { db, alerts, pushed, server, base } = await setup();
  const keys = { p256dh: 'p', auth: 'a' };
  const A = 'https://fcm.googleapis.com/fcm/send/phoneA', B = 'https://fcm.googleapis.com/fcm/send/phoneB';
  alerts.subscribe({ endpoint: A, keys }); alerts.subscribe({ endpoint: B, keys });
  const near = (endpoint, n) => fetch(base + '/api/push/near', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint, near: n }) });

  assert.strictEqual((await near('https://fcm.googleapis.com/fcm/send/unknown', { lat: 28.2, lng: 83.98, radius_m: 5000 })).status, 400); // not subscribed
  assert.strictEqual((await near(A, { lat: 28.2, lng: 83.98, radius_m: 1234 })).status, 400);            // radius not offered
  assert.strictEqual((await near(A, { lat: 28.209612, lng: 83.985612, radius_m: 5000, label: 'your location' })).status, 204); // Pokhara (GPS)
  assert.strictEqual((await near(B, { lat: 27.7006, lng: 83.4483, radius_m: 2000, label: 'Butwal' })).status, 204);            // picked stop
  assert.deepStrictEqual({ ...db.prepare('SELECT lat, lng FROM push_subs WHERE endpoint=?').get(A) }, { lat: 28.21, lng: 83.986 }); // stored rounded

  alerts.onFix({ lat: 28.0, lng: 83.9 });       // ~23 km from Pokhara: nobody
  alerts.onFix({ lat: 28.18, lng: 83.97 });     // ~3.5 km: phone A only
  await until(() => pushed.length === 1);
  assert.match(pushed[0].title, /नजिक/);
  alerts.onFix({ lat: 28.19, lng: 83.98 });     // still inside: no repeat
  alerts.onFix({ lat: 28.0, lng: 83.9 }); alerts.onFix({ lat: 28.18, lng: 83.97 }); // leaves + re-enters same day: no repeat
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(pushed.length, 1);

  assert.strictEqual((await near(A, null)).status, 204);  // turn off
  assert.strictEqual(db.prepare('SELECT lat FROM push_subs WHERE endpoint=?').get(A).lat, null);
  server.close(); db.close();
});

test('MargaTrack ws -> sqlite -> /live relay', async () => {
  const { db, server, base } = await setup();
  const broadcast = attachLive(server, db);
  let sessionBody, historyAuth, mtSocket;
  const mt = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/integration/history')) { // MargaTrack has a fix we never got live (05:02)
      historyAuth = req.headers.authorization;
      return res.end(JSON.stringify([{ deviceTime: '2026-12-06T05:00:00.000Z', lat: 27.5, lon: 83.45, speedKn: 10 }, { deviceTime: '2026-12-06T05:02:00.000Z', lat: 27.52, lon: 83.46, speedKn: 10 }]));
    }
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      sessionBody = JSON.parse(b);
      res.end(JSON.stringify({ token: 'tok', expiresIn: 86400 }));
    });
  });
  new WebSocketServer({ server: mt, path: '/ws' }).on('connection', (ws, req) => {
    mtSocket = ws;
    assert.match(req.url, /token=tok/);
    ws.send(JSON.stringify({ type: 'snapshot', positions: [{ vehicle_id: 1, lat: 1, lon: 1 }, { vehicle_id: 7, lat: 27.5, lon: 83.45, speed_kn: 10, device_time: '2026-12-06T05:00:00Z' }] }));
    setTimeout(() => ws.send(JSON.stringify({ type: 'position', vehicleId: 7, position: { lat: 27.6, lon: 83.5, speedKn: 20, deviceTime: '2026-12-06T05:10:00Z' } })), 100);
  });
  await listen(mt);
  const got = [];
  const viewer = new WebSocket(base.replace('http', 'ws') + '/live');
  viewer.on('message', (d) => got.push(JSON.parse(d)));
  await new Promise((r) => viewer.on('open', r));
  let trailed = 0;
  const feed = connectMargaTrack(db, (fix) => broadcast({ type: 'pos', ...fix }), { MARGATRACK_URL: `http://localhost:${mt.address().port}`, MARGATRACK_API_KEY: 'fk_x', MARGATRACK_CLIENT_ID: 'rath', MARGATRACK_VEHICLE_ID: '7' }, () => trailed++);
  await until(() => got.length >= 2);
  assert.deepStrictEqual(sessionBody.vehicleIds, [7]);
  assert.deepStrictEqual([got[0].type, got[0].lat, got[1].lat, Math.round(got[1].speed)], ['pos', 27.5, 27.6, 37]);

  // a late (buffered) fix from 05:05 is slotted between 05:00 and 05:10: trail in time order, live position unchanged
  await feed.backfill(1); assert.strictEqual(trailed, 1, 'history backfill added the missed 05:02 fix');
  mtSocket.send(JSON.stringify({ type: 'position_late', vehicleId: 7, position: { lat: 27.55, lon: 83.48, speedKn: 15, deviceTime: '2026-12-06T05:05:00Z' } }));
  await until(() => trailed >= 2);
  const trail = await fetch(base + '/api/trail').then((r) => r.json());
  assert.deepStrictEqual(trail.map((p) => p.lat), [27.5, 27.52, 27.55, 27.6]);
  assert.strictEqual((await fetch(base + '/api/live').then((r) => r.json())).lat, 27.6, 'late fix never becomes the live position');
  assert.strictEqual(got.filter((m) => m.type === 'pos').length, 2, 'late fix not relayed as a live position');
  assert.match(historyAuth, /^Bearer tok$/, 'history uses the session token');
  feed.stop(); viewer.close(); mt.close(); server.close();
});
