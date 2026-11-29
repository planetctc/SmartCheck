// Batch 4 of the 0.19.5 audit (S1 / S2): the Cloudflare back office, run against schema.sql in a local SQLite
// database that stands in for D1. Needs Node 22+ (node:sqlite); skipped on older Node.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');   // dynamic import() needs file:// URLs on Windows

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch {}
const skip = !sqlite && 'node:sqlite not available';

// Minimal D1: prepare().bind().first() / all() / run(), and batch() in one transaction.
function fakeD1() {
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'schema.sql'), 'utf8'));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return {
    db,
    prepare: (sql) => stmt(sql),
    batch: async (list) => { db.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } },
  };
}

async function load() { return (await import(pathToFileURL(path.join(__dirname, '..', 'cloudflare', 'src', 'worker.js')).href)).default; }
const ctx = () => { const jobs = []; return { jobs, waitUntil: (p) => jobs.push(p) }; };
const login = (pw, ip = '1.2.3.4') => new Request('https://x.workers.dev/login', { method: 'POST', body: new URLSearchParams({ pw }), headers: { 'cf-connecting-ip': ip } });

test('S1: ten wrong passwords lock that address out, even with the right password', { skip }, async () => {
  const w = await load(), DB = fakeD1(), env = { DB, DASH_PASSWORD: 'right-one' };
  const realTimeout = global.setTimeout;
  global.setTimeout = (fn) => realTimeout(fn, 0);   // skip the 1 s delay per wrong password
  try {
    for (let i = 0; i < 10; i++) await w.fetch(login('wrong'), env, ctx());
    const locked = await (await w.fetch(login('right-one'), env, ctx())).text();
    assert.match(locked, /15 分钟/);
    const other = await w.fetch(login('right-one', '5.6.7.8'), env, ctx());   // another address is not locked
    assert.equal(other.status, 303);
  } finally { global.setTimeout = realTimeout; }
});

test('S1: a right password clears the failed attempts', { skip }, async () => {
  const w = await load(), DB = fakeD1(), env = { DB, DASH_PASSWORD: 'pw' };
  const realTimeout = global.setTimeout;
  global.setTimeout = (fn) => realTimeout(fn, 0);
  try {
    for (let i = 0; i < 5; i++) await w.fetch(login('x'), env, ctx());
    assert.equal((await w.fetch(login('pw'), env, ctx())).status, 303);
    assert.equal(DB.db.prepare('SELECT COUNT(*) c FROM login_fail').get().c, 0);
  } finally { global.setTimeout = realTimeout; }
});

test('S2: PCs that stopped reporting are emailed once a day, and not again until they come back', { skip }, async () => {
  const w = await load(), DB = fakeD1();
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { sent.push({ url, body: JSON.parse(opts.body) }); return new Response('{}'); };
  try {
    const ago = (d) => new Date(Date.now() - d * 86400e3).toISOString();
    const add = (id, cust, last, worst) => DB.db.prepare("INSERT INTO devices (id, secret, customer, pc, last_seen, worst) VALUES (?, 's', ?, 'PC', ?, ?)").run(id, cust, last, worst);
    add('a', '陈先生', ago(4), 'good');    // fine drives, 4 days: listed
    add('b', 'Ali', ago(2), 'good');       // fine drives, 2 days: not yet
    add('c', 'Mei', ago(1.5), 'bad');      // bad drive, 1.5 days: listed
    add('d', 'Tan', ago(0.2), 'bad');      // reported today: not listed
    const env = { DB, RESEND_KEY: 'k' };
    const c1 = ctx(); await w.scheduled({}, env, c1); await Promise.all(c1.jobs);
    assert.equal(sent.length, 1);
    assert.match(sent[0].body.subject, /2 台/);
    assert.match(sent[0].body.text, /陈先生/);
    assert.match(sent[0].body.text, /Mei.*危险/);
    assert.doesNotMatch(sent[0].body.text, /Ali|Tan/);
    const c2 = ctx(); await w.scheduled({}, env, c2); await Promise.all(c2.jobs);
    assert.equal(sent.length, 1);   // already reported
  } finally { global.fetch = realFetch; }
});

