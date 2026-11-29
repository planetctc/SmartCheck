// Batch 3 of the 0.19.5 audit (M1-M7): the background monitor on customer PCs.
// The M1 / M2 inputs are the ones from the audit's repro script (real drive data).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { evaluate } = require('../app/core/health');
const monitor = require('../app/core/monitor');
const remote = require('../app/core/remote');
const { readJson, writeJson, writeJsonSafe } = require('../app/core/jsonfile');

const clone = (x) => JSON.parse(JSON.stringify(x));
const MIN = 60 * 1000, DAY = 24 * 3600 * 1000;
const T0 = Date.parse('2026-11-29T08:00:00Z');

// Repro M1: a healthy WD hard drive.
function wd(extra = {}) {
  const d = { index: 0, model: 'WDC WD10EZEX', serial: 'W1', bus: 'sata', rpm: 7200, sizeBytes: 1e12, letters: ['D:'], smartOk: true,
    ata: { attributes: [{ id: 5, flags: 0x33, current: 100, worst: 100, threshold: 140, raw: 0 }, { id: 9, flags: 0x32, current: 50, worst: 50, threshold: 0, raw: 30000 }] }, ...extra };
  d.summary = evaluate(d);
  return d;
}
const dead = (d) => { const x = { ...d, smartOk: false, ata: undefined, error: 'SMART read failed' }; x.summary = evaluate(x); return x; };
// Repro M2: a Seagate whose reallocated sectors go from 0 to raw.
function sg(raw, extra = {}) {
  const d = { index: 0, model: 'ST1000DM010', serial: 'Q1', bus: 'sata', rpm: 7200, sizeBytes: 1e12, smartOk: true,
    ata: { attributes: [{ id: 5, flags: 0x33, current: 100, worst: 100, threshold: 10, raw }, { id: 9, flags: 0x32, current: 90, worst: 90, threshold: 0, raw: 100 }] }, ...extra };
  d.summary = evaluate(d);
  return d;
}
const base = (...disks) => monitor.check({ disks: {} }, { disks }, T0).state;
// A drive that has been in the PC for 4 days (T1 = last seen).
const T1 = T0 + 4 * DAY;
const settled = (...disks) => monitor.check(base(...disks), { disks }, T1).state;

// ---------------- M1 ----------------
test('M1 (repro): a drive that stops answering SMART alerts straight away', () => {
  const st = base(wd());
  const r = monitor.check(clone(st), { disks: [dead(wd())] }, T0 + 15 * MIN);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, 'missing');
  assert.equal(r.alerts[0].severity, 'bad');
  assert.match(r.alerts[0].text[0], /没有回应|not responding/);
  assert.deepEqual(r.alerts[0].letters, ['D:']);
});

test('M1 (repro): a drive that disappears alerts on the second check in a row', () => {
  let r = monitor.check(settled(wd()), { disks: [] }, T1 + 15 * MIN);
  assert.equal(r.alerts.length, 0);
  r = monitor.check(r.state, { disks: [] }, T1 + 30 * MIN);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0].text[0], /不见了|disappeared/);
});

test('M1: a drive only tested on the shop bench for a while is not "missing" when taken out', () => {
  let r = monitor.check(base(wd()), { disks: [wd()] }, T0 + 6 * 3600 * 1000);
  for (let i = 1; i <= 4; i++) r = monitor.check(r.state, { disks: [] }, T0 + 6 * 3600 * 1000 + i * 15 * MIN);
  assert.equal(r.alerts.length, 0);
});

test('M1: seeing the drive again resets the count', () => {
  let r = monitor.check(settled(wd()), { disks: [] }, T1 + 15 * MIN);
  r = monitor.check(r.state, { disks: [wd()] }, T1 + 30 * MIN);
  r = monitor.check(r.state, { disks: [] }, T1 + 45 * MIN);
  assert.equal(r.alerts.length, 0);
});

test('M1: when a drive in the scan hung, a missing drive alerts at once', () => {
  const r = monitor.check(settled(wd()), { disks: [{ index: 0, bus: 'other', hung: true, smartOk: false, error: 'timeout' }] }, T1 + 15 * MIN);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, 'missing');
});

