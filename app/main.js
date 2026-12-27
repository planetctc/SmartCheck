const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, Notification, nativeImage, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, spawn } = require('child_process');
const { mockTask } = require('./core/mocktask');
const diskspd = require('./core/diskspd');
const { evaluate } = require('./core/health');
const { checkUpdate, checkUpdateSilent, setBusyCheck } = require('./core/updater');
const monitor = require('./core/monitor');
const history = require('./core/history');
const license = require('./core/license');
const remote = require('./core/remote');
const smartacc = require('./core/smartacc');
const I18N = require('./renderer/i18n');
const { L } = I18N;
// Renamed from smartDisk to smartPC in 0.15.0 and to smartCheck in 0.18.0. Keep the old user-data folder so the single-instance lock,
// the remembered skin and old settings carry over (shared data stays in %ProgramData%\smartDisk).
app.setPath('userData', path.join(app.getPath('appData'), 'smartDisk'));
// J4: Chromium stops drawing windows it thinks are covered; the GPU burn-in window must keep the card busy.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const { readSystemInfo, forgetSystemInfo, mergeSensors, sensorLevel } = require('./core/sysinfo');
const limits = require('./core/limits');
const burnin = require('./core/burnin');
const memtest = require('./core/memtest');
const battery = require('./core/battery');
const sensors = require('./core/sensors');
const disksafe = require('./core/disksafe');
const { readJson, writeJsonSafe } = require('./core/jsonfile');
const { fileCache } = require('./core/filecache');
const tasks = require('./core/tasks');
const secure = require('./core/secure');

let win = null;
let lastScan = null;

// Packaged: resources/helper/smartdisk-helper.exe. Dev: ../helper/build/Release/...
function helperPath() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'helper', 'smartdisk-helper.exe');
  return path.join(__dirname, '..', 'helper', 'build', 'Release', 'smartdisk-helper.exe');
}

function sensorsPath() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'helper', 'sensors', 'smartdisk-sensors.exe');
  return path.join(__dirname, '..', 'sensors', 'out', 'smartdisk-sensors.exe');
}

function diskspdPath() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'helper', 'diskspd.exe');
  return path.join(__dirname, '..', 'third_party', 'diskspd', 'diskspd_vs', 'x64', 'Release', 'diskspd.exe');
}

// Single data entry point. The PDF report (and a future Tailscale HTTP endpoint) reuse this.
async function scanDisks() {
  const mock = process.env.SMARTDISK_MOCK === '1';
  const st = loadSettings(), sensOn = limits.featureOn(st, 'sensors'), lim = limits.limitsOf(st);
  const [disks, system, lhm, pawnio] = await Promise.all([scanDisksOnly(), readSystemInfo({ mock }),
    mock || !sensOn ? null : readSensors(), mock || !sensOn ? false : sensors.pawnioInstalled()]);
  if (system && !system.error) {
    // Sensors turned off in Settings: nothing is read, shown or printed.
    system.sensors = sensOn ? mergeSensors(system.sensors, lhm).map(x => ({ ...x, level: sensorLevel(x, lim) })) : [];
    system.pawnio = pawnio; system.canInstallPawnio = sensOn && process.platform === 'win32' && fs.existsSync(sensorsPath());
  }
  disks.system = system;
  lastScan = disks;
  return disks;
}

// P1: while the hardware page or a burn-in already reads the sensors every 2 s, use its latest reading instead of
// starting a second reader (two LibreHardwareMonitor instances also disturb each other's readings).
let lastLive = null;   // { raw, t }
const LIVE_FRESH_MS = 5000;
function readSensors() {
  if ((liveProc || burn?.proc) && lastLive && Date.now() - lastLive.t < LIVE_FRESH_MS) return Promise.resolve(sensors.toSensors(lastLive.raw));
  return sensors.read(sensorsPath());
}

// D4: a crash, freeze or power cut during a fake-capacity check or a benchmark leaves its test files behind
// (hundreds of GB for the capacity check). Remove them whenever the disks are read and no task is running.
function cleanLeftovers(disks) {
  if (task) return;
  for (const f of disksafe.leftoverPaths((disks || []).flatMap(d => d.letters || []))) {
    try { if (fs.existsSync(f.path)) fs.rmSync(f.path, { recursive: f.dir, force: true }); } catch {}
  }
}

// opts.noWake (M3): drives that are asleep are not woken up to read SMART (they come back as { standby: true }).
let helpersAlive = 0;   // T5
function scanDisksOnly(opts = {}) {
  return new Promise((resolve) => {
    const exe = helperPath();
    const useMock = process.env.SMARTDISK_MOCK === '1' || process.platform !== 'win32' || !fs.existsSync(exe);
    const finish = (raw) => {
      const sysL = String(process.env.SystemDrive || 'C:').slice(0, 1).toUpperCase();
      // isSystem: the Windows drive letter is on it (labels in the UI). protected: never erase / fill it (D2, from the
      // helper: Windows, boot partition, page file or smartCheck on the disk; old data falls back to the letter rule).
      raw.disks = raw.disks.map(d => ({ ...d, isSystem: (d.letters || []).some(x => x.toUpperCase().startsWith(sysL)), protected: disksafe.isProtected(d, sysL), summary: evaluate(d) }));
      if (!useMock) cleanLeftovers(raw.disks);
      raw.scannedAt = new Date().toISOString();
      raw.mock = useMock;
      raw.computer = { name: os.hostname(), os: (os.version ? os.version() : os.type()) + ' ' + os.release() };
      resolve(raw);
    };
    if (useMock) {
      return finish(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'helper', 'mock.json'), 'utf8')));
    }
    // J3: one line per disk; a disk that hangs is reported by the helper as { hung: true } after 10 s. If the helper
    // itself is stuck, keep the disks already read instead of showing "no drives".
    // T5: helpers stuck in the kernel stay alive after kill(); do not pile up more of them.
    if (!tasks.canStartHelper(helpersAlive)) return resolve(disksafe.lineCollector().result('timeout'));
    const child = spawn(exe, ['--lines', ...(opts.noWake ? ['--nowake'] : [])], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    helpersAlive++;
    let gone = false;
    const exited = () => { if (!gone) { gone = true; helpersAlive--; } };
    child.once('exit', exited);
    child.once('error', exited);   // could not start: no process left behind
    const parser = disksafe.lineCollector();
    let done = false;
    const end = (why) => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { child.kill(); } catch {}
      const r = parser.result(why);
      if (r.disks.length || !r.error) finish(r); else resolve(r);
    };
    const timer = setTimeout(() => end('timeout'), 60000);
    child.stdout.on('data', (chunk) => { if (parser.push(chunk.toString('utf8'))) end(); });
    child.on('error', (e) => end(String(e.message || e)));
    child.on('close', () => end('helper stopped'));
  });
}

// ---- benchmark / surface scan ----
// One task at a time. The helper streams JSON lines; each is forwarded to the window as 'task:event'.
// Finished results are kept per disk (by serial) so the PDF report can include them.
let task = null;
const testResults = {};   // serial -> { bench, scan }

function diskKey(d) { return d.serial || `${d.model}#${d.sizeBytes || 0}`; }   // M7: model + size, not the port number

