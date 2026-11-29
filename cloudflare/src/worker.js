// smartCheck remote service (Cloudflare Worker + D1), for PLANET COMPUTER TECHNOLOGY CENTRE only.
//   POST /api/report   customer PCs with a smartCheck licence key send their drive status here
//   GET  /             password-protected page: every PC, its drives, and open alerts
// Secrets (set by the deploy workflow from GitHub secrets, never in this file):
//   DASH_PASSWORD             password for the page
//   RESEND_KEY                Resend API key: alert emails to MAIL_TO (default planet@planetctc.com.my)
//   MAIL_TO, MAIL_FROM        optional; MAIL_FROM only after a domain is verified in Resend
//   TG_TOKEN, TG_CHAT         optional Telegram bot token and chat id
// The licence public key is the same as smartAcc / smartCheck; only keys with product "smartdisk" are accepted.

const PUB = 'MCowBQYDK2VwAyEAv47aHbwc/+JdfJ3RxL26W0lFlbVQH0odWVzYoe/C7W4=';
const MAX_BODY = 64 * 1024;
const OFFLINE_MS = 3 * 86400e3;
const PUBLIC_URL = 'https://smartdisk-remote.planetctc.workers.dev';   // for links in the daily offline email
// S1: limits. One licence key is used on every customer PC of the shop, so the per-key limits are wide; they only stop
// someone with a copied key from flooding the shop's mailbox and the database.
const LIMIT = {
  devHour: 30,       // uploads per PC per hour (the monitor sends at most 4, plus the shop's "upload now")
  keyHour: 2000,     // uploads per licence key per hour (all its PCs together)
  newDay: 20,        // new PCs per licence key per day
  notifyMs: 86400e3, // the same "missing" / "hot" alert (PC + drive + kind) is emailed at most once a day; all are listed on the page
  mailKeyHour: 20,   // T2: emails per licence key per hour (alerts and "connected" together); then one "too many" email
  mailNewPc: 3,      // T2: emails from a PC in its first hour
  loginFails: 10, loginWindowMs: 15 * 60e3, loginLockMs: 15 * 60e3,
  loginFailsAllHour: 100,   // T3: wrong passwords from all addresses together per hour (IPv6 addresses are cheap)
};
const COOKIE = 'sdr';

