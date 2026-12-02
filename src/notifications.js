const backoff = [30, 120, 600, 1800];

export function notificationConfig(env = process.env) {
  const [base, key, instance, number] = [
    env.EVOLUTION_URL, env.EVOLUTION_API_KEY, env.EVOLUTION_INSTANCE, env.WHATSAPP_NUMBER,
  ];
  if (![base, key, instance, number].some(Boolean)) return null;
  const url = new URL(base);
  const privateHost = ['host.docker.internal', 'evolution', 'localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!privateHost && url.protocol !== 'https:') ||
      !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !key || !/^[\w.-]{1,80}$/.test(instance ?? '') || !/^[1-9]\d{7,14}$/.test(number ?? '')) {
    throw Error('Invalid Evolution API configuration');
  }
  url.pathname = url.pathname.replace(/\/$/, '') + '/message/sendText/' + encodeURIComponent(instance);
  return { url, key, number };
}

export async function deliver(config, text) {
  let response;
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: config.key },
      body: JSON.stringify({ number: config.number, text }),
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
  } catch {
    return { error: 'network', retry: true };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { error: 'http_' + response.status, retry: response.status === 429 || response.status >= 500 };
  }
  const payload = await response.json().catch(() => null);
  const id = payload?.key?.id ?? payload?.data?.key?.id;
  return typeof id === 'string' && id
    ? { id }
    : { error: 'invalid_response', retry: false };
}

export function createNotifications(db, config) {
  db.exec(`CREATE TABLE IF NOT EXISTS notification_jobs(
    key TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    provider_id TEXT,
    error_code TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS notification_pending ON notification_jobs(state,next_at);`);

  const insert = db.prepare(`INSERT OR IGNORE INTO notification_jobs
    (key,account_id,text,next_at,expires_at,created_at) VALUES (?,?,?,?,?,?)`);
  const queue = db.transaction((account, reading, now) => {
    if (!config || reading.status !== 'ok' || reading.source === 'manual-test') return;
    const windows = [
      ['session', '5 horas', reading.session_used, reading.session_reset, 5 * 3600000],
      ['weekly', 'semanal', reading.weekly_used, reading.weekly_reset, 7 * 86400000],
    ];
    for (const [key, label, used, reset, interval] of windows) {
      if (used === null || used < 80) continue;
      const deadline = reset ? Date.parse(reset) : now + interval;
      if (deadline <= now) continue;
      const level = used >= 100 ? 'Limite esgotado' : 'Consumo alto';
      const identifier = [account.id, key, level, reset ?? Math.floor(now / interval)].join(':');
      const formattedReset = reset
        ? '\nRenovação: ' + new Date(reset).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) + ' (Brasília)'
        : '';
      const text = 'Codexy · ' + level + '\n' + account.provider + ' · ' +
        (account.label || account.email) + '\nJanela ' + label + ': ' +
        used.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '% utilizado' + formattedReset;
      insert.run(identifier, account.id, text, now, deadline, now);
    }
  });

  const expire = db.prepare("UPDATE notification_jobs SET state = 'expired' WHERE state = 'pending' AND expires_at <= ?");
  const next = db.prepare(`SELECT * FROM notification_jobs
    WHERE state = 'pending' AND next_at <= ? AND expires_at > ? ORDER BY next_at LIMIT 1`);
  const update = db.prepare(`UPDATE notification_jobs SET state = ?, attempts = ?, next_at = ?,
    provider_id = ?, error_code = ? WHERE key = ?`);
  const claim = db.transaction(now => {
    expire.run(now);
    const job = next.get(now, now);
    if (!job) return null;
    // This lease also prevents concurrent workers from dispatching the same job.
    update.run('pending', job.attempts, now + 60000, null, job.error_code, job.key);
    return job;
  });
  let working = false;
  async function drain() {
    if (!config || working) return;
    working = true;
    try {
      for (let index = 0; index < 20; index++) {
        const job = claim.immediate(Date.now());
        if (!job) break;
        const result = await deliver(config, job.text);
        const delay = backoff[job.attempts];
        const retryAt = delay ? Date.now() + delay * 1000 : job.expires_at;
        const retry = result.retry && retryAt < job.expires_at;
        update.run(result.id ? 'accepted' : retry ? 'pending' : 'failed',
          job.attempts + 1, retry ? retryAt : 0, result.id ?? null, result.error ?? null, job.key);
      }
    } catch {
      console.error('Notification queue failed');
    } finally {
      working = false;
    }
  }
  if (config) setInterval(() => void drain(), 5000).unref();
  return { queue, drain };
}
