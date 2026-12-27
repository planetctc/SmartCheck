// Online update, same approach as smartAcc: new versions are published as GitHub releases
// on planetctc/smartCheck-releases (see "publish" in package.json). Installed version only.
//
// 0.15.1 fix: the tray monitor downloads updates quietly. When the shop then clicked "Download and install" in a
// window, the update was already downloaded, the quiet flag swallowed the "ready" dialog and nothing seemed to
// happen. Now a downloaded update is remembered and the window always shows progress and the restart dialog.
const { app, dialog, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
const { execFile } = require('child_process');
const { L } = require('../renderer/i18n');
const secure = require('./secure');

// S4: every update installer must be signed with the same PLANET certificate this copy was built with (its thumbprint
// is written into app/signer.json by the build when the certificate is configured). Without the file (unsigned
// build) nothing is checked, as before.
function signerPin() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'signer.json'), 'utf8')); } catch { return null; }
}
// T4: a refused update used to fail silently, forever. The reason is now written to update.log and shown: in the
// "检查更新" dialog and under the scan time.
let sigRefused = '';
function logUpdate(msg) {
  try {
    const f = path.join(process.env.ProgramData || app.getPath('userData'), 'smartDisk', 'update.log');
    fs.appendFileSync(f, `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}
function verifyPlanetSignature(_publisherNames, file) {
  const pin = signerPin();
  if (!secure.pinnedThumbprints(pin).length) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$s = Get-AuthenticodeSignature -LiteralPath '${String(file).replace(/'/g, "''")}'; "$($s.Status)|$($s.SignerCertificate.Thumbprint)"`],
    { windowsHide: true, timeout: 60000 }, (err, out) => {
      const why = err ? 'cannot check the signature (PowerShell blocked or too slow)' : secure.checkUpdateSignature(out, pin);
      sigRefused = why || '';
      if (why) logUpdate(`update refused: ${why} (${String(out || '').trim()})`);
      resolve(why);
    });
  });
}
const SIG_MSG = () => L('更新文件的签名不对，为了安全没有安装。请联系 PLANET。', 'The update file is not signed correctly, so it was not installed for safety. Please contact PLANET.');

let updater = null;
let downloading = false;
let downloadedVer = '';   // version already downloaded and waiting to install
let laterVer = '';
let showDialog = false;   // a person asked for this download in a window: show progress and the restart dialog
let winRef = null;

// Only a higher version is an update. A test build installed by hand (e.g. 0.19.3 before it is published) must not be
// offered the older published version (0.19.2) as an "update".
function isNewer(v, cur = app.getVersion()) {
  const p = x => String(x || '').split('-')[0].split('.').map(n => parseInt(n, 10) || 0);
  const a = p(v), b = p(cur);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
}        // the main window at the time of the last call (it can be closed and reopened)

const liveWin = () => (winRef && !winRef.isDestroyed() ? winRef : BrowserWindow.getAllWindows().find(w => !w.isDestroyed()) || null);

// Tell the window what the updater is doing; the sidebar shows it under the scan time.
function status(phase, extra = {}) {
  const w = liveWin();
  if (!w) return;
  try {
    w.setProgressBar(phase === 'progress' ? Math.max(0.01, (extra.pct || 0) / 100) : phase === 'start' ? 2 : -1);
    w.webContents.send('update:status', { phase, ...extra });
  } catch {}
}

// D5: main.js tells us when an erase / capacity check / burn-in / memory test is running. A restart to install an
// update would cut it off (half-erased disk, NVMe format interrupted), so the restart question waits until it is done.
let busyCheck = () => false;
function setBusyCheck(fn) { busyCheck = typeof fn === 'function' ? fn : () => false; }
function waitIdle() {
  return new Promise((resolve) => {
    if (!busyCheck()) return resolve();
    const t = setInterval(() => { if (!busyCheck()) { clearInterval(t); resolve(); } }, 15000);
  });
}

async function askRestart(version) {
  await waitIdle();
  const w = liveWin();
  const opts = {
    type: 'info', buttons: [L('现在重启', 'Restart now'), L('稍后', 'Later')], defaultId: 0, cancelId: 1, title: 'smartCheck',
    message: L(`smartCheck ${version} 已下载好`, `smartCheck ${version} is downloaded`),
    detail: L('重启 smartCheck 就完成更新。\n选「稍后」的话，下次关闭 smartCheck 时会自动更新。', 'Restart smartCheck to finish the update.\nIf you choose Later, it updates the next time smartCheck closes.'),
  };
  const r = w ? await dialog.showMessageBox(w, opts) : await dialog.showMessageBox(opts);
  if (r.response === 0) { await waitIdle(); setImmediate(() => updater.quitAndInstall(false, true)); }
}

