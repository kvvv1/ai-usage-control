export const sources = {
  claude: 'claude-statusline',
  codex: 'codex-app-server',
};

export class CollectorError extends Error {
  constructor(code, status = 'error') {
    super(code);
    this.status = status;
  }
}

export function providerEnvironment(env = process.env) {
  const { USAGE_READINGS_URL, USAGE_COLLECTOR_TOKEN, USAGE_CODEX_BIN, ...providerEnv } = env;
  return providerEnv;
}

function percentage(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : null;
}

function resetTime(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() <= 9999
    ? date.toISOString()
    : null;
}

export function windows(session, weekly) {
  return {
    session_used: percentage(session?.used),
    weekly_used: percentage(weekly?.used),
    session_reset: resetTime(session?.reset),
    weekly_reset: resetTime(weekly?.reset),
  };
}

export function collectorConfig(provider, [id, email, ...extra], env = process.env) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id ?? '') ||
      !email?.includes('@') || extra.length) {
    throw new CollectorError('expected_account_id_and_email');
  }
  let url;
  try {
    url = new URL(env.USAGE_READINGS_URL);
  } catch {
    throw new CollectorError('invalid_readings_url');
  }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/api/readings')) {
    throw new CollectorError('invalid_readings_url');
  }
  const token = env.USAGE_COLLECTOR_TOKEN;
  if (!/^uc_[A-Za-z0-9_-]{43}$/.test(token ?? '')) {
    throw new CollectorError('invalid_collector_token');
  }
  return { provider, id, email: email.toLowerCase(), url, token };
}

export function verifyEmail(actual, expected) {
  if (typeof actual !== 'string' || actual.toLowerCase() !== expected) {
    throw new CollectorError('account_email_unverified', 'auth_error');
  }
}

export async function sendReading(config, status, metrics = {}, errorCode = null) {
  const response = await fetch(config.url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.token },
    body: JSON.stringify({
      account_id: config.id,
      provider: config.provider,
      email: config.email,
      status,
      source: sources[config.provider],
      ...metrics,
      error_code: errorCode,
    }),
  }).catch(() => { throw new CollectorError('dashboard_unreachable'); });
  await response.body?.cancel();
  if (!response.ok) throw new CollectorError('dashboard_http_' + response.status);
}

export async function runCollector(provider, collect) {
  try {
    const config = collectorConfig(provider, process.argv.slice(2));
    let metrics;
    try {
      metrics = await collect(config.email);
    } catch (error) {
      const failure = error instanceof CollectorError ? error : new CollectorError('collector_failed');
      await sendReading(config, failure.status, {}, failure.message);
      throw failure;
    }
    if (metrics) {
      const hasUsage = metrics.session_used !== null || metrics.weekly_used !== null;
      await sendReading(config, hasUsage ? 'ok' : 'stale', metrics);
    }
  } catch (error) {
    console.error('AI Usage Control: ' + (error instanceof CollectorError ? error.message : 'collector_failed'));
    process.exitCode = 1;
  }
}
