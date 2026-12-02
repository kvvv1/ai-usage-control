import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { claudeWindows, collectClaude } from '../collectors/claude.js';
import { codexWindows, collectCodex } from '../collectors/codex.js';
import { collectorConfig } from '../collectors/shared.js';
import { project } from '../public/dashboard.js';

const email = 'test@example.invalid';
const reset = 1900000000;

async function executable(t, body) {
  const directory = await mkdtemp(join(tmpdir(), 'usage-cli-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fake-provider');
  await writeFile(path, '#!/usr/bin/env node\n' + body, { mode: 0o700 });
  return path;
}

test('Codex recognizes windows by duration and keeps an explicitly returned zero', () => {
  const result = codexWindows({ rateLimitsByLimitId: { codex: {
    primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: reset },
    secondary: { usedPercent: 32, windowDurationMins: 15, resetsAt: reset },
  } } });
  assert.equal(result.session_used, null);
  assert.equal(result.weekly_used, 0);
  assert.equal(result.weekly_reset, new Date(reset * 1000).toISOString());
  assert.equal(codexWindows({ rateLimits: { limitId: 'codex_other', primary: { usedPercent: 15, windowDurationMins: 300 } } }).session_used, null);
});

test('Codex collector completes the documented handshake and verifies the local account', async t => {
  const cli = await executable(t, `
    if (process.env.USAGE_COLLECTOR_TOKEN) process.exit(10);
    const rl = require('node:readline').createInterface({ input: process.stdin });
    let initialized = false;
    rl.on('line', line => {
      const rpc = JSON.parse(line);
      if (rpc.method === 'initialized') { initialized = true; return; }
      const data = {
        initialize: {},
        'account/read': { account: { type: 'chatgpt', email: 'TEST@example.invalid' } },
        'account/rateLimits/read': { rateLimits: { primary: {
          usedPercent: 39.2, windowDurationMins: 300, resetsAt: ${reset},
        } } },
      };
      if (rpc.method !== 'initialize' && !initialized) process.exit(11);
      console.log(JSON.stringify({ method: 'account/updated', params: {} }));
      console.log(JSON.stringify({ id: rpc.id, result: data[rpc.method] }));
    });
  `);
  const actual = await collectCodex(email, { executable: cli });
  assert.equal(actual.session_used, 39.2);
  await assert.rejects(collectCodex('different@example.invalid', { executable: cli }), {
    status: 'auth_error', message: 'account_email_unverified',
  });
});

test('Codex collector releases an unresponsive provider', async t => {
  const cli = await executable(t, 'setInterval(() => {}, 1000)');
  await assert.rejects(collectCodex(email, { executable: cli, timeout: 120 }), /codex_unavailable/);
});

test('Claude uses statusLine percentages and verifies a subscription through auth status', async t => {
  const payload = { rate_limits: { five_hour: { used_percentage: 0, resets_at: reset },
    seven_day: { used_percentage: 101 } }, transcript_path: '/private/example' };
  const cli = await executable(t, `
    if (process.argv.slice(2).join(' ') !== 'auth status') process.exit(11);
    console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: '${email}' }));
  `);
  const run = expected => collectClaude(expected, { executable: cli, input: Readable.from([JSON.stringify(payload)]) });
  assert.equal(claudeWindows({ rate_limits: { spend_limit: {} } }), null);
  assert.deepEqual(await run(email), {
    session_used: 0, session_reset: new Date(reset * 1000).toISOString(), weekly_used: null, weekly_reset: null,
  });
  await assert.rejects(run('different@example.invalid'), { status: 'auth_error' });
});

test('collector rejects insecure remote targets, userinfo and URL fragments', () => {
  const args = ['36d524d8-0edc-418d-9877-1c797c585540', email];
  const env = { USAGE_COLLECTOR_TOKEN: 'uc_' + 'a'.repeat(43) };
  for (const url of ['http://example.invalid/api/readings', 'https://user@example.invalid/api/readings', 'http://localhost/api/readings#x']) {
    assert.throws(() => collectorConfig('codex', args, { ...env, USAGE_READINGS_URL: url }), /invalid_readings_url/);
  }
  const config = collectorConfig('codex', args, { ...env, USAGE_READINGS_URL: 'http://localhost/api/readings' });
  assert.equal(config.email, email);
});

test('projection uses real timestamps from the same reset cycle and stops on discontinuities', () => {
  const now = Date.parse('2030-01-01T01:00:00Z');
  const renewal = new Date(now + 3600000).toISOString();
  const rows = [80, 70, 60].map((used, index) => ({
    status: 'ok', at: new Date(now - 300000 * index).toISOString(), session_used: used, session_reset: renewal,
  }));
  assert.deepEqual(project(rows, 'session', now), { estimate: now + 600000, beforeReset: true });
  assert.equal(project(rows.slice(0, 2), 'session', now), null);
  rows[1].session_reset = new Date(now + 7200000).toISOString();
  assert.equal(project(rows, 'session', now), null);
  assert.equal(project(rows, 'weekly', now), null);
});