// wanted = the disk as the technician sees it on screen: { index, serial, model, sizeBytes }.
// D1: erase / scan / capacity first read the disk list again and only go ahead when the disk at that number is still
// the same disk (Windows renumbers disks when a USB drive is plugged in or removed). The helper checks again itself.
async function startTask(kind, wanted, letter, opts = {}) {
  if (task) return { ok: false, error: 'busy' };
  if (burn || mem) return { ok: false, error: L('请先等烤机或内存测试完成。', 'Wait for the burn-in or memory test to finish first.') };   // burn-in or memory test running: results would be wrong
  const shown = lastScan?.disks?.find(d => d.index === wanted.index);
  if (!shown) return { ok: false, error: 'nodisk' };
  // Old callers without serial / size: compare with the list on screen.
  if (wanted.sizeBytes == null) wanted = { index: shown.index, serial: shown.serial, model: shown.model, sizeBytes: shown.sizeBytes };
  let disk = shown;
  if (kind !== 'bench') {
    const placeholder = { starting: true, kind, cancel: () => { placeholder.called = true; } };
    task = placeholder;
    let fresh;
    try { fresh = await scanDisksOnly(); } finally { if (task === placeholder) task = null; }
    if (placeholder.called) return { ok: false, error: 'canceled' };
    if (task) return { ok: false, error: 'busy' };
    if (fresh.error && !fresh.disks?.length) return { ok: false, error: 'changed' };
    const c = disksafe.checkTask(kind, wanted, fresh.disks, letter);
    if (!c.ok) return { ok: false, error: c.error, reasons: c.reasons };
    disk = c.disk;
  } else {
    const c = disksafe.checkTask(kind, wanted, lastScan.disks, letter);
    if (!c.ok) return { ok: false, error: c.error };
  }
  const key = diskKey(disk);
  const L1 = String(letter || '').slice(0, 1).toUpperCase();
  const args = kind === 'bench' ? ['bench', L1, '1024'] : disksafe.helperArgs(kind, disk, { letter: L1, allowBoot: !!opts.allowBoot });
  const send = (ev) => { if (win && !win.isDestroyed()) win.webContents.send('task:event', { kind, key, ...ev }); };
  const acc = kind === 'bench' ? { letter, results: {}, startedAt: new Date().toISOString() } : { letter: L1, startedAt: new Date().toISOString() };

  const onEvent = (ev) => {
    if (kind === 'bench') {
      if (ev.type === 'result') acc.results[ev.test] = { mbps: ev.mbps, iops: ev.iops, ok: ev.ok, error: ev.error };
    } else if (kind === 'capacity' || kind === 'erase') {
      if (ev.type === 'start') Object.assign(acc, ev, { type: undefined });
      if (ev.type === 'phase') acc.phase = ev.name;
      if (ev.type === 'progress') Object.assign(acc, { phase: ev.phase || acc.phase, pct: ev.pct, done: ev.done, mbps: ev.mbps, bad: ev.bad, errors: ev.errors });
      if (ev.type === 'done') Object.assign(acc, ev, { type: undefined, pct: 100 });
      if (ev.type === 'error') Object.assign(acc, { code: ev.code, reasons: ev.reasons, ...(ev.pct != null ? { pct: ev.pct, done: ev.done, errors: ev.errors } : {}) });
    } else {
      if (ev.type === 'start') { acc.size = ev.size; acc.cells = new Array(ev.cells).fill(-1); }
      if (ev.type === 'progress') {
        Object.assign(acc, { pct: ev.pct, bad: ev.bad, slow: ev.slow, verySlow: ev.verySlow, mbps: ev.mbps, elapsed: ev.elapsed });
        (ev.cells || []).forEach((v, i) => { if (acc.cells) acc.cells[ev.from + i] = v; });
      }
      if (ev.type === 'done') Object.assign(acc, { pct: 100, bad: ev.bad, slow: ev.slow, verySlow: ev.verySlow, seconds: ev.seconds, badLbas: ev.badLbas, badRanges: ev.badRanges, badEstimated: !!ev.badEstimated });
    }
    if (ev.type === 'error') { acc.error = ev.message; if (ev.code) acc.code = ev.code; }
    send(ev);
  };

  const finish = (status) => {
    if (!task) return;
    task = null;
    acc.status = disksafe.finalStatus(kind, status, acc);   // done | canceled | error (erase: error when not complete, D3)
    if (kind === 'erase' && acc.status === 'error' && status === 'done') acc.incomplete = true;
    acc.finishedAt = new Date().toISOString();
    // A killed capacity check leaves its test files behind: remove them.
    if (kind === 'capacity' && status !== 'done' && L1) { try { fs.rmSync(`${L1}:\\smartCheck-capacity-test`, { recursive: true, force: true }); } catch {} }
    // Keep failed / stopped erases too, so a half-erased disk is never shown as fine after the window is reopened (D5).
    if (status === 'done' || (kind === 'scan' && acc.pct > 0) || kind === 'erase') testResults[key] = { ...testResults[key], [kind]: acc };
    send({ type: 'end', status: acc.status, result: acc });
  };

  const exe = helperPath();
  const useMock = lastScan.mock || !fs.existsSync(exe);
  if (useMock) {
    const stop = mockTask(kind, disk, onEvent, (st) => finish(st));
    task = { kind, acc, cancel: () => { stop(); finish('canceled'); } };
    return { ok: true, key };
  }
  // Benchmark: DiskSpd (same engine as CrystalDiskMark) when it is bundled, else the helper's own benchmark.
  const dspd = diskspdPath();
  if (kind === 'bench' && fs.existsSync(dspd)) {
    const run = diskspd.runBench({ exe: dspd, letter, logFile: path.join(process.env.ProgramData || app.getPath('userData'), 'smartDisk', 'bench-log.txt'), onEvent, onEnd: (st) => finish(st) });
    task = { kind, acc, cancel: () => run.cancel() };
    return { ok: true, key };
  }
  const child = spawn(exe, args, { windowsHide: true });
  let buf = '', canceled = false, failed = false;
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line) continue;
      try { const ev = JSON.parse(line); if (ev.type === 'error') failed = true; onEvent(ev); } catch {}
    }
  });
  child.on('close', (code) => finish(canceled ? 'canceled' : failed || code ? 'error' : 'done'));
  child.on('error', (e) => { onEvent({ type: 'error', message: String(e) }); finish('error'); });
  task = { kind, acc, cancel: () => { canceled = true; child.kill(); } };
  return { ok: true, key };
}

// ---- SMART self-test: the drive tests itself, the helper only starts it and reads the status ----
const selfTestStarted = {};   // disk key -> 'short' | 'long' started in this session (for the report)
const mockSelfTest = {};      // demo mode: disk index -> { what, at }

function runHelperJson(args) {
  return new Promise((resolve) => {
    execFile(helperPath(), args, { windowsHide: true, timeout: 30000 }, (err, stdout) => {
      const line = String(stdout || '').trim().split('\n').pop();
      try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, error: String(err?.message || 'no output') }); }
    });
  });
}

async function selfTest(diskIndex, what) {
  const disk = lastScan?.disks?.find(d => d.index === diskIndex);
  if (!disk) return { ok: false, error: 'nodisk' };
  const key = diskKey(disk);
  if (lastScan.mock || !fs.existsSync(helperPath())) {
    const now = Date.now(), m = mockSelfTest[diskIndex];
    if (what === 'short' || what === 'long') { mockSelfTest[diskIndex] = { what, at: now }; selfTestStarted[key] = what; return { ok: true, started: what }; }
    if (what === 'abort') { delete mockSelfTest[diskIndex]; return { ok: true, started: 'abort' }; }
    const len = m ? (m.what === 'short' ? 20000 : 60000) : 0, pct = m ? Math.min(100, Math.round((now - m.at) / len * 100)) : 100;
    const st = { ok: true, kind: disk.nvme ? 'nvme' : 'sata', running: !!m && pct < 100, progress: pct, shortMin: 2, longMin: disk.nvme ? 10 : 240,
      last: m && pct >= 100 ? { type: m.what, result: 'passed', code: 0, hours: disk.summary?.powerOnHours } : undefined };
    if (st.last) testResults[key] = { ...testResults[key], selftest: st.last };
    return st;
  }
  // D1: starting a test re-reads the disk list first; every call also lets the helper check it is the same disk.
  if (what !== 'status') {
    const fresh = await scanDisksOnly();
    const c = disksafe.checkTask('selftest', disk, fresh.disks, null);
    if (!c.ok) return { ok: false, error: c.error };
  }
  // J8: remember the drive's last result before starting, so an old result is never taken as this test's.
  let before = null;
  if (what === 'short' || what === 'long') before = await runHelperJson(disksafe.helperArgs('selftest', disk, { what: 'status' }));
  const r = await runHelperJson(disksafe.helperArgs('selftest', disk, { what }));
  if (r.ok && r.started && what !== 'abort') selfTestStarted[key] = { what, before: JSON.stringify(before?.last ?? null), sawRunning: false };
  if (r.ok && what === 'status' && disksafe.selfTestAccept(selfTestStarted[key], r)) testResults[key] = { ...testResults[key], selftest: r.last };
  return r;
}

