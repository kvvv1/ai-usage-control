import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { CollectorError, providerEnvironment, runCollector, verifyEmail, windows } from './shared.js';

const exec = promisify(execFile);

export function claudeWindows(payload) {
  const limits = payload?.rate_limits;
  if (!limits?.five_hour && !limits?.seven_day) return null;
  function convert(window) {
    return { used: window?.used_percentage, reset: window?.resets_at };
  }
  return windows(convert(limits.five_hour), convert(limits.seven_day));
}

export async function collectClaude(email, { executable = 'claude', input = process.stdin } = {}) {
  const chunks = [];
  let length = 0;
  for await (const chunk of input) {
    const buffer = Buffer.from(chunk);
    length += buffer.length;
    if (length > 1024 * 1024) throw new CollectorError('claude_statusline_too_large');
    chunks.push(buffer);
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new CollectorError('claude_invalid_statusline');
  }
  const metrics = claudeWindows(payload);
  if (!metrics) return null;

  let auth;
  try {
    const { stdout } = await exec(executable, ['auth', 'status'], {
      env: providerEnvironment(),
      timeout: 15000,
      killSignal: 'SIGKILL',
      maxBuffer: 65536,
    });
    auth = JSON.parse(stdout);
  } catch (error) {
    if (error.code === 1) throw new CollectorError('claude_login_required', 'auth_error');
    throw new CollectorError('claude_auth_status_failed');
  }
  if (!auth?.loggedIn || auth.authMethod !== 'claude.ai') {
    throw new CollectorError('claude_login_required', 'auth_error');
  }
  verifyEmail(auth.email, email);
  return metrics;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCollector('claude', collectClaude);
}