const enc = new TextEncoder();
const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64u = s => b64(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const str = (v, n) => String(v ?? '').slice(0, n);

let pubKey = null;
async function verifyLicence(key) {
  try {
    const [a, s] = String(key || '').trim().split('.');
    if (!a || !s) return null;
    pubKey = pubKey || await crypto.subtle.importKey('spki', b64(PUB), { name: 'Ed25519' }, false, ['verify']);
    const data = b64u(a);
    if (!await crypto.subtle.verify({ name: 'Ed25519' }, pubKey, b64u(s), data)) return null;
    const p = JSON.parse(new TextDecoder().decode(data));
    if (p.p !== 'smartdisk') return null;
    if (p.e && new Date().toISOString().slice(0, 10) > p.e) return null;
    return p;
  } catch { return null; }
}

// S1: fixed-window counters in D1 (table rate). Returns the count after this hit.
async function hit(env, key, windowMs) {
  const bucket = Math.floor(Date.now() / windowMs), exp = new Date((bucket + 1) * windowMs).toISOString();
  const r = await env.DB.prepare('INSERT INTO rate (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n')
    .bind(`${key}:${bucket}`, exp).first();
  return r?.n || 1;
}

// ---- reports from customer PCs ----
async function report(req, env, ctx) {
  const len = Number(req.headers.get('content-length') || 0);
  if (len > MAX_BODY) return json({ ok: false, error: 'too large' }, 413);
  let b;
  try { const t = await req.text(); if (t.length > MAX_BODY) return json({ ok: false, error: 'too large' }, 413); b = JSON.parse(t); }
  catch { return json({ ok: false, error: 'bad json' }, 400); }
  const lic = await verifyLicence(b.key);
  if (!lic) return json({ ok: false, error: 'licence' }, 403);
  // S1: a key made for one computer (--machine) only works from that computer.
  if (lic.m && String(b.machine || '').toUpperCase() !== String(lic.m).toUpperCase()) return json({ ok: false, error: 'machine' }, 403);
  const id = str(b.device?.id, 64), secret = str(b.device?.secret, 128);
  if (!/^[0-9a-f-]{36}$/.test(id) || secret.length < 20) return json({ ok: false, error: 'device' }, 400);
  const keyId = `${str(lic.n, 80)}|${String(b.key).trim().split('.')[1].slice(0, 16)}`;
  if (await hit(env, 'key:' + keyId, 3600e3) > LIMIT.keyHour || await hit(env, 'dev:' + id, 3600e3) > LIMIT.devHour)
    return json({ ok: false, error: 'rate' }, 429);
  const sh = await sha256(secret);
  const old = await env.DB.prepare('SELECT secret, customer, disks, worst, first_seen FROM devices WHERE id=?').bind(id).first();
  if (old && old.secret !== sh) return json({ ok: false, error: 'device' }, 403);
  if (!old && await hit(env, 'new:' + keyId, 86400e3) > LIMIT.newDay) return json({ ok: false, error: 'rate' }, 429);

  const disks = (Array.isArray(b.disks) ? b.disks : []).slice(0, 24).map(d => ({
    model: str(d.model, 80), serial: str(d.serial, 60), bus: str(d.bus, 12), sizeBytes: Number(d.sizeBytes) || 0,
    letters: (Array.isArray(d.letters) ? d.letters : []).slice(0, 26).map(x => str(x, 4)),
    health: d.health == null ? null : Number(d.health), status: d.standby && d.health == null ? 'standby' : str(d.status, 10), standby: !!d.standby, temp: d.temp == null ? null : Number(d.temp),
    hours: d.hours == null ? null : Number(d.hours), grade: str(d.grade, 2), damage: d.damage && typeof d.damage === 'object' ? d.damage : {},
  }));
  const rank = { bad: 3, warn: 2, unknown: 1, good: 0, standby: 0 };
  const worst = disks.reduce((w, d) => (rank[d.status] ?? 1) > (rank[w] ?? 0) ? d.status : w, 'good');
  const now = new Date().toISOString(), customer = str(b.customer, 120);
  // R3: a report with no drives but with alerts means the PC could not read its drives this time: keep the drive
  // list from the last report on the page, so the shop can see which drives they were.
  const keepDisks = !disks.length && Array.isArray(b.alerts) && b.alerts.length && old && old.disks;
  await env.DB.prepare(`INSERT INTO devices (id, secret, customer, pc, os, version, first_seen, last_seen, disks, worst, licence)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8, ?9, ?10)
      ON CONFLICT(id) DO UPDATE SET customer=?3, pc=?4, os=?5, version=?6, last_seen=?7, disks=?8, worst=?9, licence=?10, hidden=0`)
    .bind(id, sh, customer, str(b.pc?.name, 80), str(b.pc?.os, 120), str(b.version, 20), now, keepDisks ? old.disks : JSON.stringify(disks), keepDisks ? 'bad' : worst, str(lic.n, 80)).run();

  // M2: the PC keeps sending an alert until it gets ok back, so the same alert can arrive again (after a timeout
  // where the answer was lost). Alerts carry an id: one already stored is not stored or notified again.
  // R8: the id and the event are written together (one batch = one transaction): if it fails, the PC gets no ok, sends
  // again, and the id is not there yet. Ids older than 90 days are cleared (a PC stops resending within days).
  const alerts = [];
  for (const a of (Array.isArray(b.alerts) ? b.alerts : []).slice(0, 50)) {
    const aid = str(a.id, 64);
    if (aid && await env.DB.prepare('SELECT 1 FROM alert_ids WHERE device_id=? AND alert_id=?').bind(id, aid).first()) continue;
    const text = (Array.isArray(a.text) ? a.text : [a.text]).slice(0, 8).map(x => str(x, 300));
    const ev = env.DB.prepare('INSERT INTO events (device_id, at, model, serial, letters, text) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, now, str(a.model, 80), str(a.serial, 60), JSON.stringify((a.letters || []).slice(0, 26)), JSON.stringify(text));
    if (aid) await env.DB.batch([env.DB.prepare('INSERT INTO alert_ids (device_id, alert_id, at) VALUES (?, ?, ?)').bind(id, aid, now), ev]);
    else await ev.run();
    alerts.push(a);
  }
  if (alerts.length) await env.DB.prepare('DELETE FROM alert_ids WHERE at < ?').bind(new Date(Date.now() - 90 * 864e5).toISOString()).run();
  // S2: it is back online.
  await env.DB.prepare('DELETE FROM offline_notices WHERE device_id=?').bind(id).run();
  // S1 / T1: the PC only sends a "health" alert when a drive got worse, so every one is news and is emailed (a drive that
  // goes from 1 to 500 bad sectors the same afternoon must not be left to the page). "missing" / "hot" (the same state
  // seen again) are emailed at most once a day per drive. All of them are listed on the page. T2 limits the total.
  const mail = [];
  for (const a of alerts) {
    if (str(a.kind, 20) === 'health') { mail.push(a); continue; }
    const since = new Date(Date.now() - LIMIT.notifyMs).toISOString();
    const r = await env.DB.prepare(`INSERT INTO notified (device_id, serial, kind, at) VALUES (?, ?, ?, ?)
        ON CONFLICT(device_id, serial, kind) DO UPDATE SET at = excluded.at WHERE notified.at < ?`)
      .bind(id, str(a.serial, 60), str(a.kind, 20), now, since).run();
    if (r.meta?.changes) mail.push(a);
  }
  // S1: the email / Telegram calls run after the answer, so the PC does not wait for them.
  const origin = new URL(req.url).origin;
  if (mail.length || !old) {
    const budget = await mailBudget(env, keyId, id, !old || Date.now() - Date.parse(old.first_seen || 0) < 3600e3);
    const who = { customer: customer || old?.customer, pc: str(b.pc?.name, 80) };
    if (budget === 'send') ctx.waitUntil(notify(env, origin, mail.length ? { ...who, alerts: mail } : { ...who, alerts: [], first: true }));
    else if (budget === 'last') ctx.waitUntil(notify(env, origin, { ...who, alerts: [], tooMany: true }));
  }
  return json({ ok: true });
}

// T2: a copied licence key could register 20 fake PCs a day and send 30 uploads an hour from each, every one with a new
// alert: 600 emails an hour, and Resend's free 100 a day would be gone before a real failing drive. So: at most 20
// emails an hour per key and 3 from a PC in its first hour. The first email over the limit becomes one "too many
// alerts, see the page" email; then nothing until the next hour. Everything is still stored and listed on the page.
async function mailBudget(env, keyId, deviceId, newPc) {
  if (newPc && await hit(env, 'mailpc:' + deviceId, 3600e3) > LIMIT.mailNewPc) return 'none';
  const n = await hit(env, 'mail:' + keyId, 3600e3);
  return n <= LIMIT.mailKeyHour ? 'send' : n === LIMIT.mailKeyHour + 1 ? 'last' : 'none';
}

// Alerts go by email (Resend, free tier: sign up with the shop mailbox, no domain setup needed) and/or Telegram.
async function notify(env, origin, { customer, pc, alerts, first, offline, tooMany }) {
  const subject = tooMany ? '⚠️ smartCheck：这一小时提醒太多，请看后台'
    : offline ? `⚠️ smartCheck：${offline.length} 台客户电脑没有上线`
    : first ? `smartCheck：${customer || pc} 已连上后台` : `⚠️ smartCheck 硬盘提醒：${customer || '-'}（${pc}）`;
  const lines = tooMany
    ? [`这一小时同一个授权码发来的提醒太多了（最后一封来自 ${customer || '-'}（${pc}）），这一小时不再发邮件，下一小时恢复。`,
      '所有提醒照样存在后台网页上，请打开后台查看。如果不是客户电脑真的出问题，可能是授权码被别人拿去用了。']
    : offline
    ? ['下面这些电脑很久没有上传了（可能硬盘坏到开不了机，也可能只是关机、没网或卸载了）。建议联系客户：', '',
      ...offline.map(d => `• ${d.customer || '-'}（${d.pc || '-'}）：最后上线 ${String(d.last_seen || '').slice(0, 16).replace('T', ' ')} UTC${d.worst === 'bad' ? '，上次状态：危险' : d.worst === 'warn' ? '，上次状态：注意' : ''}`)]
    : first
    ? [`${customer || '-'}（${pc}）的电脑已经连上 smartCheck 后台。`]
    : [`客户：${customer || '-'}`, `电脑：${pc}`, '',
      ...alerts.map(a => `• ${a.severity === 'bad' ? '【危险】' : ''}${a.model}${(a.letters || []).length ? ' (' + a.letters.join(' ') + ')' : ''}：${(a.text || []).join('；')}`)];
  lines.push('', `后台：${origin}`);
  const text = lines.join('\n'), jobs = [];
  if (env.RESEND_KEY) jobs.push(fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM || 'smartCheck <onboarding@resend.dev>', to: [env.MAIL_TO || 'planet@planetctc.com.my'], subject, text }),
  }));
  if (env.TG_TOKEN && env.TG_CHAT) jobs.push(fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TG_CHAT, text: subject + '\n' + text, disable_web_page_preview: true }),
  }));
  await Promise.allSettled(jobs);
}