// ---- settings: shop info for the report and the customer alert ----
// Stored in %ProgramData%\smartDisk\settings.json so the tray monitor sees them for every Windows user.
// Other shops using smartCheck put their own name and WhatsApp number here (or turn the button off).
const DEFAULT_SETTINGS = {
  shopName: 'PLANET COMPUTER TECHNOLOGY CENTRE',
  shopAddress: 'Batu Gajah, Perak',
  shopContact: 'WhatsApp +60 12-510 5542 · planet@planetctc.com.my',
  technician: '',
  whatsapp: '+60 12-510 5542',
  whatsappOn: '1',
  lang: 'zh',
  remoteCustomer: '',   // PLANET remote alerts: whose PC this is, as shown to the shop
  remoteUrl: '',        // the shop's Cloudflare service; empty = use REMOTE_URL
  smartaccUrl: '',      // smartAcc link; empty = this computer (http://localhost:3000)
  smartaccUser: '',
  smartaccPw: '',       // encrypted with Windows DPAPI (safeStorage), never plain text
  ...limits.defaults(), // f_* feature switches ('1'/'0') and lim_* warning limits, changed in Settings
};
const settingsFile = () => path.join(process.env.ProgramData || app.getPath('userData'), 'smartDisk', 'settings.json');
const oldSettingsFile = () => path.join(app.getPath('userData'), 'settings.json');   // before 0.6.1
const OLD_EMAIL = 'planetctc@gmail.com';
function readSettings() {
  try {
    // M6: a broken settings.json falls back to settings.json.bak (logged), not silently to the defaults.
    let saved = readJson(settingsFile(), null);
    if (!saved) saved = JSON.parse(fs.readFileSync(oldSettingsFile(), 'utf8'));
    const s = { ...DEFAULT_SETTINGS, ...saved };
    // Saved by 0.3.0 with the old shop email: switch to the new one.
    I18N.setLang(s.lang);
    if (s.shopContact.includes(OLD_EMAIL)) s.shopContact = s.shopContact.replace(OLD_EMAIL, 'planet@planetctc.com.my');
    return s;
  } catch { I18N.setLang(DEFAULT_SETTINGS.lang); return { ...DEFAULT_SETTINGS }; }
}
// P2: kept in memory (see core/filecache); callers get a copy they may change.
const settingsCache = fileCache(settingsFile, readSettings);
function loadSettings() {
  const s = settingsCache.get();
  I18N.setLang(s.lang);
  return { ...s };
}
function saveSettings(s) {
  const clean = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) clean[k] = String(s[k] ?? '').slice(0, k === 'smartaccPw' ? 2000 : 200);
  writeJsonSafe(settingsFile(), clean, 2);
  settingsCache.set({ ...DEFAULT_SETTINGS, ...clean });
  I18N.setLang(clean.lang);
  return clean;
}

// ---- smartAcc link: free when smartAcc is on this computer, otherwise PLANET licence only ----
function encryptPw(pw) {
  try { if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(pw).toString('base64'); } catch {}
  return '';
}
function decryptPw(v) {
  try { if (String(v).startsWith('enc:')) return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64')); } catch {}
  return '';
}
function smartaccLogin() {
  const st = loadSettings();
  return { url: st.smartaccUrl || smartacc.DEFAULT_URL, username: st.smartaccUser, password: decryptPw(st.smartaccPw) };
}
async function smartaccState() {
  const { url } = smartaccLogin();
  const h = await smartacc.detect(url);
  const licensed = license.status(licenseFile()).licensed;
  return { url, found: h.ok, version: h.version, users: h.users || 0, local: smartacc.isLocal(url), licensed, unlocked: h.ok && (smartacc.isLocal(url) || licensed) };
}

// ---- PDF report ----
async function makeReport(form) {
  // J7: re-read the drives so pending sectors found during a two-hour scan / self-test / burn-in are in the report.
  // Hardware and sensors stay from the last full scan. If reading fails, the old data is used and the report says when it is from.
  let scan;
  if (!lastScan) scan = await scanDisks();
  else {
    const fresh = await scanDisksOnly();
    if (fresh.disks?.length && !fresh.partial && !fresh.error) { fresh.system = lastScan.system; lastScan = fresh; scan = fresh; }
    else scan = { ...lastScan, staleDisks: true };
  }
  const settings = saveSettings({ ...loadSettings(), technician: form.technician });
  const payload = {
    scan, settings, tests: testResults, history: history.load(historyFile()), version: app.getVersion(), lang: settings.lang,
    customer: String(form.customer || '').slice(0, 120),
    orderNo: String(form.orderNo || '').slice(0, 60),
    technician: settings.technician,
    note: String(form.note || '').slice(0, 1000),
    printedAt: new Date().toISOString(),
  };

  const stamp = new Date().toISOString().slice(0, 10);
  const safe = (payload.orderNo || stamp).replace(/[\\/:*?"<>|]/g, '_');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: L('保存检测报告', 'Save inspection report'),
    defaultPath: path.join(app.getPath('documents'), `smartCheck-${L('检测报告', 'Report')}-${safe}.pdf`),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };

  const pdfWin = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
  try {
    await pdfWin.loadFile(path.join(__dirname, 'renderer', 'report.html'));
    await pdfWin.webContents.executeJavaScript(`window.renderReport(${JSON.stringify(payload)}); true`);
    const pdf = await pdfWin.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { marginType: 'none' } });
    fs.writeFileSync(filePath, pdf);
  } finally {
    pdfWin.destroy();
  }
  shell.openPath(filePath);
  let sa = null;
  if (form.toSmartAcc) {
    const serials = (scan.disks || []).map(d => d.serial).filter(Boolean);
    sa = (await smartaccState()).unlocked
      ? await smartacc.sendReport({ ...smartaccLogin(), pdf: fs.readFileSync(filePath), name: path.basename(filePath), serials }).catch(e => ({ ok: false, error: 'server', msg: e.message }))
      : { ok: false, error: 'locked' };
  }
  return { ok: true, filePath, smartacc: sa };
}

function createWindow() {
  if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); return; }
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 860, minHeight: 580,
    title: 'smartCheck',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // D5: closing the window used to kill a running erase on the spot (half-erased disk, or an NVMe format cut off).
  win.on('close', (e) => { if (!confirmStopTask(win)) e.preventDefault(); });
  win.on('closed', () => {
    win = null;
    liveWanted = false; liveStop();
    // Nobody can see or stop them any more: stop the burn-in and the memory test instead of loading the PC unseen.
    if (burn) burnFinish('canceled');
    if (mem) mem.stop();
  });
}

// D5: true = nothing important is running, or the technician chose to stop it (it is stopped here).
function confirmStopTask(parent) {
  const what = disksafe.closeAction(task);
  if (what === 'ok') return true;
  const box = (o) => (parent && !parent.isDestroyed() ? dialog.showMessageBoxSync(parent, o) : dialog.showMessageBoxSync(o));
  if (what === 'block') {
    box({ type: 'warning', buttons: [L('知道了', 'OK')], title: 'smartCheck',
      message: L('NVMe 硬盘正在格式化，现在不能关闭。', 'The NVMe drive is being formatted. smartCheck cannot close now.'),
      detail: L('中途停止可能让硬盘停在格式化未完成的状态。通常几秒到几分钟就好，请等完成再关闭。', 'Stopping halfway can leave the drive unusable until it is formatted again. It usually takes seconds to minutes; wait until it finishes.') });
    return false;
  }
  const erase = task.kind === 'erase';
  const r = box({ type: 'warning', buttons: [L('继续', 'Keep going'), L('停止并关闭', 'Stop and close')], defaultId: 0, cancelId: 0, title: 'smartCheck',
    message: erase ? L('正在擦除硬盘，确定要停止吗？', 'A drive is being erased. Stop it?') : L('正在做容量检测，确定要停止吗？', 'A capacity check is running. Stop it?'),
    detail: erase ? L(`已擦除 ${Math.floor(task.acc?.pct || 0)}%。现在停止，硬盘只擦了一部分，资料没有清干净。`, `${Math.floor(task.acc?.pct || 0)}% erased. If you stop now, the drive is only partly erased and data is still on it.`)
      : L('停止后会删除已经写入的测试文件。', 'The test files written so far will be deleted.') });
  if (r !== 1) return false;
  if (task) { task.stopping = true; task.cancel(); }
  return true;
}
// Anything running that an update restart or a quit would break (the updater waits for it).
function isBusy() { return !!(task || burn || mem); }

// ---- background monitor (tray) ----
// Started at logon by a scheduled task ("smartDisk Monitor", runs elevated for any user) with --monitor.
// Compares each check with the baseline recorded when the disk was first seen and alerts the customer only.
const MONITOR_TASK = 'smartDisk Monitor';   // internal name kept from before the rename, so existing tasks are reused
const CHECK_EVERY_MS = 15 * 60 * 1000;
const monitorMode = process.argv.includes('--monitor');
let tray = null;
let alertWin = null;
let pendingAlerts = [];

const monitorFile = () => path.join(process.env.ProgramData || app.getPath('userData'), 'smartDisk', 'monitor.json');
// S4: the licence key and the device secret live in an admin-only folder (moved there from older versions).
const dataDir = () => path.join(process.env.ProgramData || app.getPath('userData'), 'smartDisk');
function privateFile(name) {
  const dir = path.join(dataDir(), 'private');
  secure.adminOnlyDir(dir);
  return secure.moveIn(path.join(dataDir(), name), path.join(dir, name));
}
const licenseFile = () => privateFile('license.key');
const deviceFile = () => privateFile('device.json');
const historyFile = () => path.join(process.env.ProgramData || app.getPath('userData'), 'smartDisk', 'history.json');
// M6: written safely and read with a backup, so a power cut cannot turn monitoring back on or wipe the baselines.
function loadMonitor() { const m = readJson(monitorFile(), null); return m && typeof m === 'object' ? m : { enabled: true, disks: {} }; }
function saveMonitor(m) { writeJsonSafe(monitorFile(), m, 2); }

