// Batch 2 of the 0.19.5 audit (J1-J8): verdicts that go into the customer's report.
// The H1 / H2 / H2b / B1 / B2 / B3 inputs are the ones from the audit's repro script (real drive data).
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate } = require('../app/core/health');
const monitor = require('../app/core/monitor');
const burnin = require('../app/core/burnin');
const memtest = require('../app/core/memtest');
const ds = require('../app/core/disksafe');

const clone = (x) => JSON.parse(JSON.stringify(x));
const sata = (attrs, extra = {}) => ({ index: 0, model: 'ST2000DM008', serial: 'Z1', bus: 'sata', rpm: 7200, smartOk: true, ata: { attributes: attrs }, ...extra });
const A = (id, flags, current, threshold, raw = 0) => ({ id, flags, current, worst: current, threshold, raw });

// ---------------- J1 ----------------
test('J1/H1: a hot HDD (attr 190 at its threshold) is not "bad"', () => {
  const d = sata([A(1, 0x0f, 80, 6), A(5, 0x33, 100, 10), A(9, 0x32, 90, 0, 9000), { ...A(190, 0x22, 45, 45, 55), worst: 40 }, A(194, 0x22, 55, 0, 55), A(197, 0x12, 100, 0)]);
  const s = evaluate(d);
  assert.equal(s.status, 'good');
  assert.equal(s.health, 100);
  assert.equal(s.grade.grade, 'A');
  assert.equal(s.temperatureC, 55);   // still shown, judged by the temperature limits
});

test('J1: a pre-failure attribute at its threshold is still "bad"', () => {
  const s = evaluate(sata([A(1, 0x0f, 5, 6), A(9, 0x32, 90, 0, 100)]));
  assert.equal(s.status, 'bad');
});

test('J1: an old-age attribute at its threshold is a warning', () => {
  const s = evaluate(sata([A(9, 0x32, 90, 0, 100), A(193, 0x32, 10, 20, 900000)]));
  assert.equal(s.status, 'warn');
  assert.ok(s.reasons.some(r => /寿命阈值|wear threshold/.test(r)));
  assert.equal(s.health, 100);
});

test('J1: reallocated sectors in 5 and 196 are only counted once', () => {
  const both = evaluate(sata([A(5, 0x33, 100, 10, 8), A(196, 0x32, 100, 0, 8), A(9, 0x32, 90, 0, 100)]));
  const one = evaluate(sata([A(5, 0x33, 100, 10, 8), A(9, 0x32, 90, 0, 100)]));
  assert.equal(both.health, one.health);
  assert.equal(one.health, 100 - 13);
});

// ---------------- J2 ----------------
const nvme = (cw, extra = {}) => ({ index: 1, model: 'Samsung SSD 980 1TB', serial: 'S1', bus: 'nvme', rpm: 1, smartOk: true, sizeBytes: 1e12,
  nvme: { criticalWarning: cw, temperatureC: 84, availableSpare: 100, spareThreshold: 10, percentageUsed: 2, dataUnitsRead: 1e7, dataUnitsWritten: 1e7,
    hostReads: 1, hostWrites: 1, controllerBusyMinutes: 1, powerCycles: 300, powerOnHours: 2000, unsafeShutdowns: 10, mediaErrors: 0, errorLogEntries: 0, ...extra } });

test('J2/H2: NVMe over its own temperature warning only is not "bad"', () => {
  const s = evaluate(nvme(0x02));
  assert.notEqual(s.status, 'bad');
  assert.equal(s.health, 98);
  assert.notEqual(s.grade.grade, 'D');
  assert.ok(s.reasons.some(r => /温度|emperature/.test(r)));
  assert.ok(/温度|emperature/.test(s.rows[0].value));   // the bit is translated, not just hex
});

test('J2: the failure bits still make the drive "bad" and grade D', () => {
  for (const bit of [0x01, 0x04, 0x08, 0x10, 0x20]) {
    const s = evaluate(nvme(bit | 0x02));
    assert.equal(s.status, 'bad', `bit 0x${bit.toString(16)}`);
    assert.equal(s.grade.grade, 'D');
  }
});