// ---- password-protected page ----
async function sign(env, exp) { return sha256(`${exp}.${env.DASH_PASSWORD}`); }
async function loggedIn(req, env) {
  if (!env.DASH_PASSWORD) return false;
  const c = (req.headers.get('cookie') || '').split(';').map(x => x.trim()).find(x => x.startsWith(COOKIE + '='));
  if (!c) return false;
  const [exp, sig] = c.slice(COOKIE.length + 1).split('.');
  return Number(exp) > Date.now() && sig === await sign(env, exp);
}

const page = (title, body) => new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><style>
:root{--bg:#f3f6fb;--panel:#fff;--text:#14213d;--muted:#6b7487;--border:#dde3ee;--good:#17a368;--warn:#c98a07;--bad:#d63a40;--accent:#0b72c6}
@media (prefers-color-scheme:dark){:root{--bg:#0f1622;--panel:#172131;--text:#e6ecf5;--muted:#93a0b5;--border:#273348;--good:#3ccf8e;--warn:#f2b53c;--bad:#f2555a;--accent:#4ea3ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:980px;margin:0 auto;padding:16px}h1{font-size:20px;margin:4px 0 14px}h2{font-size:15px;margin:18px 0 8px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:12px 14px;margin-bottom:10px}
.row{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;justify-content:space-between}.muted{color:var(--muted)}.small{font-size:12px}
.good{color:var(--good)}.warn{color:var(--warn)}.bad{color:var(--bad)}.unknown,.standby{color:var(--muted)}
table{width:100%;border-collapse:collapse;margin-top:6px}td,th{text-align:left;padding:4px 6px;border-top:1px solid var(--border);font-size:13px}th{color:var(--muted);font-weight:500}
.tbl{overflow-x:auto}button,input{font:inherit}button{border:1px solid var(--border);background:var(--panel);color:var(--text);border-radius:8px;padding:4px 10px;cursor:pointer}
input{padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--panel);color:var(--text);width:100%}
.ev{border-left:4px solid var(--bad)}.tag{display:inline-block;padding:0 6px;border-radius:6px;border:1px solid currentColor;font-size:12px}
.top{display:flex;justify-content:space-between;align-items:center}form.inline{display:inline}
</style></head><body><main>${body}</main></body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });

