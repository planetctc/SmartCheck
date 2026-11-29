// Background health monitor for customer PCs: compares each scan with the baseline recorded the first time a
// disk was seen (normally when the shop installed smartCheck) and returns alerts for the customer.
// Pure logic, no Electron: main.js stores the state in %ProgramData%\smartDisk\monitor.json.

const { L } = require('../renderer/i18n');
const crypto = require('crypto');
const { failBits } = require('./nvmebits');

const HEALTH_DROP = 2;          // default: alert when health falls this many points (e.g. 100 -> 98)
const HOT_REPEAT_MS = 24 * 3600 * 1000;
const RANK = { good: 0, unknown: 0, warn: 1, bad: 2 };
const MISS_ALERT_MS = 24 * 3600 * 1000;      // M1: "not responding / gone" at most once a day per disk
const MISS_CHECKS = 2;                       // M1: gone on two checks in a row (about 30 minutes)
const SETTLED_MS = 3 * 24 * 3600 * 1000;     // M1: only a drive that has been in this PC for 3 days can go "missing"
                                             //     (drives tested on the shop's own bench come and go all day)
const FORGET_MS = 90 * 24 * 3600 * 1000;     // M7: forget USB / serial-less disks not seen for 90 days
const OUTBOX_MAX = 50;                       // M2: undelivered alerts kept for the shop

// M7: a disk without a serial is keyed by model + size, not by its PhysicalDrive number (that changes with the port).
function diskKey(d) { return d.serial || `${d.model}#${d.sizeBytes || 0}`; }
function rawOf(d, id) { return d.ata?.attributes?.find(a => a.id === id)?.raw ?? 0; }

// Hot limits by drive type.
function hotLimit(d, lim = {}) { return d.bus === 'nvme' ? lim.nvme ?? 80 : d.rpm === 1 ? lim.ssd ?? 70 : lim.hdd ?? 60; }

// Counters that only go up when the drive is physically failing.
function damage(d) {
  // J2: only the failure bits; the temperature bit (0x02) comes and goes with load and is not damage.
  if (d.nvme) return { media: d.nvme.mediaErrors || 0, critical: failBits(d.nvme.criticalWarning) };
  return { realloc: rawOf(d, 5), pending: rawOf(d, 197), uncorrectable: rawOf(d, 198) };
}

function snapshot(d) {
  const s = d.summary || {};
  // J2: an NVMe that is only over its own temperature warning is not "worse" (overheating has its own alert below).
  return { health: s.health, status: s.heatOnly ? 'good' : s.status, damage: damage(d), at: new Date().toISOString() };
}

const DAMAGE_TEXT = () => ({
  realloc: L('重映射扇区（坏道已被替换）', 'Reallocated sectors (bad sectors replaced)'),
  pending: L('待映射扇区（读不稳的扇区）', 'Pending sectors (unstable sectors)'),
  uncorrectable: L('无法修正的扇区', 'Uncorrectable sectors'),
  media: L('介质错误', 'Media errors'), critical: L('NVMe 严重警告', 'NVMe critical warning'),
});