test('M1: at most one "not responding" alert a day per drive', () => {
  let r = monitor.check(base(wd()), { disks: [dead(wd())] }, T0 + 15 * MIN);
  assert.equal(r.alerts.length, 1);
  r = monitor.delivered(r.state, r.alerts.map(a => a.id)) && monitor.check(r.state, { disks: [dead(wd())] }, T0 + 30 * MIN);
  assert.equal(r.alerts.length, 0);
  r = monitor.check(r.state, { disks: [dead(wd())] }, T0 + 15 * MIN + DAY + MIN);
  assert.equal(r.alerts.length, 1);
});

test('M1: an unplugged USB drive gives no alert; a USB drive that stops answering does, once', () => {
  const usb = wd({ serial: 'U1', bus: 'usb', model: 'WD Elements' });
  let r = monitor.check(settled(usb), { disks: [] }, T1 + 15 * MIN);
  r = monitor.check(r.state, { disks: [] }, T1 + 30 * MIN);
  r = monitor.check(r.state, { disks: [] }, T1 + 45 * MIN);
  assert.equal(r.alerts.length, 0);
  r = monitor.check(base(usb), { disks: [dead(usb)] }, T0 + 15 * MIN);
  assert.equal(r.alerts.length, 1);
  r = monitor.check(monitor.delivered(r.state, r.alerts.map(a => a.id)), { disks: [dead(usb)] }, T0 + 2 * DAY);
  assert.equal(r.alerts.length, 0);   // it never answered again in between: no repeat
});

test('M1: a USB drive that never answered SMART is not an alert', () => {
  const usb = dead(wd({ serial: 'U2', bus: 'usb' }));
  const r = monitor.check(monitor.check({ disks: {} }, { disks: [usb] }, T0).state, { disks: [usb] }, T0 + 15 * MIN);
  assert.equal(r.alerts.length, 0);
});

test('M1: entries from before this version (no tracking) never raise "gone"', () => {
  const st = { disks: { OLD1: { model: 'Old disk', baseline: { health: 100 }, ack: { health: 100 }, hotCount: 0, lastHotAlert: 0 } } };
  let r = monitor.check(st, { disks: [] }, T0);
  r = monitor.check(r.state, { disks: [] }, T0 + 15 * MIN);
  assert.equal(r.alerts.length, 0);
});

// ---------------- M3 ----------------
test('M3: a drive left asleep (--nowake) is neither compared nor "not responding"', () => {
  const asleep = { index: 0, model: 'WDC WD10EZEX', serial: 'W1', bus: 'sata', sizeBytes: 1e12, smartOk: false, standby: true };
  let r = monitor.check(base(wd()), { disks: [asleep] }, T0 + 15 * MIN);
  r = monitor.check(r.state, { disks: [asleep] }, T0 + 30 * MIN);
  assert.equal(r.alerts.length, 0);
  assert.equal(r.state.disks.W1.missCount, 0);
});

test('M3: a sleeping drive does not count as a change for the shop report', () => {
  const awake = remote.buildReport({ device: { id: 'x' }, scan: { computer: {}, disks: [wd()] }, alerts: [] });
  const asleep = remote.buildReport({ device: { id: 'x' }, scan: { computer: {}, disks: [wd(), { model: 'B', serial: 'S2', smartOk: false, standby: true }] }, alerts: [] });
  assert.equal(remote.stateHash(awake), remote.stateHash(asleep));
  assert.equal(asleep.disks[1].standby, true);
});

// ---------------- M2 ----------------
test('M2 (repro): an alert whose upload failed is sent again on the next check', async () => {
  let st = monitor.check({ disks: {} }, { disks: [sg(0)] }).state;
  const r1 = monitor.check(st, { disks: [sg(8)] }); st = r1.state;
  assert.equal(r1.alerts.length, 1);
  assert.ok(r1.alerts[0].id);
  const dev = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-')), 'device.json');
  const sent = await remote.send({ url: 'http://127.0.0.1:9', key: 'x.y', customer: 'c', version: 't', deviceFile: dev,
    scan: { computer: { name: 'PC' }, disks: [sg(8)] }, alerts: r1.alerts });
  assert.equal(sent.ok, false);
  const r2 = monitor.check(st, { disks: [sg(8)] });
  assert.equal(r2.alerts.length, 1);
  assert.equal(r2.alerts[0].id, r1.alerts[0].id);   // same id: the back office stores and notifies it once
  assert.equal(r2.alerts[0].repeat, true);          // not popped up on the customer's screen again
});