const loginPage = msg => page('smartCheck 后台', `<h1>smartCheck 后台</h1><form method="post" action="/login" class="card">
<p class="muted">PLANET COMPUTER TECHNOLOGY CENTRE</p><input type="password" name="pw" placeholder="密码" autofocus required>
<p><button>登录</button> <span class="bad">${esc(msg || '')}</span></p></form>`);

const ago = t => { const m = (Date.now() - Date.parse(t)) / 60000; return m < 60 ? `${Math.max(1, Math.round(m))} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前`; };
const ST = { good: '良好', warn: '注意', bad: '危险', unknown: '未知', standby: '休眠中' };
const gb = n => n ? (n >= 1e12 ? (n / 1e12).toFixed(2) + ' TB' : Math.round(n / 1e9) + ' GB') : '';
const dmg = d => Object.entries(d.damage || {}).filter(([, v]) => v).map(([k, v]) => ({ realloc: '重映射', pending: '待映射', uncorrectable: '无法修正', media: '介质错误', critical: '严重警告' }[k] || k) + ' ' + v).join('，');

async function dashboard(env) {
  const ev = (await env.DB.prepare(`SELECT e.*, d.customer, d.pc FROM events e LEFT JOIN devices d ON d.id=e.device_id WHERE e.ack=0 ORDER BY e.at DESC LIMIT 100`).all()).results;
  const devs = (await env.DB.prepare('SELECT * FROM devices WHERE hidden=0 ORDER BY last_seen DESC LIMIT 500').all()).results;
  const evHtml = ev.length ? ev.map(e => `<div class="card ev"><div class="row"><b>${esc(e.customer || '-')} · ${esc(e.pc)}</b><span class="muted small">${esc(ago(e.at))}</span></div>
<div>${esc(e.model)} ${esc(JSON.parse(e.letters || '[]').join(' '))}</div><div class="bad">${JSON.parse(e.text || '[]').map(esc).join('<br>')}</div>
<form method="post" action="/ack/${e.id}" class="inline"><button>已处理</button></form></div>`).join('') : '<p class="muted">没有未处理的提醒。</p>';
  const devHtml = devs.map(d => {
    const disks = JSON.parse(d.disks || '[]'), off = Date.now() - Date.parse(d.last_seen) > OFFLINE_MS;
    return `<div class="card"><div class="row"><b>${esc(d.customer || '(未填客户)')} · ${esc(d.pc)}</b>
<span class="small ${off ? 'warn' : 'muted'}">${off ? '离线 · ' : ''}最后上传 ${esc(ago(d.last_seen))} · v${esc(d.version)}</span></div>
<div class="tbl"><table><tr><th>硬盘</th><th>健康</th><th>温度</th><th>通电</th><th>坏道 / 错误</th></tr>${disks.map(x => `<tr>
<td>${esc(x.model)} <span class="muted small">${esc(gb(x.sizeBytes))} ${esc((x.letters || []).join(' '))}</span></td>
<td class="${esc(x.status)}">${x.health == null ? '--' : esc(x.health) + '%'} <span class="tag">${esc(ST[x.status] || x.status)}</span></td>
<td>${x.temp == null ? '' : esc(x.temp) + '°C'}</td><td>${x.hours == null ? '' : esc(x.hours) + ' h'}</td><td class="${dmg(x) ? 'bad' : 'muted'}">${esc(dmg(x) || '0')}</td></tr>`).join('')}</table></div>
<div class="small muted">${esc(d.os)} · 第一次上传 ${esc(String(d.first_seen).slice(0, 10))} <form method="post" action="/hide/${esc(d.id)}" class="inline"><button class="small">从列表移除</button></form></div></div>`;
  }).join('');
  const bad = devs.filter(d => d.worst === 'bad').length, warn = devs.filter(d => d.worst === 'warn').length;
  return page('smartCheck 后台', `<div class="top"><h1>smartCheck 后台</h1><form method="post" action="/logout"><button>退出</button></form></div>
<h2>未处理的提醒（${ev.length}）</h2>${evHtml}
<h2>客户电脑（${devs.length}）<span class="small muted"> · <span class="bad">危险 ${bad}</span> · <span class="warn">注意 ${warn}</span></span></h2>${devHtml || '<p class="muted">还没有电脑上传。</p>'}`);
}