// state: { disks: { [key]: entry }, outbox: [alert] }
//   entry: { v: 2, model, bus, sizeBytes, noSerial, letters, baseline, ack, hotCount, lastHotAlert,
//            firstSeen, lastSeen, missCount, wasOk, lastMissAlert }
// Returns { state, alerts: [{ id, key, model, letters, kind, severity, text, repeat? }] }.
//   repeat: true = an earlier alert the shop has not received yet (M2): send it again, do not pop it up again.
// lim: { drop, hdd, ssd, nvme } from Settings (limits.js); missing values use the defaults.
function check(state, scan, now = Date.now(), lim = {}) {
  const minDrop = lim.drop ?? HEALTH_DROP;
  state = state && state.disks ? state : { disks: {} };
  const outbox = Array.isArray(state.outbox) ? state.outbox : [];
  const fresh = [];
  const seen = new Set();
  const hungCount = (scan.disks || []).filter(d => d.hung).length;
  // R1: scan.stuck = the helper gave no answer at all (timed out with no drives): every settled drive "not responding".
  const stuck = !!scan.stuck;
  const newEntry = (d, cur) => ({ v: 2, model: d.model, baseline: cur, ack: cur, hotCount: 0, lastHotAlert: 0 });
  const track = (e, d) => {   // M1 / M7 bookkeeping for a disk that is here
    if (e.v !== 2 || e.firstSeen == null) e.firstSeen = now;
    Object.assign(e, { v: 2, bus: d.bus, sizeBytes: d.sizeBytes, index: d.index, noSerial: !d.serial, lastSeen: now, missCount: 0 });
    if ((d.letters || []).length) e.letters = d.letters;
  };
  const missAlert = (key, e, why) => {
    if (now - (e.lastMissAlert || 0) <= MISS_ALERT_MS) return;
    e.lastMissAlert = now;
    const name = e.model || key;
    fresh.push({ key, model: name, letters: e.letters || [], kind: 'missing', severity: 'bad',
      text: [why === 'gone'
        ? L(`硬盘 ${name} 不见了（电脑找不到这块硬盘），请马上备份资料并联系我们。`, `Drive ${name} has disappeared (the PC cannot find it). Back up your data now and contact us.`)
        : L(`硬盘 ${name} 没有回应（读不到健康资料），请马上备份资料并联系我们。`, `Drive ${name} is not responding (its health data cannot be read). Back up your data now and contact us.`)] });
  };

  for (const d of scan.disks || []) {
    if (d.hung) continue;   // no serial to match it by: handled with the missing disks below
    const key = diskKey(d);
    let e = state.disks[key];
    // M3: a sleeping drive was not woken up to be read: it is here, nothing to compare.
    if (d.standby) { if (e) { track(e, d); seen.add(key); } continue; }
    if (!d.smartOk || !d.summary || d.summary.health == null) {
      // M1: a drive we know that is here but no longer answers SMART. A USB drive only when it answered before.
      if (e && e.v === 2) {
        seen.add(key);
        Object.assign(e, { lastSeen: now, missCount: 0 });
        if (d.bus !== 'usb' || e.wasOk) missAlert(key, e, 'mute');
        e.wasOk = false;
      }
      continue;
    }
    const cur = snapshot(d);
    seen.add(key);
    if (!e) {   // first time this disk is seen: this is its baseline
      e = state.disks[key] = newEntry(d, cur);
      track(e, d); e.wasOk = true;
      continue;
    }
    track(e, d); e.wasOk = true;
    const who = { key, model: d.model, letters: d.letters || [] };
    const ack = e.ack;
    const msgs = [];

    // New bad sectors / media errors.
    const grew = Object.keys(cur.damage).filter(k => (cur.damage[k] || 0) > (ack.damage?.[k] || 0));
    for (const k of grew) msgs.push(`${DAMAGE_TEXT()[k] || k}${L('：', ': ')}${ack.damage?.[k] || 0} → ${cur.damage[k]}`);

    // Health drop.
    const drop = (ack.health ?? cur.health) - cur.health;
    const worse = RANK[cur.status] > RANK[ack.status || 'good'];
    if (drop >= minDrop) {   // every 2 points by default, SSD wear included (nick: 每两趴)
      msgs.unshift(L(`健康度从 ${ack.health}% 降到 ${cur.health}%（安装时 ${e.baseline.health}%）`, `Health dropped from ${ack.health}% to ${cur.health}% (${e.baseline.health}% when installed)`));
    } else if (worse) {
      msgs.unshift(L(`硬盘状态变差：${cur.status === 'bad' ? '危险' : '需要注意'}（健康度 ${cur.health}%）`, `Drive condition got worse: ${cur.status === 'bad' ? 'bad' : 'caution'} (health ${cur.health}%)`));
    }
    if (msgs.length) {
      fresh.push({ ...who, kind: 'health', severity: cur.status === 'bad' || grew.length ? 'bad' : 'warn', text: msgs });
      e.ack = cur;   // next alert only when it gets worse again (the alert itself waits in the outbox until delivered)
    } else if (cur.health > (ack.health ?? 0)) {
      e.ack = { ...ack, health: cur.health };
    }

    // Overheating: two checks in a row over the limit, at most once a day.
    const t = d.summary.temperatureC;
    const hot = hotLimit(d, lim);
    if (t != null && t >= hot) {
      e.hotCount = (e.hotCount || 0) + 1;
      if (e.hotCount >= 2 && now - (e.lastHotAlert || 0) > HOT_REPEAT_MS) {
        e.lastHotAlert = now;
        fresh.push({ ...who, kind: 'hot', severity: 'warn', text: [L(`温度 ${t} °C，超过 ${hot} °C。请检查风扇和通风，避免长时间高温。`, `Temperature ${t} °C, above ${hot} °C. Check the fans and airflow; avoid running this hot for long.`)] });
      }
    } else e.hotCount = 0;
    e.model = d.model;
  }

  // M1: known drives that are not in this scan at all. Two checks in a row (a USB drive that was unplugged: never).
  // R6: when drives in this scan stopped answering (hung) and no more drives are missing than hung, those are most
  // likely the missing ones: "not responding" straight away. Otherwise every missing drive waits for the second check.
  // M7: USB / serial-less drives not seen for 90 days are forgotten, so monitor.json does not keep growing.
  const missing = [];
  for (const [key, e] of Object.entries(state.disks)) {
    if (seen.has(key)) continue;
    if (e.v !== 2) continue;   // older entry without tracking (and possibly an old key): never alert on it
    if (e.lastSeen == null) e.lastSeen = now;
    if ((e.bus === 'usb' || e.noSerial) && now - e.lastSeen > FORGET_MS) { delete state.disks[key]; continue; }
    e.missCount = (e.missCount || 0) + 1;
    if (e.bus === 'usb' || e.lastSeen - (e.firstSeen ?? e.lastSeen) < SETTLED_MS) continue;
    missing.push([key, e]);
  }
  const atOnce = hungCount > 0 && missing.length <= hungCount;
  for (const [key, e] of missing) {
    if (e.missCount >= MISS_CHECKS || atOnce) missAlert(key, e, hungCount || stuck ? 'mute' : 'gone');
  }

  // M2: every alert stays in the outbox until the shop has it (delivered()). Those still waiting go out again.
  const repeats = outbox.map(a => ({ ...a, repeat: true }));
  for (const a of fresh) { a.id = crypto.randomUUID(); a.at = new Date(now).toISOString(); }
  state.outbox = [...outbox, ...fresh].slice(-OUTBOX_MAX);
  return { state, alerts: [...repeats, ...fresh] };
}

