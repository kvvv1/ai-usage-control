import express from 'express';
import helmet from 'helmet';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { createNotifications, deliver, notificationConfig } from './notifications.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const admin = process.env.ADMIN_TOKEN;
const ingest = process.env.INGEST_TOKEN;
const placeholders = ['replace-with-24-plus-random-characters', 'another-24-plus-random-secret'];
if (!admin || !ingest || admin.length < 24 || ingest.length < 24 ||
    admin === ingest || placeholders.some(value => value === admin || value === ingest)) {
  throw Error('Set two distinct 24+ character tokens');
}

process.umask(0o077);
const dbPath = process.env.DATABASE_PATH || './data/usage.db';
mkdirSync(dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS accounts(
 id TEXT PRIMARY KEY, provider TEXT NOT NULL, email TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
 plan TEXT NOT NULL DEFAULT '', monthly_brl REAL NOT NULL DEFAULT 0, UNIQUE(provider,email));
CREATE TABLE IF NOT EXISTS readings(
 id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 at TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, session_used REAL, weekly_used REAL,
 session_reset TEXT, weekly_reset TEXT, error_code TEXT);
CREATE INDEX IF NOT EXISTS readings_account ON readings(account_id,id DESC);
CREATE TABLE IF NOT EXISTS alerts(key TEXT PRIMARY KEY, sent_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS collector_tokens(
 account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE
);`);

const evolution = notificationConfig();
const notifications = createNotifications(db, evolution);
const app = express();
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
app.use(helmet({ contentSecurityPolicy: {
  directives: { upgradeInsecureRequests: null },
} }));
app.use('/api', (_, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.json({ limit: '16kb' }));

function hash(value) {
  return createHash('sha256').update(value).digest();
}

function bearer(req) {
  return /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1];
}

function matches(value, key) {
  return Boolean(value && timingSafeEqual(hash(value), hash(key)));
}

function auth(key) {
  return (req, res, next) => matches(bearer(req), key)
    ? next()
    : res.status(401).json({ error: 'unauthorized' });
}

const provider = z.enum(['claude', 'codex', 'openrouter']);
const email = z.string().trim().email().max(254).transform(value => value.toLowerCase());
const account = z.object({
  provider, email,
  label: z.string().max(80).default(''),
  plan: z.string().max(80).default(''),
  monthly_brl: z.number().min(0).max(100000).default(0),
}).strict();
const percent = z.number().min(0).max(100).nullable().default(null);
const date = z.string().datetime({ offset: true })
  .refine(value => Number.isFinite(Date.parse(value)))
  .transform(value => new Date(value).toISOString())
  .nullable().default(null);
const reading = z.object({
  account_id: z.string().uuid(),
  provider: provider.optional(),
  email: email.optional(),
  status: z.enum(['ok', 'stale', 'auth_error', 'rate_limited', 'error']),
  source: z.string().trim().min(2).max(80),
  session_used: percent,
  weekly_used: percent,
  session_reset: date,
  weekly_reset: date,
  error_code: z.string().max(120).nullable().default(null),
}).strict();

const accountById = db.prepare('SELECT * FROM accounts WHERE id = ?');
const latestReading = db.prepare('SELECT * FROM readings WHERE account_id = ? AND source <> ? ORDER BY id DESC LIMIT 1');
const testSource = 'manual-test';
const collectorSources = new Map([['claude', 'claude-statusline'], ['codex', 'codex-app-server']]);

app.get('/healthz', (_, res) => res.json({ ok: true }));
app.get('/', (_, res) => res.sendFile('index.html', { root: publicDir }));
app.use('/assets', express.static(publicDir, { index: false, redirect: false }));
app.get('/api/accounts', auth(admin), (_, res) => {
  res.json(db.prepare(`SELECT a.*,r.at,r.status,r.source,r.session_used,r.weekly_used,r.session_reset,r.weekly_reset
    FROM accounts a LEFT JOIN readings r ON r.id = (SELECT id FROM readings WHERE account_id = a.id
    AND source <> ? ORDER BY id DESC LIMIT 1) ORDER BY provider,email`).all(testSource));
});
app.post('/api/accounts', auth(admin), (req, res, next) => {
  const parsed = account.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: z.flattenError(parsed.error) });
  const id = randomUUID();
  const a = parsed.data;
  try {
    db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?)').run(id, a.provider, a.email, a.label, a.plan, a.monthly_brl);
    res.status(201).json({ id });
  } catch (error) {
    if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') return next(error);
    res.status(409).json({ error: 'duplicate_account' });
  }
});
app.delete('/api/accounts/:id', auth(admin), (req, res) => {
  const result = db.prepare('DELETE FROM accounts WHERE id = ?').run(req.params.id);
  res.status(result.changes ? 204 : 404).end();
});
app.get('/api/history/:id', auth(admin), (req, res) => {
  res.json(db.prepare('SELECT * FROM readings WHERE account_id = ? ORDER BY id DESC LIMIT 250').all(req.params.id));
});
app.post('/api/accounts/:id/collector-token', auth(admin), (req, res) => {
  const a = accountById.get(req.params.id);
  if (!a) return res.status(404).json({ error: 'unknown_account' });
  if (!collectorSources.has(a.provider)) return res.status(400).json({ error: 'collector_unavailable' });
  const token = 'uc_' + randomBytes(32).toString('base64url');
  db.prepare(`INSERT INTO collector_tokens VALUES(?,?) ON CONFLICT(account_id)
    DO UPDATE SET token_hash = excluded.token_hash`).run(a.id, hash(token).toString('hex'));
  res.status(201).json({ token });
});
app.delete('/api/accounts/:id/collector-token', auth(admin), (req, res) => {
  db.prepare('DELETE FROM collector_tokens WHERE account_id = ?').run(req.params.id);
  res.status(204).end();
});

const metricFields = ['status', 'source', 'session_used', 'weekly_used', 'session_reset', 'weekly_reset', 'error_code'];
app.post('/api/readings', (req, res) => {
  const token = bearer(req);
  const legacy = matches(token, ingest);
  const scope = !legacy && /^uc_[A-Za-z0-9_-]{43}$/.test(token ?? '') &&
    db.prepare('SELECT account_id FROM collector_tokens WHERE token_hash = ?').get(hash(token).toString('hex'));
  if (!legacy && !scope) return res.status(401).json({ error: 'unauthorized' });

  const parsed = reading.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: z.flattenError(parsed.error) });
  const x = parsed.data;
  if (scope && scope.account_id !== x.account_id) return res.status(403).json({ error: 'account_scope' });
  const a = accountById.get(x.account_id);
  if (!a) return res.status(404).json({ error: 'unknown_account' });
  if (scope && (x.provider !== a.provider || x.email !== a.email || x.source !== collectorSources.get(a.provider))) {
    return res.status(403).json({ error: 'account_identity' });
  }

  const now = Date.now();
  const created = storeReading(a, x, now, Boolean(scope));
  res.status(created ? 201 : 200).json({ ok: true });
  void notifications.drain();
});

const insertReading = db.prepare(`INSERT INTO readings
  (account_id,at,status,source,session_used,weekly_used,session_reset,weekly_reset,error_code)
  VALUES (?,?,?,?,?,?,?,?,?)`);
const storeReading = db.transaction((a, x, now, scoped) => {
  const previous = scoped ? latestReading.get(a.id, testSource) : null;
  const duplicate = previous && now - Date.parse(previous.at) < 300000 &&
    metricFields.every(key => previous[key] === x[key]);
  if (!duplicate) {
    insertReading.run(a.id, new Date(now).toISOString(), ...metricFields.map(key => x[key]));
  }
  notifications.queue(a, x, now);
  return !duplicate;
});

app.get('/api/notifications', auth(admin), (_, res) => {
  const jobs = db.prepare(`SELECT account_id,state,attempts,provider_id,error_code,created_at
    FROM notification_jobs ORDER BY created_at DESC LIMIT 30`).all();
  res.json({ configured: Boolean(evolution), jobs });
});

let nextManualTest = 0;
app.post('/api/notifications/test', auth(admin), async (_, res) => {
  if (!evolution) return res.status(503).json({ error: 'whatsapp_unconfigured' });
  if (Date.now() < nextManualTest) return res.status(429).json({ error: 'test_cooldown' });
  nextManualTest = Date.now() + 60000;
  try {
    const result = await deliver(evolution, 'Codexy · Teste da integração de alertas do AI Usage Control.');
    if (!result.id) return res.status(502).json({ error: result.error });
    res.json({ accepted: true });
  } catch {
    res.status(502).json({ error: 'notification_failed' });
  }
});

app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' });
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
  console.error('Request failed');
  res.status(500).json({ error: 'internal_error' });
});

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3030);
const server = app.listen(port, host, () => {
  console.log('AI Usage Control listening', host, server.address().port);
  void notifications.drain();
});
