import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { CollectorError, providerEnvironment, runCollector, verifyEmail, windows } from './shared.js';

export function codexWindows(result) {
  const fallback = result?.rateLimits;
  const snapshot = result?.rateLimitsByLimitId?.codex ??
    (fallback?.limitId == null || fallback.limitId === 'codex' ? fallback : null);
  const limits = [snapshot?.primary, snapshot?.secondary];
  function find(minutes) {
    const limit = limits.find(entry => entry?.windowDurationMins === minutes);
    return { used: limit?.usedPercent, reset: limit?.resetsAt };
  }
  return windows(find(300), find(10080));
}

export async function collectCodex(email, { executable = process.env.USAGE_CODEX_BIN || 'codex', timeout = 12000 } = {}) {
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    env: providerEnvironment(),
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const output = createInterface({ input: child.stdout });
  const lines = output[Symbol.asyncIterator]();
  let transportFailed = false;
  child.on('error', () => { transportFailed = true; output.close(); });
  child.stdin.on('error', () => { transportFailed = true; output.close(); });
  const timer = setTimeout(() => {
    transportFailed = true;
    output.close();
    child.kill('SIGKILL');
  }, timeout);

  let nextId = 0;
  function send(message) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  async function request(method, params) {
    const id = ++nextId;
    send({ id, method, params });
    for (let next = await lines.next(); !next.done; next = await lines.next()) {
      let message;
      try {
        message = JSON.parse(next.value);
      } catch {
        throw new CollectorError('codex_invalid_response');
      }
      if (message?.id !== id || message.method) continue;
      if (message.error || !message.result) throw new CollectorError('codex_rpc_failed');
      return message.result;
    }
    throw new CollectorError(transportFailed ? 'codex_unavailable' : 'codex_disconnected');
  }

  try {
    await request('initialize', {
      clientInfo: { name: 'ai_usage_control', title: 'AI Usage Control', version: '0.2.0' },
    });
    send({ method: 'initialized' });
    const { account } = await request('account/read', { refreshToken: false });
    if (account?.type !== 'chatgpt') throw new CollectorError('codex_login_required', 'auth_error');
    verifyEmail(account.email, email);
    return codexWindows(await request('account/rateLimits/read'));
  } finally {
    clearTimeout(timer);
    output.close();
    child.stdin.end();
    child.kill('SIGKILL');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCollector('codex', collectCodex);
}
