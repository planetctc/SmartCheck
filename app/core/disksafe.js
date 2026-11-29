// Safety rules for the disk tools that write to a disk (erase, fake-capacity check) or read a whole disk and record
// the result under its serial (surface scan, SMART self-test). Pure logic, unit-tested in test/disksafe.test.js.
//
// D1  Windows renumbers PhysicalDriveN when a USB drive is plugged in or removed. Before such a task the app
//     re-reads the disk list and only goes ahead when the disk at that number is still the one on screen
//     (same serial, or same model when there is no serial, and same size). The helper checks again itself.
// D2  "protected" comes from the helper (Windows / boot / page-file / smartCheck volume on the disk, see
//     helper/protect.cpp). Older data without it falls back to the old drive-letter rule.
// D3  An erase is only "done" when the helper says every write worked and the read-back found no data.
// D4  No fake-capacity check on a protected disk; the drive letter must belong to the disk.
// D5  An erase or capacity check in progress blocks closing the window and installing an update.

const SYSTEM_DRIVE = () => String(process.env.SystemDrive || 'C:').slice(0, 1).toUpperCase();

// What identifies a disk to the helper: its serial, or "model:<model>" for disks without one (some USB bridges / RAID).
function diskId(d) { return d && d.serial ? String(d.serial) : `model:${(d && d.model) || ''}`; }

function sameDisk(a, b) {
  if (!a || !b) return false;
  if (Number(a.sizeBytes) !== Number(b.sizeBytes)) return false;
  if (a.serial || b.serial) return String(a.serial || '') === String(b.serial || '');
  return String(a.model || '') === String(b.model || '');
}

function isProtected(d, sysLetter = SYSTEM_DRIVE()) {
  if (!d) return false;
  if (typeof d.protected === 'boolean') return d.protected || (d.letters || []).some(x => String(x).toUpperCase().startsWith(sysLetter));
  return (d.letters || []).some(x => String(x).toUpperCase().startsWith(sysLetter));
}

// Space the fake-capacity check leaves free (mirrors helper/disktools.cpp).
function capacityReserve(totalBytes) { return Math.max(256 * 1024 * 1024, Math.floor(Number(totalBytes || 0) / 200)); }

// Check a task before it starts.
//   kind    'erase' | 'scan' | 'capacity' | 'bench' | 'selftest'
//   wanted  the disk the technician picked (from the list on screen): { index, serial, model, sizeBytes }
//   fresh   the disk list just read again (array)
//   letter  drive letter for capacity / bench
// Returns { ok: true, disk } (the freshly read disk) or { ok: false, error }.
//   error: 'nodisk' | 'changed' | 'system' | 'letter'
function checkTask(kind, wanted, fresh, letter) {
  const idx = Number(wanted && wanted.index);
  const disk = (fresh || []).find(d => d.index === idx);
  if (!disk) return { ok: false, error: wanted && wanted.serial ? 'changed' : 'nodisk' };
  if (!sameDisk(disk, wanted)) return { ok: false, error: 'changed' };
  if ((kind === 'erase' || kind === 'capacity') && isProtected(disk)) return { ok: false, error: 'system', reasons: disk.protectReasons || [] };
  if (kind === 'capacity' || kind === 'bench') {
    const L1 = String(letter || '').slice(0, 1).toUpperCase();
    if (!/^[A-Z]$/.test(L1) || !(disk.letters || []).some(x => String(x).toUpperCase().startsWith(L1))) return { ok: false, error: 'letter' };
  }
  return { ok: true, disk };
}

// Helper arguments for a checked task.
function helperArgs(kind, disk, opts = {}) {
  const id = diskId(disk), size = String(disk.sizeBytes || 0);
  if (kind === 'erase') return ['erase', String(disk.index), id, size, opts.method || 'auto', ...(opts.allowBoot ? ['allowboot'] : [])];
  if (kind === 'scan') return ['scan', String(disk.index), id, size];
  if (kind === 'capacity') return ['capacity', String(opts.letter || '').slice(0, 1).toUpperCase()];
  if (kind === 'selftest') return ['selftest', String(disk.index), opts.what || 'status', id, size];
  return null;
}

// Final status of a task from the process outcome and the collected result (D3, D5).
//   status  'done' | 'canceled' | 'error' as the process ended
function finalStatus(kind, status, acc = {}) {
  if (kind === 'erase' && status === 'done' && acc.complete !== true) return 'error';   // a write failed or data is still there
  return status;
}

// Leftover test files a crash or power cut can leave on each drive letter (D4).
function leftoverPaths(letters) {
  const out = [];
  for (const x of letters || []) {
    const L1 = String(x || '').slice(0, 1).toUpperCase();
    if (!/^[A-Z]$/.test(L1)) continue;
    out.push({ path: `${L1}:\\smartCheck-capacity-test`, dir: true }, { path: `${L1}:\\smartCheck-bench.tmp`, dir: false });
  }
  return out;
}

// What to do when someone closes the window / quits while a task runs (D5).
//   'ok'      nothing important running
//   'block'   NVMe format in progress: cannot be stopped safely, do not close
//   'ask'     erase (zero) or capacity check running: ask before stopping it
function closeAction(task) {
  if (!task || (task.kind !== 'erase' && task.kind !== 'capacity')) return 'ok';
  if (task.starting || task.stopping) return 'ok';   // still re-reading the disk list: nothing written yet (the start is called off)
  if (task.kind === 'erase' && task.acc && task.acc.phase === 'nvme') return 'block';
  return 'ask';
}

// J3: collects the helper's --lines output. push(text) returns true once the "end" line arrived. result(why) gives
// the usual scan shape; without the end line it keeps the disks read so far and marks the scan partial.
// An old helper that ignores --lines prints the whole JSON at once: that is accepted too.
function lineCollector() {
  let buf = '', ended = false, whole = null, head = { version: 1 };
  const disks = [];
  const take = (line) => {
    line = line.trim();
    if (!line) return;
    let j; try { j = JSON.parse(line); } catch { return; }
    if (Array.isArray(j.disks)) { whole = j; ended = true; return; }
    if (j.type === 'disk') { const { type, ...d } = j; disks.push(d); }
    if (j.type === 'end') { const { type, ...h } = j; head = { ...head, ...h }; ended = true; }
  };
  return {
    push(text) {
      buf += text;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { take(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
      return ended;
    },
    result(why) {
      if (!ended && buf) { take(buf); buf = ''; }
      if (whole) return whole;
      const out = { ...head, disks: [...disks].sort((a, b) => a.index - b.index) };
      if (!ended) { out.partial = true; out.error = why || 'no end line'; }
      return out;
    },
  };
}

// J8: some drives take a moment to show "running" after a self-test is started; the first status read then still
// shows the PREVIOUS test as the last result. Accept a result only after this test was seen running, or when the
// last result differs from the one there was when it was started.
//   started: { what, before } kept when the test was started (before = JSON of the last result at that moment)
function selfTestAccept(started, st) {
  if (!started || !st || !st.ok) return false;
  if (st.running) { started.sawRunning = true; return false; }
  if (!st.last) return false;
  return !!started.sawRunning || JSON.stringify(st.last) !== started.before;
}

module.exports = { selfTestAccept, lineCollector, diskId, sameDisk, isProtected, capacityReserve, checkTask, helperArgs, finalStatus, leftoverPaths, closeAction };