function getUpdater() {
  if (updater !== null) return updater;
  updater = false;
  if (!app.isPackaged) return updater;
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.verifyUpdateCodeSignature = verifyPlanetSignature;   // S4
    autoUpdater.on('download-progress', p => { if (showDialog) status('progress', { pct: Math.round(p.percent || 0) }); });
    autoUpdater.on('update-downloaded', info => {
      downloading = false;
      downloadedVer = info.version;
      status('ready', { version: info.version });
      if (showDialog) { showDialog = false; askRestart(info.version); }
    });
    autoUpdater.on('error', (e) => {
      downloading = false;
      if (sigRefused && e && e.code === 'ERR_UPDATER_INVALID_SIGNATURE') {   // T4: not for a later network error
        status('error', { signature: true });
        if (showDialog) { const w = liveWin(); const o = { type: 'warning', title: 'smartCheck', message: SIG_MSG(), detail: sigRefused }; w ? dialog.showMessageBox(w, o) : dialog.showMessageBox(o); }
      } else {
        logUpdate(`update error: ${String(e && e.message || e).slice(0, 300)}`);
        if (showDialog) status('error');
      }
      showDialog = false;
    });
    updater = autoUpdater;
  } catch { updater = false; }
  return updater;
}

// manual = true when the user clicked "检查更新" (then also report "latest" / errors).
async function checkUpdate(win, manual) {
  if (win) winRef = win;
  const u = getUpdater();
  const say = (type, message, detail) => { const w = liveWin(); const o = { type, title: 'smartCheck', message, detail }; return w ? dialog.showMessageBox(w, o) : dialog.showMessageBox(o); };
  if (!u) { if (manual) say('info', L('网上更新只适用于安装版。', 'Online updates only work in the installed version.')); return { ok: false }; }
  if (downloading) {
    // Already downloading (maybe quietly by the tray): from now on show progress and the restart dialog here.
    showDialog = true; status('start');
    if (manual) say('info', L('正在下载更新，下载好会提示你重启。', 'The update is downloading. You will be asked to restart when it is ready.'));
    return { ok: true };
  }
  try {
    const r = await u.checkForUpdates();
    const info = r && r.updateInfo;
    const newer = info && info.version && isNewer(info.version);
    // T4: the tray already downloaded this version and it was refused: say so instead of offering it again.
    if (newer && manual && sigRefused) { sigRefused = ''; await say('warning', SIG_MSG(), L('会重新下载一次再检查。', 'It will be downloaded and checked once more.')); }
    if (!newer) { if (manual) say('info', L(`已经是最新版本（${app.getVersion()}）。`, `You have the latest version (${app.getVersion()}).`)); return { ok: true, latest: true }; }
    if (downloadedVer === info.version) { await askRestart(info.version); return { ok: true }; }
    if (!manual && info.version === laterVer) return { ok: true };
    const notes = String(info.releaseNotes || '').replace(/<[^>]+>/g, '').trim().slice(0, 800);
    const opts = {
      type: 'info', buttons: [L('下载并安装', 'Download and install'), L('以后再说', 'Not now')], defaultId: 0, cancelId: 1, title: 'smartCheck',
      message: L(`有新版本 smartCheck ${info.version}（目前是 ${app.getVersion()}）`, `smartCheck ${info.version} is available (you have ${app.getVersion()})`), detail: notes,
    };
    const w = liveWin();
    const a = w ? await dialog.showMessageBox(w, opts) : await dialog.showMessageBox(opts);
    if (a.response !== 0) { laterVer = info.version; return { ok: true }; }
    if (downloading) { showDialog = true; status('start'); return { ok: true }; }   // the tray started it meanwhile
    downloading = true; showDialog = true;
    status('start', { version: info.version });
    // The 'error' event above comes first and already showed the reason (it clears downloading). Only report here when it
    // did not, or "download failed" would replace "not signed correctly" in the sidebar.
    u.downloadUpdate().catch(() => { if (downloading) { downloading = false; showDialog = false; status('error'); } });
    return { ok: true };
  } catch (e) {
    downloading = false;
    if (manual) say('warning', L('无法检查更新，请检查网络。', 'Could not check for updates. Check the internet connection.'), String(e && e.message || e).slice(0, 300));
    return { ok: false };
  }
}

async function checkUpdateSilent() {
  const u = getUpdater();
  if (!u || downloading || downloadedVer) return;
  try {
    const r = await u.checkForUpdates();
    const info = r && r.updateInfo;
    if (!info || !info.version || !isNewer(info.version)) return;
    downloading = true;
    await u.downloadUpdate();
  } catch { downloading = false; }
}

module.exports = { checkUpdate, checkUpdateSilent, setBusyCheck };