test('M2: once delivered the alert is not sent again; a new problem is a new alert', () => {
  let st = monitor.check({ disks: {} }, { disks: [sg(0)] }).state;
  const r1 = monitor.check(st, { disks: [sg(8)] });
  st = monitor.delivered(r1.state, r1.alerts.map(a => a.id));
  assert.equal(monitor.check(st, { disks: [sg(8)] }).alerts.length, 0);
  const r3 = monitor.check(st, { disks: [sg(16)] });
  assert.equal(r3.alerts.length, 1);
  assert.notEqual(r3.alerts[0].id, r1.alerts[0].id);
  assert.ok(!r3.alerts[0].repeat);
});

test('M2: at most 50 alerts wait, the oldest are dropped', () => {
  const st = { disks: {}, outbox: Array.from({ length: 50 }, (_, i) => ({ id: 'a' + i, key: 'k', text: ['x'] })) };
  st.disks.W1 = base(wd()).disks.W1;
  const r = monitor.check(st, { disks: [dead(wd())] }, T0 + 15 * MIN);
  assert.equal(r.state.outbox.length, 50);
  assert.equal(r.state.outbox[0].id, 'a1');
  assert.equal(r.state.outbox[49].kind, 'missing');
});

test('M2: the alert id goes to the back office', () => {
  const rep = remote.buildReport({ device: { id: 'x' }, scan: { computer: {}, disks: [sg(8)] }, alerts: [{ id: 'abc', key: 'Q1', model: 'm', text: ['t'] }] });
  assert.equal(rep.alerts[0].id, 'abc');
});

// ---------------- M6 ----------------
test('M6: a JSON file cut off by a power cut is read back from the backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
  const f = path.join(dir, 'monitor.json');
  writeJson(f, { enabled: false, disks: { A: 1 } }, 2);
  writeJson(f, { enabled: false, disks: { A: 2 } }, 2);
  fs.writeFileSync(f, '{"enabled": false, "di');   // half-written
  assert.deepEqual(readJson(f, null), { enabled: false, disks: { A: 1 } });
  assert.match(fs.readFileSync(path.join(dir, 'errors.log'), 'utf8'), /monitor\.json/);
  assert.equal(readJson(path.join(dir, 'none.json'), 'fallback'), 'fallback');
  assert.ok(!fs.existsSync(f + '.tmp'));
});

test('M6: a broken file does not become the backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
  const f = path.join(dir, 's.json');
  writeJson(f, { v: 1 });
  writeJson(f, { v: 1 });   // the backup is now { v: 1 }
  fs.writeFileSync(f, '{bad');
  assert.equal(writeJsonSafe(f, { v: 2 }), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f + '.bak', 'utf8')), { v: 1 });
  assert.deepEqual(readJson(f, null), { v: 2 });
});

// ---------------- M7 ----------------
test('M7: a drive without a serial is keyed by model and size, not by port', () => {
  const a = { model: 'JMicron Generic', serial: '', index: 2, sizeBytes: 5e11 };
  assert.equal(monitor.diskKey(a), 'JMicron Generic#500000000000');
  assert.equal(monitor.diskKey({ ...a, index: 3 }), monitor.diskKey(a));
  assert.notEqual(monitor.diskKey({ ...a, sizeBytes: 1e12 }), monitor.diskKey(a));
});

test('M7: USB / serial-less drives not seen for 90 days are forgotten', () => {
  const usb = wd({ serial: 'U9', bus: 'usb' });
  const st = monitor.check({ disks: {} }, { disks: [usb, sg(0)] }, T0).state;
  let r = monitor.check(st, { disks: [sg(0)] }, T0 + 89 * DAY);
  assert.ok(r.state.disks.U9);
  r = monitor.check(r.state, { disks: [sg(0)] }, T0 + 91 * DAY);
  assert.ok(!r.state.disks.U9);
  assert.ok(r.state.disks.Q1);
});

test('M7: rebase keeps the alerts still waiting for the shop', () => {
  const st = monitor.rebase({ disks: {}, outbox: [{ id: 'z' }] }, { disks: [wd()] });
  assert.deepEqual(st.outbox, [{ id: 'z' }]);
  assert.equal(st.disks.W1.v, 2);
});

// ---------------- 0.19.8 review (R1-R6) ----------------
test('R6: a hung drive in the scan: the missing drive is "not responding" at once', () => {
  const r = monitor.check(settled(wd()), { disks: [{ index: 0, bus: 'other', hung: true, smartOk: false, error: 'timeout' }] }, T1 + 15 * MIN);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0].text[0], /没有回应|not responding/);
});