// Record a baseline for disks seen for the first time (also from normal scans, so the shop's own check sets it).
// R4: the window's scans and the background checks take turns with monitor.json (load, check, save, send), so one
// cannot overwrite the other's alerts or baselines, and the same change is not turned into two alerts.
let monitorQueue = Promise.resolve();
function withMonitorLock(fn) {
  const run = monitorQueue.then(fn, fn);
  monitorQueue = run.catch(() => {});
  return run;
}

function updateMonitor(scan, notify) {
  if (!scan || scan.mock) return;
  return withMonitorLock(async () => {
    history.record(historyFile(), scan);
    const m = loadMonitor();
    scan = monitor.resolveStandby({ disks: m.disks || {} }, scan);
    const { state, alerts } = monitor.check({ disks: m.disks || {}, outbox: m.outbox }, scan, Date.now(), limits.limitsOf(loadSettings()));
    saveMonitor({ ...m, disks: state.disks, outbox: state.outbox });
    const shown = alerts.filter(a => !a.repeat);
    if (notify && shown.length) showAlerts(shown, scan);
    await sendAlerts(scan, alerts);
  }).catch(() => {});
}

// M2: alerts wait in monitor.json (outbox) until the shop's service has answered ok. Without a licence there is no
// shop to send to, so they are dropped straight away (the customer already saw them on screen).
// M3: a drive that was left asleep is sent with its last full reading (from this monitor session) when there is one.
const lastAwake = {};
function withLastReadings(scan) {
  if (!scan?.disks) return scan;
  for (const d of scan.disks) if (d.smartOk && !d.standby) lastAwake[diskKey(d)] = d;
  if (!scan.disks.some(d => d.standby)) return scan;
  return { ...scan, disks: scan.disks.map(d => d.standby && lastAwake[diskKey(d)] ? { ...lastAwake[diskKey(d)], standby: true, letters: d.letters } : d) };
}

async function sendAlerts(scan, alerts) {
  const r = await remoteSend(withLastReadings(scan), alerts);
  const ids = alerts.map(a => a.id).filter(Boolean);
  // R3: only when the shop has them, or there is no shop to send to. Not when nothing could be sent this time.
  if (ids.length && (r.ok && !r.skipped || ['nolicense', 'nourl', 'nokey'].includes(r.skipped))) saveMonitor(monitor.delivered(loadMonitor(), ids));
  return r;
}

// ---- PLANET remote alerts (licensed PCs only) ----
const REMOTE_URL = 'https://smartdisk-remote.planetctc.workers.dev';   // the shop's Cloudflare service (deployed 2026-11-26)
const remoteUrl = () => (loadSettings().remoteUrl || REMOTE_URL).trim();
let remoteLast = null;
async function remoteSend(scan, alerts, force) {
  try {
    if (!scan || scan.mock) return { ok: false, skipped: 'mock' };
    if (!license.status(licenseFile()).licensed) return { ok: false, skipped: 'nolicense' };
    if (!remoteUrl()) return { ok: false, skipped: 'nourl' };
    let key = ''; try { key = fs.readFileSync(licenseFile(), 'utf8').trim(); } catch {}
    const r = await remote.send({ url: remoteUrl(), key, machine: license.machineId(), customer: loadSettings().remoteCustomer, version: app.getVersion(), deviceFile: deviceFile(), scan, alerts, force });
    if (!r.skipped) remoteLast = { ...r, at: new Date().toISOString() };
    return r;
  } catch (e) { return { ok: false, error: e.message }; }   // not delivered: the alerts stay in the outbox
}

function xmlEsc(v) { return String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// The user smartCheck runs as (fallback when the signed-in account cannot be read). The task runs for the signed-in
// user with highest privileges, so the elevated (requireAdministrator) exe starts at logon without a UAC prompt.
// A "Users" group task cannot elevate.
function taskUser() {
  const u = process.env.USERNAME || os.userInfo().username;
  return process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${u}` : u;
}

// M4: the user the existing logon task starts for ('' = no task, null = could not tell).
const PS_UTF8 = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ';
function runPs(script, timeout = 20000) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_UTF8 + script], { windowsHide: true, encoding: 'utf8', timeout },
      (err, out) => resolve(err ? null : String(out).trim()));
  });
}
async function queryTaskUser() {
  if (process.platform !== 'win32') return null;
  const out = await runPs(`$t=Get-ScheduledTask -TaskName '${MONITOR_TASK}' -ErrorAction SilentlyContinue; ` +
    "if (-not $t) { 'none:' } else { $u=$t.Principal.UserId; " +
    "if ($u -match '^S-1-') { try { $u=(New-Object System.Security.Principal.SecurityIdentifier($u)).Translate([System.Security.Principal.NTAccount]).Value } catch {} }; 'user:' + $u }");
  if (out && out.startsWith('none:')) return '';
  if (out && out.startsWith('user:') && out.length > 5) return out.slice(5);
  // R10: PowerShell blocked by policy or too slow: ask schtasks instead.
  return new Promise((resolve) => {
    // T7: schtasks writes in the console code page (CP936 on Chinese Windows): switch it to UTF-8 first.
    const [file, args, o] = tasks.schtasksQuery(MONITOR_TASK);
    execFile(file, args, o, (err, xml) => {
      if (err) return resolve(tasks.taskMissing(String(err.message) + String(xml || '')) ? '' : null);
      resolve(tasks.taskUserFromXml(xml));
    });
  });
}

// M4 / R9: who is signed in to this Windows session (not the admin account typed into the UAC prompt): the owner of
// explorer.exe in our session, which also works over Remote Desktop (Win32_ComputerSystem.UserName is empty there).
// admin: true / false only when sure; null when the account could get admin rights through a group (no warning then).
function signedInUser() {
  if (process.platform !== 'win32') return Promise.resolve({ user: '', admin: null });
  const ps = "$s=(Get-Process -Id $PID).SessionId; $u=$null; " +
    "$p=Get-CimInstance Win32_Process -Filter \"Name='explorer.exe'\" | Where-Object { $_.SessionId -eq $s } | Select-Object -First 1; " +
    "if ($p) { $o=Invoke-CimMethod -InputObject $p -MethodName GetOwner; if ($o.User) { $u = if ($o.Domain) { $o.Domain + '\\' + $o.User } else { $o.User } } }; " +
    "if (-not $u) { $u=(Get-CimInstance Win32_ComputerSystem).UserName }; $a=$null; " +
    "try { $sid=(New-Object System.Security.Principal.NTAccount($u)).Translate([System.Security.Principal.SecurityIdentifier]).Value; " +
    "$m=@(Get-LocalGroupMember -SID S-1-5-32-544 -ErrorAction Stop); " +
    "if (@($m | Where-Object { $_.SID.Value -eq $sid }).Count) { $a=$true } elseif (-not @($m | Where-Object { $_.ObjectClass -eq 'Group' }).Count) { $a=$false } } catch {}; " +
    "[pscustomobject]@{user=$u; admin=$a} | ConvertTo-Json -Compress";
  return runPs(ps).then((out) => {
    try { const j = JSON.parse(out); return { user: j.user || '', admin: typeof j.admin === 'boolean' ? j.admin : null }; }
    catch { return { user: '', admin: null }; }
  });
}

function sameUser(a, b) {
  const x = String(a || '').toLowerCase(), y = String(b || '').toLowerCase();
  if (x === y) return true;
  if (/^s-1-/.test(x) || /^s-1-/.test(y)) return false;
  return x.split('\\').pop() === y.split('\\').pop();   // "PC\nick" and "nick"
}

// Create or remove the logon task. Only for the installed app on Windows; the app itself runs elevated.
// opts.keepUser (M4, at start-up): when the task already starts for another user, leave it alone. The technician
// may have opened smartCheck with an admin account in the UAC prompt; the task must stay with the customer.
async function setMonitorTask(enabled, opts = {}) {
  if (!app.isPackaged || process.platform !== 'win32') return false;
  // M4: the account signed in to Windows, not the one typed into the UAC prompt to open smartCheck.
  const user = enabled ? (await signedInUser()).user || taskUser() : '';
  if (enabled && opts.keepUser) {
    const cur = await queryTaskUser();
    if (cur && !sameUser(cur, user)) return false;   // R10: could not tell (null): create it as before
  }
  return new Promise((resolve) => {
    if (!enabled) return execFile('schtasks.exe', ['/Delete', '/TN', MONITOR_TASK, '/F'], { windowsHide: true }, () => resolve(true));
    const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Author>PLANET COMPUTER TECHNOLOGY CENTRE</Author><Description>smartCheck 硬盘健康监控</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xmlEsc(user)}</UserId><Delay>PT1M</Delay></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${xmlEsc(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEsc(process.execPath)}</Command><Arguments>--monitor</Arguments></Exec></Actions>
</Task>`;
    const file = path.join(os.tmpdir(), 'smartdisk-monitor-task.xml');
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]));
    execFile('schtasks.exe', ['/Create', '/TN', MONITOR_TASK, '/XML', file, '/F'], { windowsHide: true }, (err) => {
      try { fs.unlinkSync(file); } catch {}
      resolve(!err);
    });
  });
}

