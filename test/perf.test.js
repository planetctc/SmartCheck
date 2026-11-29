// Batch 5 of the 0.19.5 audit (P1 / P2 / P4): what is read again on every scan, and what is kept.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sysinfo = require('../app/core/sysinfo');
const { fileCache } = require('../app/core/filecache');

// ---------------- P2 ----------------
test('P2: settings are read from disk once, and again only when the file changes', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-')), 'settings.json');
  fs.writeFileSync(file, '{"a":"1"}');
  let reads = 0;
  const c = fileCache(() => file, () => { reads++; return JSON.parse(fs.readFileSync(file, 'utf8')); });
  for (let i = 0; i < 50; i++) assert.equal(c.get().a, '1');
  assert.equal(reads, 1);
  // Saved by this process: the new value is used without reading the file back.
  fs.writeFileSync(file, '{"a":"22"}');
  c.set({ a: '22' });
  assert.equal(c.get().a, '22');
  assert.equal(reads, 1);
  // Saved by another smartCheck process (another user's tray monitor): noticed.
  fs.writeFileSync(file, '{"a":"333"}');
  assert.equal(c.get().a, '333');
  assert.equal(reads, 2);
  // No file yet: the defaults are read once, not on every call.
  const none = path.join(path.dirname(file), 'none.json');
  let r2 = 0;
  const d = fileCache(() => none, () => { r2++; return { a: 'default' }; });
  d.get(); d.get(); d.get();
  assert.equal(r2, 1);
});

// ---------------- P1 ----------------
const RAW_FULL = {
  computer: { name: 'PC' }, os: { caption: 'Windows 11 Pro' }, board: { product: 'B760M' },
  cpu: [{ name: 'i5-14400F', cores: 10, threads: 16 }], memory: [{ bytes: 17179869184, mhz: 5600 }], gpu: [{ name: 'RTX 4060' }],
  activation: { status: 1 }, battery: { design: 50000, full: 40000, cycles: 100 },
  charge: 80, thermal: [{ name: 'TZ0', c: 30 }], nvsmi: [],
};

test('P1: CPU, memory, board, graphics card and activation are read once; sensors on every scan', async () => {
  sysinfo.forgetSystemInfo();
  const scripts = [];
  let temp = 30;
  const run = async (script) => {
    scripts.push(script);
    const dyn = { charge: 80, thermal: [{ name: 'TZ0', c: temp }], nvsmi: [] };
    return script.includes('SoftwareLicensingProduct') ? { ...RAW_FULL, ...dyn } : dyn;
  };
  const a = await sysinfo.readSystemInfo({ run, platform: 'win32' });
  assert.ok(scripts[0].includes('SoftwareLicensingProduct') && scripts[0].includes('Win32_Processor'));
  assert.equal(a.cpu[0].name, 'i5-14400F');
  assert.equal(a.activated, true);
  temp = 55;
  const b = await sysinfo.readSystemInfo({ run, platform: 'win32' });
  assert.ok(!scripts[1].includes('SoftwareLicensingProduct') && !scripts[1].includes('Win32_Processor'), 'second scan reads sensors only');
  assert.ok(scripts[1].includes('ThermalZoneInformation') && scripts[1].includes('nvidia-smi'));
  assert.equal(b.cpu[0].name, 'i5-14400F');
  assert.equal(b.memTotalGB, 16);
  assert.equal(b.batteryInfo.wear, 20);
  assert.equal(b.battery.charge, 80);
  assert.equal(b.thermal[0].c, 55, 'temperatures are fresh');
  assert.ok(b.sensors.some(x => x.value === 55));
  // Settings > "重新读取硬件资料".
  await sysinfo.readSystemInfo({ run, platform: 'win32', refresh: true });
  assert.ok(scripts[2].includes('SoftwareLicensingProduct'));
  sysinfo.forgetSystemInfo();
  await sysinfo.readSystemInfo({ run, platform: 'win32' });
  assert.ok(scripts[3].includes('SoftwareLicensingProduct'));
  sysinfo.forgetSystemInfo();
});

test('P1: a failed or empty hardware read is not kept; a failed sensor read keeps the hardware', async () => {
  sysinfo.forgetSystemInfo();
  let n = 0;
  const empty = async (script) => { n++; return script.includes('Win32_Processor') ? { cpu: [], thermal: [] } : { thermal: [] }; };
  await sysinfo.readSystemInfo({ run: empty, platform: 'win32' });
  const scripts = [];
  const run = async (s) => { scripts.push(s); return s.includes('Win32_Processor') ? RAW_FULL : { thermal: [] }; };
  await sysinfo.readSystemInfo({ run, platform: 'win32' });
  assert.ok(scripts[0].includes('Win32_Processor'), 'tried again after a read with no CPU');
  const err = await sysinfo.readSystemInfo({ run: async () => ({ error: 'timeout' }), platform: 'win32' });
  assert.equal(err.cpu[0].name, 'i5-14400F');
  assert.deepEqual(err.thermal, []);
  sysinfo.forgetSystemInfo();
  const first = await sysinfo.readSystemInfo({ run: async () => ({ error: 'timeout' }), platform: 'win32' });
  assert.equal(first.error, 'timeout');
  sysinfo.forgetSystemInfo();
});

// The real PowerShell scripts, on Windows only (CI runs on windows-latest).
test('P1: on Windows the sensor-only scan is valid and keeps the same hardware', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  sysinfo.forgetSystemInfo();
  const t0 = Date.now();
  const a = await sysinfo.readSystemInfo();
  const t1 = Date.now();
  const b = await sysinfo.readSystemInfo();
  const t2 = Date.now();
  console.log(`full read ${t1 - t0} ms, sensors only ${t2 - t1} ms`);
  assert.ok(!a.error, a.error);
  assert.ok(!b.error, b.error);
  assert.ok(a.cpu?.length > 0, 'CPU read');
  assert.deepEqual(b.cpu, a.cpu);
  assert.deepEqual(b.os, a.os);
  assert.ok(Array.isArray(b.thermal) && Array.isArray(b.nvsmi));
  sysinfo.forgetSystemInfo();
});

// ---------------- P4 ----------------
test('P4: the VRAM check says "about 70% where possible", on screen and in the report', () => {
  const r = (f) => fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', f), 'utf8');
  for (const f of ['app.js', 'report.js']) {
    assert.match(r(f), /显存检测（尽量占用约 70%）/, f);
    assert.doesNotMatch(r(f), /L\('显存检测', /, f);
  }
});