const redirect = (to, cookie) => new Response(null, { status: 303, headers: { Location: to, ...(cookie ? { 'Set-Cookie': cookie } : {}) } });

// S2: once a day (wrangler.toml cron, 01:00 UTC = 9 AM Malaysia): PCs that stopped reporting. A PC whose drives were
// fine is listed after 3 days without a report; one that was "warn" / "bad" after 1 day. Each PC once, until it
// reports again. Old rate-limit / login rows are cleared too.
async function offlineCheck(env) {
  const now = Date.now(), iso = ms => new Date(ms).toISOString();
  const rows = (await env.DB.prepare(`SELECT id, customer, pc, last_seen, worst FROM devices
      WHERE hidden=0 AND id NOT IN (SELECT device_id FROM offline_notices)
        AND (last_seen < ?1 OR (worst IN ('warn','bad') AND last_seen < ?2)) ORDER BY last_seen`)
    .bind(iso(now - OFFLINE_MS), iso(now - 86400e3)).all()).results || [];
  if (rows.length) {
    await notify(env, PUBLIC_URL, { offline: rows });
    await env.DB.batch(rows.map(d => env.DB.prepare('INSERT OR IGNORE INTO offline_notices (device_id, at) VALUES (?, ?)').bind(d.id, iso(now))));
  }
  await env.DB.prepare('DELETE FROM rate WHERE exp < ?').bind(iso(now)).run();
  await env.DB.prepare('DELETE FROM login_fail WHERE first < ? AND locked < ?').bind(now - 86400e3, now).run();
  return rows.length;
}