// R2: a USB-SATA drive left asleep (--nowake) is only known by its USB bridge's name and serial, not the drive's own.
// Give it back the identity of the one USB drive this PC knows with the same size (same port preferred), so the
// monitor and the shop report see the same drive as when it is awake. Returns a new scan; the input is not changed.
function resolveStandby(state, scan) {
  if (!scan || !Array.isArray(scan.disks) || !state || !state.disks) return scan;
  if (!scan.disks.some(d => d.standby && d.bus === 'usb')) return scan;
  const present = new Set(scan.disks.filter(d => !d.standby).map(diskKey));
  const used = new Set();
  const disks = scan.disks.map(d => {
    if (!d.standby || d.bus !== 'usb' || state.disks[diskKey(d)]) return d;
    const cands = Object.entries(state.disks).filter(([k, e]) => e.v === 2 && e.bus === 'usb' && !present.has(k) && !used.has(k)
      && Number(e.sizeBytes) === Number(d.sizeBytes));
    const same = cands.filter(([, e]) => e.index === d.index);
    const pick = same.length === 1 ? same[0] : cands.length === 1 ? cands[0] : null;
    if (!pick) return d;
    used.add(pick[0]);
    const [k, e] = pick;
    return { ...d, serial: e.noSerial ? '' : k, model: e.model || d.model };
  });
  return { ...scan, disks };
}

// M2: the shop received these alerts (or there is no shop to send to): stop sending them.
function delivered(state, ids) {
  if (!state || !Array.isArray(state.outbox)) return state;
  const done = new Set(ids || []);
  state.outbox = state.outbox.filter(a => !done.has(a.id));
  return state;
}

// Make the current readings the new baseline (tray menu "以目前状态为基准").
function rebase(state, scan, now = Date.now()) {
  state = { disks: {}, outbox: (state && state.outbox) || [] };
  for (const d of scan.disks || []) {
    if (!d.smartOk || !d.summary || d.summary.health == null) continue;
    const cur = snapshot(d);
    state.disks[diskKey(d)] = { v: 2, model: d.model, bus: d.bus, sizeBytes: d.sizeBytes, noSerial: !d.serial, letters: d.letters || [],
      baseline: cur, ack: cur, hotCount: 0, lastHotAlert: 0, firstSeen: now, lastSeen: now, missCount: 0, wasOk: true };
  }
  return state;
}

// CPU / GPU / board overheating from the sensor readings (sensors already carry level ok/warn/bad from the
// shop's warning limits). Alerts when a part is "too hot" on two checks in a row, at most once a day per part,
// so a short burst of full load does not pop up a warning.
// state: { [group]: { hotCount, lastAlert } }. Returns { state, alerts }.
const PART_NAME = () => ({ cpu: 'CPU', gpu: L('显卡', 'Graphics card'), board: L('主板', 'Motherboard'), memory: L('内存', 'Memory') });
function checkSensors(state, sensors, now = Date.now(), lim = {}) {
  state = { ...(state || {}) };
  const alerts = [];
  const byGroup = {};
  for (const x of sensors || []) {
    if (x.kind !== 'temp' || x.value == null) continue;
    const g = x.group || 'board';
    if (!byGroup[g] || x.value > byGroup[g].value) byGroup[g] = x;
  }
  for (const g of Object.keys(state)) if (!byGroup[g]) state[g] = { ...state[g], hotCount: 0 };
  for (const [g, x] of Object.entries(byGroup)) {
    const e = { hotCount: 0, lastAlert: 0, ...state[g] };
    if (x.level === 'bad') {
      e.hotCount += 1;
      if (e.hotCount >= 2 && now - (e.lastAlert || 0) > HOT_REPEAT_MS) {
        e.lastAlert = now;
        const limit = lim[g + 'Bad'];
        alerts.push({ key: 'sensor:' + g, model: x.part || PART_NAME()[g] || g, letters: [], kind: 'hot', pcHot: true, severity: 'warn',
          text: [L(`${PART_NAME()[g] || g}温度 ${x.value} °C${limit ? `，超过 ${limit} °C` : ''}（${x.name}）。请检查风扇、散热膏和灰尘，长时间高温会让电脑变慢或自动关机。`,
            `${PART_NAME()[g] || g} temperature ${x.value} °C${limit ? `, above ${limit} °C` : ''} (${x.name}). Check the fans, thermal paste and dust; running this hot slows the PC down or makes it shut off.`)] });
      }
    } else e.hotCount = 0;
    state[g] = e;
  }
  return { state, alerts };
}

module.exports = { check, delivered, resolveStandby, checkSensors, rebase, diskKey };