test('R6: more drives missing than hung: they wait for the second check', () => {
  const two = settled(wd(), sg(0, { index: 1 }));
  const hung = { index: 0, bus: 'other', hung: true, smartOk: false, error: 'timeout' };
  let r = monitor.check(two, { disks: [hung] }, T1 + 15 * MIN);
  assert.equal(r.alerts.length, 0);
  r = monitor.check(r.state, { disks: [hung] }, T1 + 30 * MIN);
  assert.equal(r.alerts.length, 2);
  assert.ok(r.alerts.every(a => /没有回应|not responding/.test(a.text[0])));
});

test('R1: the helper gave no answer twice in a row: every settled drive is "not responding"', () => {
  let r = monitor.check(settled(wd(), sg(0, { index: 1 })), { disks: [], stuck: true }, T1 + 15 * MIN);
  assert.equal(r.alerts.length, 0);
  r = monitor.check(r.state, { disks: [], stuck: true }, T1 + 30 * MIN);
  assert.equal(r.alerts.length, 2);
  assert.ok(r.alerts.every(a => a.kind === 'missing' && /没有回应|not responding/.test(a.text[0])));
});

test('R2: a sleeping USB drive (bridge name) is matched to the drive seen awake', () => {
  const awake = wd({ serial: 'WD-REAL1', model: 'WDC WD20EZAZ', bus: 'usb', index: 2, sizeBytes: 2e12 });
  let st = monitor.check(base(awake), { disks: [awake] }, T1).state;
  const asleep = { index: 2, model: 'WD Elements 25A3', serial: '575833', bus: 'usb', sizeBytes: 2e12, smartOk: false, standby: true };
  for (let i = 1; i <= 3; i++) {
    const scan = monitor.resolveStandby(st, { disks: [asleep] });
    assert.equal(scan.disks[0].serial, 'WD-REAL1');
    assert.equal(asleep.serial, '575833');   // the input is not changed
    st = monitor.check(st, scan, T1 + i * 15 * MIN).state;
  }
  assert.equal(st.disks['WD-REAL1'].missCount, 0);
  assert.deepEqual(Object.keys(st.disks), ['WD-REAL1']);
  const rep = remote.buildReport({ device: { id: 'x' }, scan: monitor.resolveStandby(st, { computer: {}, disks: [asleep] }), alerts: [] });
  assert.deepEqual(rep.disks.map(d => d.serial), ['WD-REAL1']);
});

test('R2: two USB drives of the same size: only the one on the same port is matched', () => {
  const a = wd({ serial: 'A1', bus: 'usb', index: 2, sizeBytes: 2e12 }), b = wd({ serial: 'B1', bus: 'usb', index: 3, sizeBytes: 2e12 });
  const st = monitor.check(base(a, b), { disks: [a, b] }, T1).state;
  const asleep = { index: 3, model: 'Bridge', serial: 'X', bus: 'usb', sizeBytes: 2e12, smartOk: false, standby: true };
  assert.equal(monitor.resolveStandby(st, { disks: [asleep] }).disks[0].serial, 'B1');
  assert.equal(monitor.resolveStandby(st, { disks: [{ ...asleep, index: 5 }] }).disks[0].serial, 'X');   // cannot tell: left alone
});

test('R3: a "drive gone" alert from a scan with no drives is still sent to the shop', async () => {
  let r = monitor.check(settled(wd()), { disks: [] }, T1 + 15 * MIN);
  r = monitor.check(r.state, { disks: [] }, T1 + 30 * MIN);
  assert.equal(r.alerts.length, 1);
  const dev = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-')), 'device.json');
  const sent = await remote.send({ url: 'http://127.0.0.1:9', key: 'x.y', customer: 'c', version: 't', deviceFile: dev, scan: { computer: { name: 'PC' }, disks: [] }, alerts: r.alerts });
  assert.equal(sent.skipped, undefined);   // it tried (and failed: nothing listens on port 9)
  assert.equal(sent.ok, false);
  assert.equal((await remote.send({ url: 'http://127.0.0.1:9', key: 'x.y', deviceFile: dev, scan: { disks: [] }, alerts: [] })).skipped, 'empty');
  assert.equal((await remote.send({ url: '', key: 'x.y', deviceFile: dev, scan: { disks: [wd()] }, alerts: r.alerts })).skipped, 'nourl');
});