export default {
  async scheduled(_event, env, ctx) { ctx.waitUntil(offlineCheck(env)); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    if (p === '/api/report' && req.method === 'POST') return report(req, env, ctx);
    if (p === '/api/health') return json({ ok: true });
    if (p === '/login' && req.method === 'POST') {
      const pw = String((await req.formData()).get('pw') || '');
      if (!env.DASH_PASSWORD) return loginPage('后台还没有设密码（DASH_PASSWORD）');
      // S1: 10 tries from one address within 15 minutes lock that address out for 15 minutes.
      // T3: the try is counted in one atomic statement BEFORE the password is compared, so 40 tries sent at the same
      // time count as 40 (reading the count first and writing n+1 afterwards let them all see the same old count).
      const ip = req.headers.get('cf-connecting-ip') || 'unknown', nowMs = Date.now(), LOCKED = '密码错太多次，请 15 分钟后再试';
      const f = await env.DB.prepare(`INSERT INTO login_fail (ip, n, first, locked) VALUES (?1, 1, ?2, 0)
          ON CONFLICT(ip) DO UPDATE SET n = CASE WHEN first < ?3 THEN 1 ELSE n + 1 END, first = CASE WHEN first < ?3 THEN ?2 ELSE first END
          RETURNING n, locked`).bind(ip, nowMs, nowMs - LIMIT.loginWindowMs).first();
      if (f.locked > nowMs || f.n > LIMIT.loginFails) return loginPage(LOCKED);
      // T3: and at most 100 wrong passwords an hour from all addresses together.
      const allKey = `loginfail:${Math.floor(nowMs / 3600e3)}`;
      if (((await env.DB.prepare('SELECT n FROM rate WHERE k=?').bind(allKey).first())?.n || 0) >= LIMIT.loginFailsAllHour)
        return loginPage('后台暂时锁住了（错误密码太多），请一小时后再试');
      if (await sha256(pw) !== await sha256(env.DASH_PASSWORD)) {
        await hit(env, 'loginfail', 3600e3);
        if (f.n >= LIMIT.loginFails) await env.DB.prepare('UPDATE login_fail SET locked=? WHERE ip=?').bind(nowMs + LIMIT.loginLockMs, ip).run();
        await new Promise(r => setTimeout(r, 1000));
        return loginPage(f.n >= LIMIT.loginFails ? LOCKED : '密码不对');
      }
      await env.DB.prepare('DELETE FROM login_fail WHERE ip=?').bind(ip).run();
      const exp = Date.now() + 30 * 86400e3;
      return redirect('/', `${COOKIE}=${exp}.${await sign(env, exp)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${30 * 86400}`);
    }
    if (!await loggedIn(req, env)) return p === '/' ? loginPage() : redirect('/');
    if (p === '/logout' && req.method === 'POST') return redirect('/', `${COOKIE}=; Path=/; Max-Age=0; Secure`);
    if (p.startsWith('/ack/') && req.method === 'POST') { await env.DB.prepare('UPDATE events SET ack=1 WHERE id=?').bind(Number(p.slice(5)) || 0).run(); return redirect('/'); }
    if (p.startsWith('/hide/') && req.method === 'POST') { await env.DB.prepare('UPDATE devices SET hidden=1 WHERE id=?').bind(p.slice(6)).run(); return redirect('/'); }
    if (p === '/') return dashboard(env);
    return new Response('Not found', { status: 404 });
  },
};