test('J2/H2b: the monitor does not report a merely hot NVMe as a failing drive', () => {
  const cool = nvme(0, { temperatureC: 45 }); cool.summary = evaluate(cool);
  const hot = nvme(0x02); hot.summary = evaluate(hot);
  const st = monitor.check({ disks: {} }, { disks: [cool] }).state;
  const r = monitor.check(st, { disks: [hot] });
  assert.equal(r.alerts.filter(a => a.kind === 'health').length, 0);
});

test('J2: the monitor still alerts when a failure bit appears', () => {
  const ok = nvme(0, { temperatureC: 45 }); ok.summary = evaluate(ok);
  const ro = nvme(0x08); ro.summary = evaluate(ro);
  const st = monitor.check({ disks: {} }, { disks: [ok] }).state;
  const a = monitor.check(st, { disks: [ro] }).alerts.find(x => x.kind === 'health');
  assert.ok(a);
  assert.equal(a.severity, 'bad');
});

// ---------------- J3 ----------------
test('J3: a drive that did not answer is shown as bad, not as missing', () => {
  const s = evaluate({ index: 2, model: '', bus: 'other', smartOk: false, error: 'timeout', hung: true });
  assert.equal(s.status, 'bad');
  assert.ok(/没有回应|not responding/.test(s.reasons[0]));
});

test('J3: disks read before the helper got stuck are kept', () => {
  const c = ds.lineCollector();
  assert.equal(c.push('{"type":"disk","index":1,"model":"B","smartOk":true}\n{"type":"disk","index":0,"model":"A"'), false);
  assert.equal(c.push(',"smartOk":true}\n'), false);
  const r = c.result('timeout');
  assert.deepEqual(r.disks.map(d => d.model), ['A', 'B']);
  assert.equal(r.partial, true);
  assert.equal(r.disks[0].type, undefined);
});

test('J3: the end line finishes the scan; an old helper\'s single JSON is accepted', () => {
  const c = ds.lineCollector();
  assert.equal(c.push('{"type":"disk","index":0,"model":"A"}\n{"type":"disk","index":3,"hung":true,"smartOk":false}\n{"type":"end","version":1,"elevated":true}\n'), true);
  const r = c.result();
  assert.equal(r.partial, undefined);
  assert.equal(r.elevated, true);
  assert.equal(r.disks[1].hung, true);
  const old = ds.lineCollector();
  assert.equal(old.push('{"version":1,"elevated":true,"disks":[{"index":0}]}\n'), true);
  assert.equal(old.result().disks.length, 1);
});

// ---------------- J4 ----------------
const t0 = Date.parse('2026-11-29T10:00:00Z');
const run = (sample, extra = {}) => ({ status: 'done', cpu: true, gpu: false, samples: Array.from({ length: 300 }, (_, i) => ({ t: t0 + i * 2000, ...sample })), ...extra });

test('J4/B1: no temperature read = not a pass', () => {
  const r = burnin.evaluate(run({}), {});
  assert.notEqual(r.verdict, 'pass');
  assert.equal(r.noTemp, true);
});

test('J4/B2: CPU never fully loaded = not a pass', () => {
  assert.notEqual(burnin.evaluate(run({ cpuTemp: 45, cpuLoad: 4, cpuClock: 4500 }), {}).verdict, 'pass');
});

test('J4/B3: idle GPU and no VRAM round = not a pass', () => {
  const r = burnin.evaluate(run({ cpuTemp: 60, cpuLoad: 100, gpuTemp: 40, gpuLoad: 2 }, { gpu: true, gpuStat: { ok: true, lost: false, errors: 0, vramTestedMB: 6000, rounds: 0 } }), {});
  assert.notEqual(r.verdict, 'pass');
  assert.equal(r.vram.rounds, 0);
});

test('J4: the CPU load program stopping makes the burn-in fail', () => {
  assert.equal(burnin.evaluate(run({ cpuTemp: 60, cpuLoad: 100 }, { cpuDied: 1 }), {}).verdict, 'fail');
});

test('J4: a hidden GPU window is reported', () => {
  const r = burnin.evaluate(run({ cpuTemp: 60, cpuLoad: 100, gpuTemp: 70, gpuLoad: 99 }, { gpu: true, gpuStat: { ok: true, errors: 0, vramTestedMB: 6000, rounds: 9, hidden: true } }), {});
  assert.equal(r.verdict, 'warn');
});

