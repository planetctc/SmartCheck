// Batch 1 of the 0.19.5 audit (D1-D5): the rules that decide whether a disk tool may touch a disk.
// Run with: npm test   (node --test, no Windows needed)
const test = require('node:test');
const assert = require('node:assert/strict');
const ds = require('../app/core/disksafe');

const GB = 1e9;
const ssdC = { index: 0, model: 'Samsung SSD 980 1TB', serial: 'S64ANS0R123', sizeBytes: 1000 * GB, letters: ['C:'], protected: true, protectReasons: ['windows', 'pagefile'] };
const hddD = { index: 1, model: 'ST2000DM008', serial: 'ZFL1ABCD', sizeBytes: 2000 * GB, letters: ['D:'], protected: false };
const usb = { index: 2, model: 'Kingston DataTraveler', serial: 'USB0001', sizeBytes: 32 * GB, letters: ['E:'], protected: false };
const shown = (d) => ({ index: d.index, serial: d.serial, model: d.model, sizeBytes: d.sizeBytes });

test('D1: same disk at the same number goes ahead', () => {
  const r = ds.checkTask('erase', shown(hddD), [ssdC, hddD], null);
  assert.equal(r.ok, true);
  assert.equal(r.disk.serial, 'ZFL1ABCD');
});

test('D1: a USB stick plugged in renumbers the disks: the erase is stopped', () => {
  // On screen: HDD is disk 1. After plugging in a USB stick, Windows gives number 1 to the stick and 2 to the HDD.
  const fresh = [ssdC, { ...usb, index: 1 }, { ...hddD, index: 2 }];
  assert.deepEqual(ds.checkTask('erase', shown(hddD), fresh, null), { ok: false, error: 'changed' });
  assert.deepEqual(ds.checkTask('scan', shown(hddD), fresh, null), { ok: false, error: 'changed' });
});

test('D1: a disk that was unplugged is reported as changed, not erased', () => {
  assert.deepEqual(ds.checkTask('erase', shown(usb), [ssdC, hddD], null), { ok: false, error: 'changed' });
});

test('D1: same serial but a different size is not the same disk', () => {
  const fresh = [ssdC, { ...hddD, sizeBytes: 500 * GB }];
  assert.equal(ds.checkTask('erase', shown(hddD), fresh, null).error, 'changed');
});

test('D1: disks without a serial are matched by model and size', () => {
  const a = { index: 1, model: 'JMicron Generic', serial: '', sizeBytes: 500 * GB, letters: [], protected: false };
  const b = { ...a, sizeBytes: 1000 * GB };   // same bridge model, other drive inside
  assert.equal(ds.checkTask('erase', shown(a), [ssdC, a], null).ok, true);
  assert.equal(ds.checkTask('erase', shown(a), [ssdC, { ...b, index: 1 }], null).error, 'changed');
  assert.equal(ds.diskId(a), 'model:JMicron Generic');
});

test('D1: helper arguments carry serial and size, no ERASE-<n> token', () => {
  const args = ds.helperArgs('erase', hddD, {});
  assert.deepEqual(args, ['erase', '1', 'ZFL1ABCD', String(2000 * GB), 'auto']);
  assert.ok(!args.some(x => /^ERASE-/.test(x)));
  assert.deepEqual(ds.helperArgs('erase', hddD, { allowBoot: true }).slice(-1), ['allowboot']);
  assert.deepEqual(ds.helperArgs('scan', hddD), ['scan', '1', 'ZFL1ABCD', String(2000 * GB)]);
  assert.deepEqual(ds.helperArgs('selftest', hddD, { what: 'short' }), ['selftest', '1', 'short', 'ZFL1ABCD', String(2000 * GB)]);
});

test('D2: a disk the helper marks protected cannot be erased even without C:', () => {
  // Windows on a new SSD, but its EFI partition stayed on the old HDD (which only has D:).
  const oldHdd = { ...hddD, protected: true, protectReasons: ['boot'] };
  const r = ds.checkTask('erase', shown(oldHdd), [ssdC, oldHdd], null);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'system');
  assert.deepEqual(r.reasons, ['boot']);
});

test('D2: spanned / letterless system disks are protected by the helper flag', () => {
  const member = { index: 3, model: 'WDC WD10EZEX', serial: 'WD-123', sizeBytes: 1000 * GB, letters: [], protected: true, protectReasons: ['windows'] };
  assert.equal(ds.checkTask('erase', shown(member), [member], null).error, 'system');
});

test('D2: old scan data without the flag falls back to the system drive letter', () => {
  assert.equal(ds.isProtected({ letters: ['C:'] }, 'C'), true);
  assert.equal(ds.isProtected({ letters: ['D:'] }, 'C'), false);
  assert.equal(ds.isProtected({ letters: ['C:'], protected: false }, 'C'), true);   // never less safe than before
});

test('D4: no fake-capacity check on the system disk', () => {
  const r = ds.checkTask('capacity', shown(ssdC), [ssdC, hddD], 'C');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'system');
});

test('D4: the drive letter must be on that disk', () => {
  assert.equal(ds.checkTask('capacity', shown(usb), [ssdC, hddD, usb], 'D').error, 'letter');
  assert.equal(ds.checkTask('capacity', shown(usb), [ssdC, hddD, usb], 'E').ok, true);
  assert.equal(ds.checkTask('capacity', shown(usb), [ssdC, hddD, usb], '').error, 'letter');
});

test('D4: capacity check leaves max(256 MB, 0.5 %) free', () => {
  assert.equal(ds.capacityReserve(32 * GB), 256 * 1024 * 1024);
  assert.equal(ds.capacityReserve(2000 * GB), 10 * GB);
});

test('D4: leftover test files are looked for on every letter', () => {
  const p = ds.leftoverPaths(['C:', 'e:', '', null]).map(x => x.path);
  assert.deepEqual(p, ['C:\\smartCheck-capacity-test', 'C:\\smartCheck-bench.tmp', 'E:\\smartCheck-capacity-test', 'E:\\smartCheck-bench.tmp']);
});

test('D3: an erase is only done when the helper says it is complete', () => {
  assert.equal(ds.finalStatus('erase', 'done', { complete: true }), 'done');
  assert.equal(ds.finalStatus('erase', 'done', { complete: false, errors: 52000 }), 'error');   // every write failed
  assert.equal(ds.finalStatus('erase', 'done', { complete: false, verifyBad: 3 }), 'error');    // data still readable
  assert.equal(ds.finalStatus('erase', 'done', {}), 'error');                                   // old helper, no proof
  assert.equal(ds.finalStatus('erase', 'canceled', { pct: 40 }), 'canceled');
  assert.equal(ds.finalStatus('scan', 'done', {}), 'done');
});

test('D5: closing during an erase asks, during an NVMe format it is blocked', () => {
  assert.equal(ds.closeAction(null), 'ok');
  assert.equal(ds.closeAction({ kind: 'scan', acc: {} }), 'ok');
  assert.equal(ds.closeAction({ kind: 'erase', acc: { phase: 'zero', pct: 30 } }), 'ask');
  assert.equal(ds.closeAction({ kind: 'capacity', acc: { phase: 'write' } }), 'ask');
  assert.equal(ds.closeAction({ kind: 'erase', acc: { phase: 'nvme' } }), 'block');
  assert.equal(ds.closeAction({ kind: 'erase', acc: { phase: 'zero' }, stopping: true }), 'ok');
  assert.equal(ds.closeAction({ kind: 'erase', starting: true }), 'ok');
});