// Settings (Save / the "start it when ... signs in" button): say so when Windows refuses the task. Without it the
// background monitor does not start at sign-in, and nobody would notice.
async function createTaskOrWarn() {
  const ok = await setMonitorTask(true);
  if (ok || !app.isPackaged || process.platform !== 'win32') return ok;
  const o = { type: 'warning', title: 'smartCheck',
    message: L('背景监控任务设置失败，Windows 没有接受。', 'The background monitor task could not be set up: Windows did not accept it.'),
    detail: L('Windows 登录时，背景监控可能不会自动启动。可能是杀毒软件挡住了，或者「任务计划程序」服务被关掉。处理好后，到设置里再试一次。',
      'The background monitor may not start at sign-in. Antivirus software may have blocked it, or the Task Scheduler service may be off. Fix that, then try again in Settings.') };
  if (win && !win.isDestroyed()) dialog.showMessageBox(win, o); else dialog.showMessageBox(o);
  return false;
}

// Digits for wa.me, or '' when the shop turned the button off or left the number empty.
function whatsappNumber() {
  const st = loadSettings();
  if (st.whatsappOn !== '1') return '';
  const digits = String(st.whatsapp || '').replace(/\D/g, '');
  return digits.length >= 8 ? digits : '';
}

function showAlerts(alerts, scan) {
  pendingAlerts = alerts.map(a => ({ ...a, pc: scan.computer?.name || os.hostname() }));
  const first = pendingAlerts[0];
  if (Notification.isSupported()) {
    const n = new Notification({
      title: first.pcHot ? L('smartCheck 电脑温度提醒', 'smartCheck temperature alert') : L('smartCheck 硬盘提醒', 'smartCheck drive alert'),
      body: `${first.model}${first.letters.length ? ' (' + first.letters.join(' ') + ')' : ''}: ${first.text[0]}`,
      icon: path.join(__dirname, 'icon.png'),
    });
    n.on('click', openAlertWindow);
    n.show();
  }
  openAlertWindow();
}

function openAlertWindow() {
  if (!pendingAlerts.length) return;
  if (alertWin && !alertWin.isDestroyed()) { alertWin.webContents.send('alert:data', alertPayload()); alertWin.show(); alertWin.focus(); return; }
  alertWin = new BrowserWindow({
    width: 480, height: 440, resizable: false, minimizable: false, maximizable: false, alwaysOnTop: true,
    title: L('smartCheck 硬盘提醒', 'smartCheck drive alert'), icon: path.join(__dirname, 'icon.png'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  alertWin.loadFile(path.join(__dirname, 'renderer', 'alert.html'));
  alertWin.on('closed', () => { alertWin = null; });
}

function alertPayload() {
  const st = loadSettings();
  return { alerts: pendingAlerts, shopName: st.shopName, shopContact: st.shopContact, whatsapp: !!whatsappNumber(), lang: st.lang };
}

function alertAction(action) {
  if (action === 'whatsapp' && whatsappNumber()) {
    const a = pendingAlerts;
    const shop = loadSettings().shopName || '';
    const what = a.every(x => x.pcHot) ? L('电脑温度过高', 'my PC is overheating') : L('硬盘有问题', 'a problem with my drive');
    const lines = [L(`你好${shop ? ' ' + shop : ''}，smartCheck 提醒我的${what}：`, `Hi${shop ? ' ' + shop : ''}, smartCheck warned me about ${what}:`),
      ...a.map(x => `- ${x.model}${x.letters.length ? ' (' + x.letters.join(' ') + ')' : ''}: ${x.text.join(L('；', '; '))}`),
      `${L('电脑', 'PC')}: ${a[0]?.pc || os.hostname()}`];
    shell.openExternal(`https://wa.me/${whatsappNumber()}?text=${encodeURIComponent(lines.join('\n'))}`);
  } else if (action === 'open') {
    createWindow();
  }
  if (action !== 'whatsapp' && alertWin && !alertWin.isDestroyed()) alertWin.close();
}

// M5: one check at a time (the tray "Check now" can be clicked while the timer check runs).
let checking = false;
const WAKE_READ_MS = 24 * 3600 * 1000;   // M3: sleeping drives are still read (woken up) once a day
async function monitorCheck(manual) {
  if (checking) return;
  checking = true;
  try { await withMonitorLock(() => monitorCheckOnce(manual)); } finally { checking = false; }
}

async function monitorCheckOnce(manual) {
  if (loadMonitor().enabled === false) return;   // turned off in Settings
  // M3: do not spin up sleeping hard drives every 15 minutes; a full read once a day, and when asked from the tray.
  const wake = manual || Date.now() - (loadMonitor().lastWakeRead || 0) >= WAKE_READ_MS;
  let scan = await scanDisksOnly({ noWake: !wake });
  // CPU / GPU / board temperatures are read before monitor.json is loaded (R4: no wait between load and save).
  const st = loadSettings(), lim = limits.limitsOf(st);
  let sens = [], sensOn = false;
  if (limits.featureOn(st, 'sensors') && !burn) {   // not during a burn-in: the test makes the PC hot on purpose
    sensOn = true;
    try { sens = ((await readSensors()) || []).map(x => ({ ...x, level: sensorLevel(x, lim) })); } catch {}
  }
  const m = loadMonitor();
  // M1 / R1: no drives at all. The helper timed out without printing a single drive (a failing drive can hang every
  // disk query): after two checks in a row every settled drive is "not responding". Not elevated, the helper missing
  // or crashing: nothing can be said, no alert.
  if (!scan.disks?.length) {
    const timedOut = scan.partial && scan.error === 'timeout';
    if (!timedOut && (scan.error || scan.elevated === false || !Array.isArray(scan.disks))) return;
    if (timedOut) scan = { ...scan, disks: [], stuck: true, computer: { name: os.hostname(), os: (os.version ? os.version() : os.type()) + ' ' + os.release() } };
  }
  if (!scan.stuck) history.record(historyFile(), scan);
  if (wake) m.lastWakeRead = Date.now();
  scan = monitor.resolveStandby({ disks: m.disks || {} }, scan);
  const { state, alerts } = monitor.check({ disks: m.disks || {}, outbox: m.outbox }, scan, Date.now(), lim);
  // CPU / GPU / board temperatures too (the shop sets the limits in Settings → 警告门槛).
  let sensState = m.sensors || {}, sensAlerts = [];
  if (sensOn) ({ state: sensState, alerts: sensAlerts } = monitor.checkSensors(sensState, sens, Date.now(), lim));
  saveMonitor({ ...m, disks: state.disks, outbox: state.outbox, sensors: sensState });
  await sendAlerts(scan, alerts);
  const all = [...alerts.filter(a => !a.repeat), ...sensAlerts];   // M2: resent alerts were already shown
  if (all.length) showAlerts(all, scan);
  else if (manual) {
    const temps = ['cpu', 'gpu'].map(g => sens.filter(x => x.group === g && x.kind === 'temp').sort((a, b) => b.value - a.value)[0]).filter(Boolean).map(x => `${x.name}：${x.value} °C`);
    const worst = [...scan.disks.filter(d => d.summary?.health != null).map(d => `${d.model}：${d.summary.health}%`), ...temps].join('\n');
    dialog.showMessageBox({ type: 'info', title: 'smartCheck', message: L('硬盘状况和安装时一样，没有新问题。', 'No new problems since the drives were first checked.'), detail: worst });
  }
  updateTrayTip(scan);
}

function updateTrayTip(scan) {
  if (!tray) return;
  const parts = (scan?.disks || []).filter(d => d.summary?.health != null).map(d => `${(d.letters || []).join(' ') || d.model.slice(0, 16)} ${d.summary.health}%`);
  tray.setToolTip(`${L('smartCheck 硬盘监控', 'smartCheck drive monitor')}\n${parts.join('\n')}`.slice(0, 127));
}

function refreshTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: L('打开 smartCheck', 'Open smartCheck'), click: () => createWindow() },
    { label: L('立即检查', 'Check now'), click: () => monitorCheck(true) },
    ...(whatsappNumber() ? [{ label: L('WhatsApp 联系我们', 'Contact us on WhatsApp'), click: () => shell.openExternal(`https://wa.me/${whatsappNumber()}`) }] : []),
    { type: 'separator' },
    { label: L('以目前状态为基准', 'Use current state as baseline'), click: async () => {
      const r = await dialog.showMessageBox({ type: 'question', buttons: [L('确定', 'OK'), L('取消', 'Cancel')], cancelId: 1, title: 'smartCheck',
        message: L('把目前的硬盘状态设为新的基准？', 'Make the current drive state the new baseline?'),
        detail: L('之后只会在比目前更差时才提醒。一般只在换硬盘或维修后使用。', 'Alerts will only come when things get worse than now. Use this after replacing or repairing a drive.') });
      if (r.response !== 0) return;
      // T8: under the monitor lock, so a background check running at the same time cannot overwrite it (or be overwritten).
      await withMonitorLock(async () => {
        const scan = await scanDisksOnly();
        const m = loadMonitor();
        saveMonitor({ ...m, disks: monitor.rebase(m, scan).disks });
      });
    } },
    { label: L('退出监控', 'Quit monitor'), click: async () => {
      const r = await dialog.showMessageBox({ type: 'question', buttons: [L('只是这次', 'Just this time'), L('以后都不要监控', 'Turn monitoring off'), L('取消', 'Cancel')], cancelId: 2, title: 'smartCheck',
        message: L('退出硬盘监控？', 'Quit the drive monitor?'), detail: L('选「只是这次」，下次开机还会自动监控。', 'With "Just this time", monitoring starts again at the next sign-in.') });
      if (r.response === 2) return;
      if (r.response === 1) { saveMonitor({ ...loadMonitor(), enabled: false }); await setMonitorTask(false); }
      app.quit();
    } },
  ]);
  tray.setContextMenu(menu);
}

