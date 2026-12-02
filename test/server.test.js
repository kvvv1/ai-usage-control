import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';

const secret = () => randomBytes(32).toString('hex');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'usage-api-test-'));
  const database = join(directory, 'usage.db');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const delivery = [];
  const key = secret();
  let deliveryStatus = 201;
  const evolution = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    delivery.push({ authorization: req.headers.apikey === key, url: req.url, body });
    res.writeHead(deliveryStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ key: { id: 'test-message-id' } }));
  });
  evolution.listen(0, '127.0.0.1');
  await once(evolution, 'listening');
  t.after(() => { evolution.closeAllConnections(); evolution.close(); });
  const admin = secret(), legacy = secret();
  const env = {
    ...process.env, ADMIN_TOKEN: admin, INGEST_TOKEN: legacy, DATABASE_PATH: database,
    HOST: '127.0.0.1', PORT: '0',
    EVOLUTION_URL: 'http://127.0.0.1:' + evolution.address().port,
    EVOLUTION_API_KEY: key, EVOLUTION_INSTANCE: 'fixture', WHATSAPP_NUMBER: '12025550101',
  };
  let server;
  let base;
  async function start() {
    server = spawn(process.execPath, ['src/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => server.kill());
    const [line] = await Promise.race([
      once(server.stdout, 'data'), once(server.stderr, 'data').then(([error]) => Promise.reject(new Error(String(error)))),
      delay(10000, null, { ref: false }).then(() => { throw Error('Server startup timed out'); }),
    ]);
    base = 'http://127.0.0.1:' + String(line).trim().split(' ').at(-1);
  }
  async function stop() {
    const closed = once(server, 'exit');
    server.kill();
    await closed;
  }
  await start();
  async function request(path, options = {}) {
    const { method = 'GET', token = admin, body } = options;
    return fetch(base + path, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  return { request, delivery, legacy, database, start, stop, mockStatus: status => { deliveryStatus = status; } };
}

test('scoped ingestion, five isolated accounts, protected API, durable Evolution alerts and history', async t => {
  const app = await fixture(t);
  const { request } = app;
  assert.equal((await request('/healthz', { token: '' })).status, 200);
  const html = await request('/', { token: '' });
  assert.match(html.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(await html.text(), /src="\/assets\/dashboard.js"/);
  assert.match((await request('/assets/dashboard.js', { token: '' })).headers.get('content-type'), /javascript/);
  assert.equal((await request('/api/accounts', { token: '' })).status, 401);

  const accounts = await Promise.all(Array.from({ length: 5 }, async (_, index) => {
    const email = 'test-' + index + '@example.com';
    const response = await request('/api/accounts', { method: 'POST', body: { provider: 'codex', email } });
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const issue = await request('/api/accounts/' + id + '/collector-token', { method: 'POST' });
    assert.equal(issue.status, 201);
    assert.equal(issue.headers.get('cache-control'), 'no-store');
    return { id, email, token: (await issue.json()).token };
  }));
  const a = accounts[0];
  const b = accounts[1];
  const reading = account => ({ account_id: account.id, email: account.email, provider: 'codex',
    source: 'codex-app-server', status: 'ok', session_used: 81,
    session_reset: new Date(Date.now() + 3600000).toISOString(),
  });
  const submit = (token, body) => request('/api/readings', { method: 'POST', token, body });
  assert.equal((await submit(a.token, reading(b))).status, 403);
  assert.equal((await submit(a.token, { ...reading(a), email: b.email })).status, 403);
  assert.equal((await submit(a.token, { ...reading(a), session_used: 101 })).status, 400);
  assert.equal((await submit(a.token, { ...reading(a), session_reset: 'tomorrow' })).status, 400);

  assert.equal((await submit(app.legacy, { ...reading(a), source: 'manual-test', session_used: 100 })).status, 201);
  assert.equal((await (await request('/api/accounts')).json()).find(x => x.id === a.id).at, null);
  assert.equal(app.delivery.length, 0);
  const sample = reading(a);
  app.mockStatus(500);
  const simultaneous = await Promise.all(accounts.map(x => submit(x.token, x === a ? sample : { ...reading(x), session_used: 5 })));
  assert.deepEqual(simultaneous.map(r => r.status), [201, 201, 201, 201, 201]);
  assert.equal((await submit(a.token, sample)).status, 200);
  async function waitFor(condition) {
    for (let attempt = 0; attempt < 25; attempt++) {
      const value = await (await request('/api/notifications')).json();
      if (condition(value.jobs)) return value;
      await delay(80);
    }
    assert.fail('Notification state did not settle');
  }
  await waitFor(jobs => jobs[0]?.attempts === 1 && jobs[0]?.state === 'pending');
  assert.equal(app.delivery.length, 1);
  await app.stop();
  const db = new Database(app.database);
  db.prepare('UPDATE notification_jobs SET next_at = 0').run();
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM collector_tokens WHERE token_hash = ?').get(a.token).count, 0);
  db.close();
  app.mockStatus(201);
  await app.start();
  await waitFor(jobs => jobs[0]?.state === 'accepted' && jobs[0]?.provider_id === 'test-message-id');
  assert.equal(app.delivery.length, 2);
  assert.equal(app.delivery[1].authorization, true);
  assert.equal(app.delivery[1].url, '/message/sendText/fixture');
  assert.match(app.delivery[1].body.text, /81% utilizado/);
  assert.equal((await (await request('/api/history/' + a.id)).json()).length, 2);
  assert.equal((await (await request('/api/accounts')).json()).find(x => x.id === a.id).session_used, 81);

  assert.equal((await request('/api/notifications/test', { method: 'POST', token: a.token })).status, 401);
  assert.equal((await request('/api/notifications/test', { method: 'POST' })).status, 200);
  assert.equal((await request('/api/notifications/test', { method: 'POST' })).status, 429);
  const rotated = await request('/api/accounts/' + a.id + '/collector-token', { method: 'POST' });
  const renewed = (await rotated.json()).token;
  assert.equal((await submit(a.token, sample)).status, 401);
  assert.equal((await submit(renewed, sample)).status, 200);
  assert.equal((await request('/api/accounts/' + a.id + '/collector-token', { method: 'DELETE' })).status, 204);
  assert.equal((await submit(renewed, sample)).status, 401);
});