test('S1: the rate counter counts per window', { skip }, async () => {
  const DB = fakeD1();
  // Same statement the worker uses.
  const q = "INSERT INTO rate (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n";
  let n;
  for (let i = 0; i < 31; i++) n = DB.db.prepare(q).get('dev:x:1', 'e').n;
  assert.equal(n, 31);
  assert.equal(DB.db.prepare(q).get('dev:x:2', 'e').n, 1);
});

test('S1 / S2: schema.sql can run again on an existing database (it runs on every deploy)', { skip }, () => {
  const DB = fakeD1();
  DB.db.exec(fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'schema.sql'), 'utf8'));
});

// Reports need a licence key. The real signing key never leaves the shop, so these tests load a copy of the worker
// whose public key is swapped for a throw-away test key.
const crypto = require('crypto');
const os = require('os');
async function loadWithTestKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const src = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'src', 'worker.js'), 'utf8').replace(/const PUB = '[^']+'/, `const PUB = '${pub}'`);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-w-')), 'worker.mjs');
  fs.writeFileSync(file, src);
  const w = (await import(pathToFileURL(file).href)).default;
  const key = (p) => { const pl = Buffer.from(JSON.stringify({ p: 'smartdisk', n: 'PLANET', ...p })); return pl.toString('base64url') + '.' + crypto.sign(null, pl, privateKey).toString('base64url'); };
  return { w, key };
}
const dev = (i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, secret: 'secret-secret-secret-' + i });
const reportReq = (body) => new Request('https://x.workers.dev/api/report', { method: 'POST', body: JSON.stringify(body) });
const alertOf = (id, kind = 'health') => ({ id, model: 'WD', serial: 'S1', kind, letters: [], text: ['坏道 0 → 8'] });

test('S1: a key made for one computer is refused from another', { skip }, async () => {
  const { w, key } = await loadWithTestKey(), DB = fakeD1(), env = { DB };
  const k = key({ m: 'AAAA-BBBB-CCCC-DDDD' });
  assert.equal((await w.fetch(reportReq({ key: k, machine: 'XXXX-0000-0000-0000', device: dev(1), disks: [] }), env, ctx())).status, 403);
  assert.equal((await w.fetch(reportReq({ key: k, device: dev(1), disks: [] }), env, ctx())).status, 403);
  assert.equal((await w.fetch(reportReq({ key: k, machine: 'aaaa-bbbb-cccc-dddd', device: dev(1), disks: [] }), env, ctx())).status, 200);
  // A shop key without a computer works on any PC.
  assert.equal((await w.fetch(reportReq({ key: key({}), device: dev(2), disks: [] }), env, ctx())).status, 200);
});

test('S1: more than 30 uploads an hour from one PC are refused, nothing is stored', { skip }, async () => {
  const { w, key } = await loadWithTestKey(), DB = fakeD1(), env = { DB }, k = key({});
  for (let i = 0; i < 30; i++) assert.equal((await w.fetch(reportReq({ key: k, device: dev(1), disks: [] }), env, ctx())).status, 200);
  const r = await w.fetch(reportReq({ key: k, device: dev(1), disks: [], alerts: [alertOf('z')] }), env, ctx());
  assert.equal(r.status, 429);
  assert.equal(DB.db.prepare('SELECT COUNT(*) c FROM events').get().c, 0);
});

test('S1: at most 20 new PCs a day per key', { skip }, async () => {
  const { w, key } = await loadWithTestKey(), DB = fakeD1(), env = { DB }, k = key({});
  for (let i = 0; i < 20; i++) assert.equal((await w.fetch(reportReq({ key: k, device: dev(i), disks: [] }), env, ctx())).status, 200);
  assert.equal((await w.fetch(reportReq({ key: k, device: dev(99), disks: [] }), env, ctx())).status, 429);
  assert.equal((await w.fetch(reportReq({ key: k, device: dev(3), disks: [] }), env, ctx())).status, 200);   // known PCs still report
});