// M5: the timers are kept so turning the monitor off and on again does not start a second set.
let monitorTimers = [];
function stopMonitorTimers() {
  for (const t of monitorTimers) { clearTimeout(t); clearInterval(t); }
  monitorTimers = [];
}

function startMonitor(fromApp) {
  if (tray) return;
  stopMonitorTimers();
  const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.setToolTip(L('smartCheck 硬盘监控', 'smartCheck drive monitor'));
  refreshTrayMenu();
  tray.on('double-click', () => createWindow());
  tray.on('click', () => createWindow());
  // Closing the main window leaves the monitor running, so say once where it went.
  if (fromApp) {
    try {
      tray.displayBalloon({ iconType: 'info', title: L('smartCheck 硬盘监控', 'smartCheck drive monitor'),
        content: L('smartCheck 会在右下角继续监控硬盘，有问题会提醒。右键图标可以退出。', 'smartCheck keeps watching the drives from here and will warn you of problems. Right-click the icon to quit.') });
    } catch {}
  }
  monitorTimers.push(setTimeout(() => monitorCheck(false), 2 * 60 * 1000), setInterval(() => monitorCheck(false), CHECK_EVERY_MS));
  // Installed copies on customer PCs update themselves quietly; the new version installs when Windows restarts.
  // Settings → 自动更新 off: no quiet downloads; the shop can still click 检查更新.
  const autoUpd = () => { if (limits.featureOn(loadSettings(), 'autoupdate')) checkUpdateSilent(); };
  monitorTimers.push(setTimeout(autoUpd, 10 * 60 * 1000), setInterval(autoUpd, 24 * 3600 * 1000));
}

ipcMain.handle('disks:scan', async () => { const r = await scanDisks(); updateMonitor(r, false); return r; });
ipcMain.handle('alert:get', () => alertPayload());
ipcMain.handle('monitor:get', () => loadMonitor());
// M4: Settings shows who the background monitor starts for, and warns when the signed-in account cannot run it.
ipcMain.handle('monitor:taskInfo', async () => {
  const [task, who] = await Promise.all([queryTaskUser(), signedInUser()]);
  return { task, user: who.user, admin: who.admin };
});
// T6: Settings > "改成这个账号": the background monitor starts for the account signed in now.
ipcMain.handle('monitor:retarget', async () => { const ok = await createTaskOrWarn(); return { ok, task: await queryTaskUser() }; });
ipcMain.handle('history:get', () => history.load(historyFile()));
ipcMain.handle('license:get', () => ({ ...license.status(licenseFile()), remoteUrl: remoteUrl(), builtInUrl: !!REMOTE_URL, last: remoteLast }));
ipcMain.handle('license:set', (_e, key) => {
  const r = license.activate(licenseFile(), String(key || ''));
  return r.ok ? { ok: true, status: license.status(licenseFile()) } : { ok: false, why: r.why };
});
ipcMain.handle('remote:test', async () => remoteSend(lastScan || await scanDisksOnly(), [], true));
ipcMain.handle('alert:action', (_e, a) => alertAction(String(a)));
ipcMain.handle('app:version', () => app.getVersion());
// S5: the smartAcc password is encrypted for the Windows user who saved it (DPAPI). Under another user it cannot be
// read; Settings then asks to type it again instead of smartAcc later saying "wrong password".
const pwState = (v) => !v ? '' : decryptPw(v) ? 'ok' : 'other-user';
ipcMain.handle('settings:get', () => { const s = loadSettings(); return { ...s, smartaccPw: s.smartaccPw ? '1' : '', smartaccPwState: pwState(s.smartaccPw), monitorOn: loadMonitor().enabled !== false ? '1' : '' }; });
ipcMain.handle('settings:save', (_e, v) => {
  v = { ...(v || {}) };
  // The smartAcc password arrives in plain text only when it was typed; store it encrypted, keep the old one otherwise.
  if ('smartaccPw' in v) v.smartaccPw = v.smartaccPw ? encryptPw(v.smartaccPw) : loadSettings().smartaccPw;
  // Background monitor switch lives in monitor.json (the tray reads it) and the logon task.
  if ('monitorOn' in v) {
    const on = v.monitorOn === '1';
    const was = loadMonitor().enabled !== false;
    if (on !== was) saveMonitor({ ...loadMonitor(), enabled: on });
    // T6: the logon task is only (re)created when the monitor was just turned on or the task went missing; not on every
    // save (that moved it to whoever was signed in). Settings has a button to move it to the signed-in account.
    (async () => {
      const what = tasks.saveTouchesTask({ on, was, task: on && was ? await queryTaskUser() : undefined });
      if (what === 'create') await createTaskOrWarn(); else if (what === 'delete') await setMonitorTask(false);
    })().catch(() => {});
    if (!on) { stopMonitorTimers(); if (tray) { tray.destroy(); tray = null; } }
    delete v.monitorOn;
  }
  const r = saveSettings({ ...loadSettings(), ...v }); refreshTrayMenu(); return { ...r, smartaccPw: r.smartaccPw ? '1' : '' };
});
ipcMain.handle('smartacc:state', () => smartaccState());
ipcMain.handle('sensors:install', async () => {
  const r = await dialog.showMessageBox(win, { type: 'question', buttons: [L('安装', 'Install'), L('取消', 'Cancel')], cancelId: 1, title: 'smartCheck',
    message: L('安装 PawnIO 传感器驱动？', 'Install the PawnIO sensor driver?'),
    detail: L('读取 CPU 温度、主板风扇和电压需要这个驱动。会从 PawnIO 官方 GitHub 下载有数字签名的安装程序，装好后以后都不用再装。',
      'Reading CPU temperatures, board fans and voltages needs this driver. The signed installer is downloaded from PawnIO\'s official GitHub; it is installed once.') });
  if (r.response !== 0) return { ok: false, canceled: true };
  return sensors.installPawnIO(path.join(dataDir(), 'tmp'));
});
// ---- live sensors on the hardware page ----
// While the hardware page (or the temperature step) is open, smartdisk-sensors.exe --watch reads every 2 s and the
// values go to the window. During a burn-in the burn-in's own watcher feeds this too, so only one reader runs.
let liveWanted = false, liveProc = null, liveMockT = null;
function liveSend(raw) {
  lastLive = { raw, t: Date.now() };
  if (!liveWanted || !win || win.isDestroyed()) return;
  const lim = limits.limitsOf(loadSettings());
  win.webContents.send('sensors:live', sensors.toSensors(raw).map(x => ({ ...x, level: sensorLevel(x, lim) })));
}
function liveStop() {
  clearInterval(liveMockT); liveMockT = null;
  const p = liveProc; liveProc = null;
  if (p) { try { p.stdin.end(); } catch {} setTimeout(() => { try { p.kill(); } catch {} }, 1500); }
}
function liveStart() {
  if (liveProc || liveMockT || burn || !limits.featureOn(loadSettings(), 'sensors')) return;
  if (process.env.SMARTDISK_MOCK === '1') {   // demo values that move a little
    const j = v => Math.round((v + (Math.random() - 0.5) * v * 0.08) * 10) / 10;
    const tick = () => liveSend([
      { hw: 'Cpu', part: 'Intel Core i5-14400F', type: 'Temperature', name: 'CPU Package', value: j(44) },
      { hw: 'Cpu', part: 'Intel Core i5-14400F', type: 'Power', name: 'CPU Package', value: j(12) },
      { hw: 'Cpu', part: 'Intel Core i5-14400F', type: 'Load', name: 'CPU Total', value: j(6) },
      { hw: 'GpuNvidia', part: 'NVIDIA GeForce RTX 4060', type: 'Temperature', name: 'GPU Core', value: j(38) },
      { hw: 'SuperIO', part: 'Nuvoton NCT6798D', type: 'Fan', name: 'Fan #1', value: Math.round(j(1050)) },
      { hw: 'SuperIO', part: 'Nuvoton NCT6798D', type: 'Temperature', name: 'System', value: j(33) },
    ]);
    tick(); liveMockT = setInterval(tick, 2000);
    return;
  }
  const exe = sensorsPath();
  if (process.platform !== 'win32' || !fs.existsSync(exe)) return;
  try {
    const p = liveProc = spawn(exe, ['--watch', '2000'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    p.stdout.on('data', d => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        try { const j = JSON.parse(line); if (j.ok) liveSend(j.sensors || []); } catch {}
      }
    });
    p.on('error', () => {});
    p.on('exit', () => { if (liveProc === p) liveProc = null; });
  } catch { liveProc = null; }
}
// P1: Settings > "重新读取硬件资料" (after swapping a part or a Windows activation while smartCheck stays open).
ipcMain.handle('sysinfo:refresh', () => { forgetSystemInfo(); return true; });   // the window scans again next
ipcMain.handle('sensors:live', (_e, on) => { liveWanted = !!on; if (liveWanted) liveStart(); else liveStop(); return true; });
ipcMain.handle('report:make', (_e, form) => makeReport(form || {}));
ipcMain.handle('task:start', (_e, a) => startTask(['bench', 'capacity', 'erase'].includes(a?.kind) ? a.kind : 'scan',
  { index: Number(a?.disk), serial: a?.serial == null ? undefined : String(a.serial), model: a?.model == null ? undefined : String(a.model), sizeBytes: a?.sizeBytes == null ? undefined : Number(a.sizeBytes) },
  a?.letter, { allowBoot: a?.allowBoot === true }));
