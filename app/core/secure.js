// S3 / S4: files only administrators may read or change.
// %ProgramData%\smartDisk is readable by every Windows user. The licence key and the device secret (they let anyone
// send reports to the shop as this PC) and the PawnIO installer (run as administrator) go into sub-folders whose
// permissions allow only Administrators and SYSTEM. New files inside inherit that.
const fs = require('fs'), path = require('path');
const { execFileSync } = require('child_process');

const ADMINS = '*S-1-5-32-544', SYSTEM = '*S-1-5-18';   // by SID, so it works on Windows in any language
const done = new Map();

// The icacls arguments that make dir admin-only (kept separate so they can be unit-tested).
function aclArgs(dir) {
  return [dir, '/inheritance:r', '/grant:r', `${ADMINS}:(OI)(CI)F`, `${SYSTEM}:(OI)(CI)F`];
}

// Create dir (if needed) and make it admin-only. Returns true when the permissions were set (always false off Windows).
function adminOnlyDir(dir, opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if ((opts.platform || process.platform) !== 'win32') return false;
  if (done.has(dir)) return done.get(dir);
  let ok = false;
  try {
    (opts.exec || execFileSync)('icacls.exe', aclArgs(dir), { windowsHide: true, stdio: 'ignore', timeout: 15000 });
    ok = true;
  } catch {}
  done.set(dir, ok);   // once per run: the licence file path is asked for often
  return ok;
}

// Move a file from where older versions kept it into the admin-only folder (once; an existing new file wins).
// Its .bak goes too; the old copies are removed so they cannot be read any more.
function moveIn(oldFile, newFile) {
  for (const [a, b] of [[oldFile, newFile], [oldFile + '.bak', newFile + '.bak']]) {
    try {
      if (!fs.existsSync(a)) continue;
      if (!fs.existsSync(b)) fs.copyFileSync(a, b);
      fs.unlinkSync(a);
    } catch {}
  }
  return newFile;
}

// S4: is a downloaded update signed with PLANET's own certificate?
//   sig  "<Status>|<Thumbprint>" from Get-AuthenticodeSignature
//   pin  { thumbprint } written into the app at build time from the shop's certificate (app/signer.json)
// The certificate is self-signed, so Windows reports UnknownError ("root not trusted") instead of Valid on customer
// PCs; that is accepted only together with the exact certificate. A changed file is HashMismatch: refused.
// Returns null when fine, or the reason.
function checkUpdateSignature(sig, pin) {
  if (!pin || !pin.thumbprint) return null;   // a build without the certificate: nothing to compare with
  const [status, thumb = ''] = String(sig || '').trim().split('|');
  if (status !== 'Valid' && status !== 'UnknownError') return `signature ${status || 'unknown'}`;
  if (thumb.trim().toUpperCase() !== String(pin.thumbprint).toUpperCase()) return 'not signed by PLANET';
  return null;
}

module.exports = { aclArgs, adminOnlyDir, moveIn, checkUpdateSignature };