test('J4: a real, cool, fully loaded burn-in still passes', () => {
  const r = burnin.evaluate(run({ cpuTemp: 70, cpuLoad: 100, cpuClock: 4500, gpuTemp: 65, gpuLoad: 98 }, { gpu: true, gpuStat: { ok: true, errors: 0, vramTestedMB: 6000, rounds: 12 } }), {});
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.reasons, []);
});

test('J4: a GPU-only burn-in does not ask for CPU load or temperature', () => {
  const r = burnin.evaluate(run({ gpuTemp: 65, gpuLoad: 98, cpuLoad: 10 }, { cpu: false, gpu: true, gpuStat: { ok: true, errors: 0, vramTestedMB: 6000, rounds: 12 } }), {});
  assert.equal(r.verdict, 'pass');
});

// ---------------- J5 ----------------
const MB = 1024 * 1024;
test('J5: a memory test that tested nothing is a failure, not "no errors"', () => {
  assert.equal(memtest.outcome({ errors: 0, testedBytes: 0, error: 'nomem' }).status, 'error');
  assert.equal(memtest.outcome({ errors: 0, testedBytes: 0 }).status, 'error');
  assert.equal(memtest.outcome({ errors: 0, testedBytes: 100 * MB, lockedBytes: 100 * MB }).status, 'error');
  assert.equal(memtest.outcome({ errors: 0, testedBytes: 0, stopped: true }).status, 'canceled');
});

test('J5: a real test passes, and memory that was not locked is noted', () => {
  assert.deepEqual(memtest.outcome({ errors: 0, testedBytes: 8192 * MB, lockedBytes: 8192 * MB }), { status: 'done', error: undefined, partlyLocked: false });
  assert.equal(memtest.outcome({ errors: 0, testedBytes: 8192 * MB, lockedBytes: 2048 * MB }).partlyLocked, true);
});

// ---------------- J8 ----------------
test('J8: an old self-test result is not taken as the new one', () => {
  const old = { type: 'short', result: 'passed', hours: 1200 };
  const started = { what: 'long', before: JSON.stringify(old), sawRunning: false };
  // First status after start: the drive has not switched to "running" yet and still shows the old test.
  assert.equal(ds.selfTestAccept(started, { ok: true, running: false, last: old }), false);
  assert.equal(ds.selfTestAccept(started, { ok: true, running: true, progress: 10, last: old }), false);
  // Later the test is done; the new entry is accepted (also if the drive gave the same-looking entry).
  assert.equal(ds.selfTestAccept(started, { ok: true, running: false, last: old }), true);
});

test('J8: a different last result is accepted even if "running" was never seen', () => {
  const started = { what: 'short', before: JSON.stringify(null), sawRunning: false };
  assert.equal(ds.selfTestAccept(started, { ok: true, running: false, last: { type: 'short', result: 'passed', hours: 5 } }), true);
  assert.equal(ds.selfTestAccept(undefined, { ok: true, running: false, last: {} }), false);
});

// ---------------- 0.19.8 review R5 ----------------
test('R5: a hot NVMe still lists its media errors and wear, and is not "heat only"', () => {
  const d = { index: 0, model: 'NV', serial: 'N1', bus: 'nvme', smartOk: true,
    nvme: { criticalWarning: 0x02, temperatureC: 84, availableSpare: 100, spareThreshold: 10, percentageUsed: 92, mediaErrors: 3,
      dataUnitsRead: 1, dataUnitsWritten: 1, hostReads: 1, hostWrites: 1, controllerBusyMinutes: 1, powerCycles: 1, powerOnHours: 1, unsafeShutdowns: 0, errorLogEntries: 0 } };
  const s = evaluate(d);
  assert.equal(s.status, 'warn');
  assert.equal(s.heatOnly, false);
  assert.ok(s.reasons.some(r => /介质错误|Media errors/.test(r)));
  assert.ok(s.reasons.some(r => /90%/.test(r)));
  const cool = evaluate({ ...d, nvme: { ...d.nvme, criticalWarning: 0x02, mediaErrors: 0, percentageUsed: 10 } });
  assert.equal(cool.heatOnly, true);
});