ipcMain.handle('task:cancel', () => { if (task) task.cancel(); return true; });

// ---- burn-in test (烤机) ----
// CPU load in worker threads, GPU load in a WebGL window, sensors every 2 s from smartdisk-sensors.exe --watch.
// Progress is written to %ProgramData%\smartDisk\burnin.json while it runs, so if Windows freezes, restarts or loses
// power the next start finds a "running" test and reports it as interrupted.
const burnFile = () => path.join(process.env.ProgramData || app.getPath('userData'), 'smartDisk', 'burnin.json');
let burn = null;
function burnSave(run) { writeJsonSafe(burnFile(), run); }
function burnSend(ev) { if (win && !win.isDestroyed()) win.webContents.send('burn:event', ev); }
function burnPublic(run) { return run && { ...run, samples: burnin.thin(run.samples || []) }; }

// A test that was still "running" when smartCheck last stopped: the PC froze, restarted or lost power.
function burnRecover() {
  try {
    const run = readJson(burnFile(), null);
    if (!run) return;
    if (run.status === 'running') {
      run.status = 'interrupted'; run.finishedAt = run.samples?.[run.samples.length - 1]?.t ? new Date(run.samples[run.samples.length - 1].t).toISOString() : run.startedAt;
      run.result = burnin.evaluate(run, limits.limitsOf(loadSettings()));
      burnSave(run);
    }
    if (run.status && run.status !== 'running') testResults.pc = { ...testResults.pc, burn: run };
  } catch {}
}