test('S1 / T1: every "health" alert is emailed (each one means the drive got worse); "missing" at most once a day', { skip }, async () => {
  const { w, key } = await loadWithTestKey(), DB = fakeD1(), env = { DB, RESEND_KEY: 'k' }, k = key({});
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { sent.push(JSON.parse(opts.body)); return new Response('{}'); };
  try {
    const send = async (alerts) => { const c = ctx(); await w.fetch(reportReq({ key: k, device: dev(1), disks: [], alerts }), env, c); await Promise.all(c.jobs); return c; };
    await send([]);   // "connected" email
    DB.db.prepare("UPDATE devices SET first_seen = ?").run(new Date(Date.now() - 2 * 3600e3).toISOString());   // past its first hour (T2)
    const c1 = await send([alertOf('a1')]);
    assert.equal(c1.jobs.length, 1, 'the email is sent after the answer');
    await send([{ ...alertOf('a2'), severity: 'bad', text: ['硬盘状态变差：危险', '重映射扇区：1 → 500'] }]);
    await send([alertOf('m1', 'missing')]);
    await send([alertOf('m2', 'missing')]);   // the same drive still missing: listed, not emailed again today
    assert.equal(sent.length, 4);   // connected, both health alerts, the first "missing"
    assert.match(sent[2].text, /【危险】/);
    assert.equal(DB.db.prepare('SELECT COUNT(*) c FROM events').get().c, 4);
  } finally { global.fetch = realFetch; }
});

test('T2: a copied key cannot flood the mailbox: 20 emails an hour per key, then one "too many", 3 from a new PC', { skip }, async () => {
  const { w, key } = await loadWithTestKey(), DB = fakeD1(), env = { DB, RESEND_KEY: 'k' }, k = key({});
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { sent.push(JSON.parse(opts.body)); return new Response('{}'); };
  try {
    const send = async (d, i) => { const c = ctx(); await w.fetch(reportReq({ key: k, device: dev(d), disks: [], alerts: [alertOf(`x${d}-${i}`)] }), env, c); await Promise.all(c.jobs); };
    for (let i = 0; i < 10; i++) await send(1, i);
    assert.equal(sent.length, 3, 'a PC in its first hour: 3 emails');
    for (let d = 2; d < 20; d++) for (let i = 0; i < 5; i++) await send(d, i);
    assert.equal(sent.length, 21);
    assert.match(sent[20].subject, /提醒太多/);
    assert.equal(sent.filter(m => /提醒太多/.test(m.subject)).length, 1);
    assert.equal(DB.db.prepare('SELECT COUNT(*) c FROM events').get().c, 10 + 18 * 5, 'every alert is still listed');
  } finally { global.fetch = realFetch; }
});

test('T3: 40 wrong passwords at the same time count as 40 and lock the address; 100 an hour lock the page', { skip }, async () => {
  const w = await load(), DB = fakeD1(), env = { DB, DASH_PASSWORD: 'right' };
  const realTimeout = global.setTimeout;
  global.setTimeout = (fn) => realTimeout(fn, 0);
  try {
    await Promise.all(Array.from({ length: 40 }, () => w.fetch(login('wrong', '9.9.9.9'), env, ctx())));
    const row = DB.db.prepare('SELECT n, locked FROM login_fail WHERE ip=?').get('9.9.9.9');
    assert.equal(row.n, 40);
    assert.ok(row.locked > Date.now());
    assert.match(await (await w.fetch(login('right', '9.9.9.9'), env, ctx())).text(), /15 分钟/);
    // Many addresses (IPv6): 100 wrong passwords an hour in total, then nobody gets in for the rest of the hour.
    for (let i = 0; i < 100; i++) await w.fetch(login('wrong', `10.0.${i >> 8}.${i & 255}`), env, ctx());
    assert.match(await (await w.fetch(login('right', '5.5.5.5'), env, ctx())).text(), /一小时/);
  } finally { global.setTimeout = realTimeout; }
});
