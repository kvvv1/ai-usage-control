const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const number = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const dates = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });
const providers = { claude: 'Claude Code', codex: 'Codex', openrouter: 'OpenRouter' };
const statuses = { ok: 'Recebida', stale: 'Sem percentual', auth_error: 'Conta não verificada', rate_limited: 'Consulta limitada', error: 'Falha na coleta' };
const deliveryStates = { pending: 'Na fila', accepted: 'Aceito pela Evolution', expired: 'Expirado', failed: 'Falhou' };
const staleAfter = 20 * 60000;
let token = '';
let generation = 0;
let historyRequest = 0;
let accounts = [];

function formatDate(value) {
  const time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? dates.format(time) : '–';
}

function duration(ms) {
  const minutes = Math.max(0, Math.ceil(ms / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return [days && days + 'd', hours && hours + 'h', (minutes % 60) + 'min'].filter(Boolean).join(' ');
}

function currentValue(a, key, now) {
  const reset = Date.parse(a[key + '_reset']);
  return a.status === 'ok' && now - Date.parse(a.at) <= staleAfter &&
    !(reset <= now) && Number.isFinite(a[key + '_used']) ? a[key + '_used'] : null;
}

function renderWindow(a, key, title, now) {
  const used = currentValue(a, key, now);
  const reset = Date.parse(a[key + '_reset']);
  const hasReset = a.status === 'ok' && Number.isFinite(reset);
  const style = used >= 100 ? 'err' : used >= 80 ? 'warn' : '';
  return '<div class="group"><div class="label"><span>' + title + '</span><strong>' +
    (used === null ? 'Sem leitura atual' : number.format(100 - used) + '% disponível') + '</strong></div>' +
    (used === null ? '' : '<meter class="' + style + '" min="0" max="100" value="' + (100 - used) +
    '" aria-label="' + title + ' disponível"></meter>') +
    '<div class="reset">' + (hasReset ? 'Renovação prevista em ' + esc(formatDate(reset)) +
    ' · <span data-reset="' + reset + '"></span>' : 'Renovação: horário indisponível') + '</div></div>';
}

function accountStatus(account, now) {
  const values = ['session', 'weekly'].map(key => currentValue(account, key, now));
  if (values.some(value => value === 100)) return ['err', 'Esgotada'];
  if (values.some(value => value !== null && value >= 80)) return ['warn', 'Atenção'];
  if (values.some(value => value !== null)) return ['ok', 'Disponível'];
  return ['unknown', account.status && account.status !== 'ok' ? statuses[account.status] :
    account.at ? 'Sem leitura atual' : 'Aguardando coleta'];
}

function renderAccounts() {
  const now = Date.now();
  $('total').textContent = accounts.length;
  $('available').textContent = accounts.filter(a => accountStatus(a, now)[0] === 'ok').length;
  $('critical').textContent = accounts.filter(a => ['warn', 'err'].includes(accountStatus(a, now)[0])).length;
  $('cost').textContent = currency.format(accounts.reduce((sum, a) => sum + a.monthly_brl, 0));
  $('cards').innerHTML = accounts.map(a => {
    const [kind, status] = accountStatus(a, now);
    const controls = a.provider === 'openrouter' ? '' :
      '<button data-issue="' + esc(a.id) + '">Gerar chave de coleta</button>';
    return '<article class="card"><div class="head"><div><small class="sub">' +
      esc(providers[a.provider]) + (a.plan ? ' · ' + esc(a.plan) : '') + '</small><h3>' +
      esc(a.label || a.email) + '</h3>' + (a.label ? '<div class="email">' + esc(a.email) + '</div>' : '') +
      '</div><span class="pill ' + kind + '">' + esc(status) + '</span></div>' +
      renderWindow(a, 'session', 'Janela de 5 horas', now) + renderWindow(a, 'weekly', 'Limite semanal', now) +
      '<div class="meta"><span>' + esc(a.at ? 'Última coleta: ' + formatDate(a.at) : 'Nenhuma leitura') +
      '</span>' + controls + '</div></article>';
  }).join('') || '<div class="empty">Nenhuma conta cadastrada.</div>';
  updateTimers();

  const selector = $('history-account');
  const before = selector.value;
  selector.innerHTML = accounts.map(a => '<option value="' + esc(a.id) + '">' +
    esc(providers[a.provider] + ' · ' + (a.label || a.email)) + '</option>').join('');
  if (accounts.some(a => a.id === before)) selector.value = before;
  selector.disabled = !selector.value;
}

function updateTimers() {
  for (const countdown of document.querySelectorAll('[data-reset]')) {
    const ms = Number(countdown.dataset.reset) - Date.now();
    countdown.textContent = ms > 0 ? 'em ' + duration(ms) : 'aguardando nova leitura';
  }
}

export function project(rows, key, now = Date.now()) {
  const usedKey = key + '_used';
  const resetKey = key + '_reset';
  const last = rows[0];
  if (currentValue(last ?? {}, key, now) === null || !last?.[resetKey]) return null;
  const reset = Date.parse(last[resetKey]);
  const points = [];
  for (const row of rows) {
    if (row.status !== 'ok' || row[resetKey] !== last[resetKey] || !Number.isFinite(row[usedKey])) break;
    if (points.length && row[usedKey] > points.at(-1)[usedKey]) break;
    points.push(row);
  }
  const first = points.at(-1);
  if (points.length < 3) return null;
  const elapsed = Date.parse(last.at) - Date.parse(first.at);
  const delta = last[usedKey] - first[usedKey];
  if (elapsed < 600000 || delta <= 0 || last[usedKey] >= 100) return null;
  const estimate = Date.parse(last.at) + (100 - last[usedKey]) * elapsed / delta;
  if (estimate <= now) return null;
  return { estimate, beforeReset: estimate < reset };
}

async function api(path, opts = {}) {
  const response = await fetch(path, { ...opts, headers: {
    authorization: 'Bearer ' + token, 'content-type': 'application/json',
  } });
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) {
    const error = new Error(data?.error === 'duplicate_account' ? 'Essa conta já está cadastrada.' : 'HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function renderHistory() {
  const request = ++historyRequest;
  const id = $('history-account').value;
  $('history-message').textContent = id ? 'Carregando…' : 'Cadastre uma conta para ver o histórico.';
  $('projection').replaceChildren();
  $('history-table').replaceChildren();
  if (!id) return;
  try {
    const rows = (await api('/api/history/' + encodeURIComponent(id))).filter(r => r.source !== 'manual-test');
    if (request !== historyRequest) return;
    $('history-message').textContent = rows.length ? 'Leituras mais recentes · percentuais utilizados' : 'Aguardando leitura deste perfil.';
    if (!rows.length) return;
    $('projection').innerHTML = [['session', '5 horas'], ['weekly', 'Semanal']].map(([key, title]) => {
      const result = project(rows, key);
      const details = result ? result.beforeReset ? 'esgotamento estimado em ' + formatDate(result.estimate) :
        'no ritmo observado, o limite atual dura até a renovação' : 'dados insuficientes para estimar';
      return '<p><strong>' + title + '</strong> · ' + esc(details) + '</p>';
    }).join('');
    $('history-table').innerHTML = '<table><thead><tr><th>Data</th><th>5 horas</th><th>Semanal</th><th>Estado</th></tr></thead><tbody>' +
      rows.slice(0, 15).map(row => '<tr><td>' + esc(formatDate(row.at)) + '</td>' +
        ['session_used', 'weekly_used'].map(key => '<td>' + (row.status === 'ok' && row[key] != null ?
          number.format(row[key]) + '%' : '–') + '</td>').join('') +
        '<td>' + esc(statuses[row.status]) + '</td></tr>').join('') + '</tbody></table>';
  } catch {
    if (request === historyRequest) $('history-message').textContent = 'Não foi possível atualizar o histórico.';
  }
}

async function renderNotifications() {
  const version = generation;
  try {
    const data = await api('/api/notifications');
    if (version !== generation) return;
    $('notification-test').disabled = !data.configured;
    $('notification-status').textContent = data.configured ? 'Integração configurada' : 'Integração aguardando configuração';
    $('notification-table').innerHTML = data.jobs.length ?
      '<table><thead><tr><th>Data</th><th>Conta</th><th>Envio</th><th>Tentativas</th></tr></thead><tbody>' +
      data.jobs.map(job => {
        const a = accounts.find(account => account.id === job.account_id);
        return '<tr><td>' + esc(formatDate(job.created_at)) + '</td><td>' + esc(a?.label || a?.email || '–') +
          '</td><td>' + esc(deliveryStates[job.state]) + '</td><td>' + job.attempts + '</td></tr>';
      }).join('') + '</tbody></table>' : '';
  } catch {
    if (version === generation) $('notification-status').textContent = 'Não foi possível consultar a fila.';
  }
}

function hideKey() {
  $('collector-key').value = '';
  $('collector-key').type = 'password';
  $('show-key').textContent = 'Mostrar';
  $('issued-key').hidden = true;
}

function disconnect() {
  token = '';
  accounts = [];
  generation++;
  historyRequest++;
  hideKey();
  $('message').textContent = '';
  $('cards').replaceChildren();
  $('history-account').replaceChildren();
  $('history-table').replaceChildren();
  $('projection').replaceChildren();
  $('notification-table').replaceChildren();
  $('dashboard').hidden = true;
  $('disconnect').hidden = true;
  $('connection').textContent = 'Conecte para visualizar as contas.';
}

async function refresh() {
  if (!token) return;
  const version = generation;
  try {
    const data = await api('/api/accounts');
    if (version !== generation) return;
    accounts = data;
    $('dashboard').hidden = false;
    $('disconnect').hidden = false;
    $('connection').textContent = 'Sincronizado às ' + new Date().toLocaleTimeString('pt-BR');
    renderAccounts();
    void renderHistory();
    void renderNotifications();
  } catch (error) {
    if (version !== generation) return;
    if (error.status === 401) disconnect();
    $('connection').textContent = error.status === 401 ? 'Token inválido.' : 'Falha ao sincronizar com o servidor.';
  }
}

function initialize() {
  $('connect').onclick = () => {
    const next = $('token').value.trim();
    if (!next) return;
    disconnect();
    token = next;
    $('token').value = '';
    void refresh();
  };
  $('token').addEventListener('keydown', event => {
    if (event.key === 'Enter') $('connect').click();
  });
  $('disconnect').onclick = disconnect;
  $('refresh').onclick = refresh;
  $('history-account').onchange = renderHistory;
  $('hide-key').onclick = hideKey;
  $('show-key').onclick = () => {
    const input = $('collector-key');
    input.type = input.type === 'password' ? 'text' : 'password';
    $('show-key').textContent = input.type === 'password' ? 'Mostrar' : 'Ocultar';
  };
  $('copy-key').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('collector-key').value);
      $('message').textContent = 'Chave copiada.';
    } catch {
      $('message').textContent = 'Mostre a chave para copiá-la manualmente.';
    }
  };
  $('cards').onclick = async event => {
    const id = event.target.closest('button')?.dataset.issue;
    if (!id || !window.confirm('Gerar uma chave? Se já existir uma, ela será revogada.')) return;
    const version = generation;
    try {
      const { token: key } = await api('/api/accounts/' + encodeURIComponent(id) + '/collector-token', { method: 'POST' });
      if (version !== generation) return;
      hideKey();
      $('collector-key').value = key;
      $('issued-key').hidden = false;
      $('issued-key').scrollIntoView({ block: 'nearest' });
    } catch (error) {
      if (version === generation) $('message').textContent = error.message;
    }
  };
  $('form').onsubmit = async event => {
    event.preventDefault();
    const version = generation;
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    data.monthly_brl = Number(data.monthly_brl || 0);
    try {
      await api('/api/accounts', { method: 'POST', body: JSON.stringify(data) });
      if (version !== generation) return;
      form.reset();
      $('message').textContent = 'Conta adicionada.';
      void refresh();
    } catch (error) {
      if (version === generation) $('message').textContent = error.message;
    }
  };
  $('notification-test').onclick = async () => {
    const version = generation;
    $('notification-test').disabled = true;
    try {
      await api('/api/notifications/test', { method: 'POST' });
      if (version === generation) $('notification-status').textContent = 'Mensagem de teste aceita pela Evolution.';
    } catch (error) {
      if (version === generation) $('notification-status').textContent = 'Falha no teste · ' + error.message;
    } finally {
      if (version === generation) $('notification-test').disabled = false;
    }
  };
  setInterval(updateTimers, 1000);
  setInterval(refresh, 30000);
}

if (typeof document !== 'undefined') initialize();