function burnStart(opts = {}) {
  if (burn) return { ok: false, error: 'busy' };
  if (task) return { ok: false, error: 'task' };
  if (mem) return { ok: false, error: 'mem' };
  const minutes = Math.max(1, Math.min(60, Math.round(Number(opts.minutes) || 10)));
  const run = { status: 'running', startedAt: new Date().toISOString(), minutes, cpu: opts.cpu !== false || !opts.gpu, gpu: !!opts.gpu, level: opts.level === 'std' ? 'std' : 'high', samples: [], threads: 0 };
  const mock = process.env.SMARTDISK_MOCK === '1';
  const b = burn = { run, latest: {}, hasSensors: false };
  liveStop();   // the burn-in's watcher takes over
  // Sensors.
  const exe = sensorsPath();
  if (!mock && fs.existsSync(exe)) {
    try {
      b.proc = spawn(exe, ['--watch', '2000'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      let buf = '';
      b.proc.stdout.on('data', d => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          try { const j = JSON.parse(line); if (j.ok) { b.latest = burnin.pick(j.sensors || []); b.hasSensors = true; if (b.vramMB == null) b.vramMB = burnin.vramOf(j.sensors || []); liveSend(j.sensors || []); } } catch {}
        }
      });
      b.proc.on('error', () => {});
    } catch {}
  }
  // Load.
  // High intensity: the helper's AVX2/FMA load (like Prime95 small FFT). Standard, or no helper: worker threads in Node.
  const helper = helperPath();
  if (run.cpu && run.level === 'high' && !mock && fs.existsSync(helper)) {
    try {
      const p = spawn(helper, ['stress'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      p.stdout.once('data', d => { try { const j = JSON.parse(String(d).split('\n')[0]); run.engine = j.mode; run.threads = j.threads; } catch {} });
      p.on('error', () => {});
      // J4: the stress program crashing or being blocked by antivirus used to go unnoticed (CPU at 4 %, "pass").
      p.on('exit', code => { if (burn === b) run.cpuDied = code ?? -1; });
      b.cpu = { stop: () => { try { p.stdin.end(); } catch {} setTimeout(() => { try { p.kill(); } catch {} }, 1500); } };
    } catch { b.cpu = null; }
  }
  if (run.cpu && !b.cpu) { b.cpu = burnin.startCpuLoad(undefined, code => { if (burn === b) run.cpuDied = code ?? -1; }); run.threads = b.cpu.threads; run.engine = 'js'; if (run.level === 'high' && !mock) run.level = 'std'; }
  if (run.gpu) {
    // J4: kept on top and not minimisable, so Windows does not stop drawing it (an idle GPU used to "pass").
    b.gpuWin = new BrowserWindow({ width: 640, height: 380, title: L('smartCheck 显卡烤机', 'smartCheck GPU burn-in'), icon: path.join(__dirname, 'icon.png'), autoHideMenuBar: true,
      alwaysOnTop: true, minimizable: false,
      webPreferences: { preload: path.join(__dirname, 'burn-preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    b.gpuWin.loadFile(path.join(__dirname, 'renderer', 'burn.html'));
    b.gpuWin.on('closed', () => { b.gpuWin = null; if (burn === b) run.gpuClosed = true; });
    b.gpuWin.webContents.on('render-process-gone', () => { if (burn === b) run.gpuCrash = true; });
  }
  // Sample every 2 s; demo data when there is no sensor reader (development / mock).
  const t0 = Date.now();
  b.timer = setInterval(() => {
    const t = Date.now(), k = (t - t0) / 60000;
    const sm = b.hasSensors ? { ...b.latest, t } : mock
      ? { t, cpuTemp: Math.round((45 + 40 * (1 - Math.exp(-k * 1.5))) * 10) / 10, gpuTemp: run.gpu ? Math.round((40 + 30 * (1 - Math.exp(-k))) * 10) / 10 : null, cpuClock: 4300 - Math.round(k * 40), cpuLoad: 100, gpuLoad: run.gpu ? 99 : null, cpuPower: 58, cpuFan: 1500 }
      : { t };
    run.samples.push(sm);
    burnSend({ type: 'sample', sample: sm, elapsed: Math.round((t - t0) / 1000), total: minutes * 60 });
    if (run.samples.length % 5 === 0) burnSave(burnPublic(run));
    if (t - t0 >= minutes * 60000) burnFinish('done');
  }, 2000);
  burnSave(run);
  burnSend({ type: 'start', run: burnPublic(run) });
  return { ok: true };
}

// GPU window: how much VRAM the card has (from the sensor reader, waits up to 6 s for it), and its live results.
ipcMain.handle('burn:gpuConfig', async () => {
  for (let i = 0; i < 30 && burn && burn.vramMB == null && burn.proc; i++) await new Promise(r => setTimeout(r, 200));
  return { vramMB: burn?.vramMB || (process.env.SMARTDISK_MOCK === '1' ? 8192 : null) };
});
ipcMain.on('burn:gpuStat', (e, s) => {
  if (!burn || !s || typeof s !== 'object') return;
  const n = v => (Number.isFinite(+v) ? +v : 0);
  burn.run.gpuStat = { ok: !!s.ok, lost: !!s.lost, fps: n(s.fps), passes: n(s.passes), vramTargetMB: n(s.vramTargetMB), vramTestedMB: n(s.vramTestedMB),
    rounds: n(s.rounds), errors: n(s.errors), hidden: !!(s.hidden || burn.run.gpuStat?.hidden), badMB: Array.isArray(s.badMB) ? s.badMB.slice(0, 20).map(n) : [] };
});

function burnFinish(status) {
  const b = burn;
  if (!b) return;
  burn = null;
  clearInterval(b.timer);
  try { b.cpu?.stop(); } catch {}
  try { if (b.gpuWin && !b.gpuWin.isDestroyed()) b.gpuWin.close(); } catch {}
  try { b.proc?.stdin.end(); setTimeout(() => { try { b.proc.kill(); } catch {} }, 1500); } catch {}
  const run = b.run;
  run.status = status; run.finishedAt = new Date().toISOString();
  run.result = burnin.evaluate(run, limits.limitsOf(loadSettings()));
  run.samples = burnin.thin(run.samples);
  burnSave(run);
  testResults.pc = { ...testResults.pc, burn: run };
  burnSend({ type: 'done', run });
  if (liveWanted) setTimeout(liveStart, 1600);
}

ipcMain.handle('burn:start', (_e, o) => burnStart(o || {}));
ipcMain.handle('burn:stop', () => { burnFinish('canceled'); return true; });
ipcMain.handle('burn:state', () => (burn ? { running: true, run: burnPublic(burn.run) } : { running: false, run: testResults.pc?.burn || null }));
app.on('will-quit', () => { if (burn) burnFinish('canceled'); if (mem) mem.stop(); });

// ---- memory test ----
let mem = null;
ipcMain.handle('mem:start', (_e, o) => {
  if (mem) return { ok: false, error: 'busy' };
  if (burn) return { ok: false, error: 'burn' };
  if (task) return { ok: false, error: 'task' };
  const passes = Math.max(1, Math.min(5, Number(o?.passes) || 1));
  const acc = { status: 'running', passes, startedAt: new Date().toISOString(), pct: 0, errors: 0 };
  const send = ev => { if (win && !win.isDestroyed()) win.webContents.send('mem:event', ev); };
  if (process.env.SMARTDISK_MOCK === '1') {   // demo
    let p = 0; const t = setInterval(() => { p += 5; send({ type: 'progress', pct: p, errors: 0, pass: 1 });
      if (p >= 100) { clearInterval(t); mem = null; Object.assign(acc, { status: 'done', errors: 0, testedBytes: 12 * 1024 ** 3, finishedAt: new Date().toISOString(), pct: 100 }); testResults.pc = { ...testResults.pc, mem: acc }; send({ type: 'done', result: acc }); } }, 300);
    mem = { stop: () => clearInterval(t) };
    send({ type: 'start', planBytes: 12 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 });
    return { ok: true };
  }
  const onEvent = ev => {
    if (ev.type === 'start') Object.assign(acc, { planBytes: ev.planBytes, totalBytes: ev.totalBytes, lockedBytes: ev.lockedBytes });
    if (ev.type === 'progress') Object.assign(acc, { pct: ev.pct, errors: ev.errors });
    if (ev.type === 'done') {
      if (!mem) return;   // only one end per test
      mem = null;
      // J5: errors found always count; otherwise a test that reached less than 256 MB is a failure, not "no errors".
      const o = memtest.outcome(ev, acc.lockedBytes);
      Object.assign(acc, { status: ev.errors > 0 && !ev.stopped ? 'done' : o.status, errors: ev.errors, bad: ev.bad, testedBytes: ev.testedBytes, lockedBytes: ev.lockedBytes ?? acc.lockedBytes,
        error: ev.errors > 0 ? undefined : o.error, partlyLocked: o.partlyLocked, finishedAt: new Date().toISOString() });
      if (acc.status === 'done') testResults.pc = { ...testResults.pc, mem: acc };
      send({ type: 'done', result: acc });
      return;
    }
    send(ev);
  };
  // The helper locks the memory it tests in RAM and runs MemTest86-style patterns on all cores; without it, the
  // slower in-Node test (which Windows may page out under pressure).
  const exe = helperPath();
  if (fs.existsSync(exe)) {
    acc.engine = 'native';
    const child = spawn(exe, ['memtest', String(passes)], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '', gotDone = false;
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        try { const ev = JSON.parse(line); if (ev.type === 'done') gotDone = true; onEvent(ev); } catch {}
      }
    });
    child.on('error', e => onEvent({ type: 'done', errors: 0, error: String(e.message || e), testedBytes: 0 }));
    child.on('close', code => { if (!gotDone) onEvent({ type: 'done', errors: 0, error: `helper stopped (${code})`, testedBytes: 0, stopped: stopAsked }); });
    let stopAsked = false;
    send({ type: 'start', planBytes: 0, totalBytes: os.totalmem() });   // show "running" while the helper reserves memory
    mem = { stop: () => { stopAsked = true; try { child.stdin.end(); } catch {} setTimeout(() => { try { child.kill(); } catch {} }, 5000); } };
    return { ok: true };
  }
  acc.engine = 'js';
  mem = memtest.quickTest({ passes, onEvent });
  return { ok: true };
});
ipcMain.handle('mem:stop', () => { if (mem) mem.stop(); return true; });
ipcMain.handle('mem:state', async () => ({ running: !!mem, last: testResults.pc?.mem || null,
  full: process.env.SMARTDISK_MOCK === '1' ? { ok: true, id: 1201, time: '2026-11-20T10:12:00Z' } : await memtest.lastFullResult().catch(() => null) }));
ipcMain.handle('mem:full', async () => {
  const r = await dialog.showMessageBox(win, { type: 'question', buttons: [L('现在重启并测试', 'Restart and test now'), L('下次重启时测试', 'Test at the next restart'), L('取消', 'Cancel')], cancelId: 2, title: 'smartCheck',
    message: L('用 Windows 内存诊断做完整测试？', 'Run the full Windows Memory Diagnostic?'),
    detail: L('电脑会重启进入蓝色的内存诊断画面（约 10 到 30 分钟），测完自动回到 Windows。回来后打开 smartCheck 就能看到结果。请先保存好工作。',
      'The PC restarts into the blue memory diagnostic screen (about 10 to 30 minutes) and returns to Windows by itself. Open smartCheck afterwards to see the result. Save your work first.') });
  if (r.response === 2) return { ok: false, canceled: true };
  const s = await memtest.scheduleFull();
  if (s.ok && r.response === 0) execFile('shutdown.exe', ['/r', '/t', '5'], { windowsHide: true }, () => {});
  return { ...s, restart: r.response === 0 };
});

// ---- full battery report ----
let batCache = null;
ipcMain.handle('battery:read', async () => {
  if (process.env.SMARTDISK_MOCK === '1') return { ok: true, report: { name: 'DELL 51KD7', maker: 'SMP', chemistry: 'LiP', design: 51000, full: 40120, cycles: 312, wear: 21.3, runtimeNow: 253, runtimeNew: 320,
    history: Array.from({ length: 24 }, (_, i) => ({ date: `2025-${String((i % 12) + 1).padStart(2, '0')}-01`, full: 50500 - i * 430, design: 51000 })) } };
  batCache = await battery.read();
  if (batCache.ok) testResults.pc = { ...testResults.pc, battery: batCache.report };
  return { ok: batCache.ok, report: batCache.report, error: batCache.error, hasHtml: !!batCache.htmlFile };
});
ipcMain.handle('battery:html', () => { if (batCache?.htmlFile) shell.openPath(batCache.htmlFile); return !!batCache?.htmlFile; });
ipcMain.handle('task:results', () => testResults);
ipcMain.handle('selftest', (_e, a) => selfTest(Number(a?.disk), ['short', 'long', 'abort'].includes(a?.what) ? a.what : 'status'));
ipcMain.handle('update:check', () => checkUpdate(win, true));

const single = app.requestSingleInstanceLock();
if (!single) app.quit();
// Opening smartCheck while the monitor runs just opens the window in the monitor process.
app.on('second-instance', () => createWindow());

setBusyCheck(() => isBusy());
app.whenReady().then(() => {
  // Before the monitor branch: after a crash the logon task starts the tray first, and the window opens in that process.
  burnRecover();
  if (monitorMode) {
    if (loadMonitor().enabled === false) return app.quit();
    startMonitor();
    return;
  }
  createWindow();
  // Make sure the logon task exists (the shop's first run sets it up), unless monitoring was turned off.
  if (loadMonitor().enabled !== false) setMonitorTask(true, { keepUser: true });
  // Look for a new version shortly after start (installed version only).
  setTimeout(() => { if (limits.featureOn(loadSettings(), 'autoupdate')) checkUpdate(win, false); }, 15000);
});
// D5: quitting from the tray (or the updater installing on quit) must not cut off an erase either.
app.on('before-quit', (e) => { if (!confirmStopTask(win)) e.preventDefault(); });
app.on('window-all-closed', () => {
  if (task && disksafe.closeAction(task) === 'ok') task.cancel();   // a running erase / capacity check was already asked about
  if (tray) return;   // the monitor keeps running in the tray
  // Installed copy: closing the window moves smartCheck to the tray right away instead of waiting for the next logon.
  if (app.isPackaged && process.platform === 'win32' && loadMonitor().enabled !== false) return startMonitor(true);
  app.quit();
});
