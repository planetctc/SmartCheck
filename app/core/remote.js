// PLANET-only remote alerts: a customer PC with a smartCheck licence key sends its drive status to the shop's
// Cloudflare service, which notifies the shop and shows every PC on a password-protected page.
// Without a key nothing is sent; the customer still gets the alert window on their own PC.
// Pure Node (no Electron) so it can be tested; main.js passes in the file paths.
const crypto = require('crypto');
const { readJson, writeJsonSafe } = require('./jsonfile');
const { failBits } = require('./nvmebits');

const HEARTBEAT_MS = 6 * 3600 * 1000;   // send at least every 6 hours so the shop sees the PC is alive
const TIMEOUT_MS = 20000;

// M6: read with a backup, so a broken device.json does not make the PC show up twice in the back office.
function loadDevice(file) {
  const old = readJson(file, null);
  if (old && old.id && old.secret) return old;
  const d = { id: crypto.randomUUID(), secret: crypto.randomBytes(24).toString('base64url'), lastSent: 0, lastHash: '' };
  saveDevice(file, d);
  return d;
}
function saveDevice(file, d) { writeJsonSafe(file, d, 2); }

function rawOf(d, id) { return d.ata?.attributes?.find(a => a.id === id)?.raw ?? null; }

// Only what the shop needs to see; no file names or personal data.
function diskInfo(d) {
  const s = d.summary || {};
  return {
    model: d.model, serial: d.serial || '', bus: d.bus, sizeBytes: d.sizeBytes || 0, letters: d.letters || [],
    health: s.health ?? null, status: s.status || 'unknown', temp: s.temperatureC ?? null,
    hours: s.powerOnHours ?? null, grade: s.grade?.grade || null, smartOk: !!d.smartOk, ...(d.standby ? { standby: true } : {}),
    damage: d.nvme ? { media: d.nvme.mediaErrors || 0, critical: failBits(d.nvme.criticalWarning) }
      : { realloc: rawOf(d, 5), pending: rawOf(d, 197), uncorrectable: rawOf(d, 198) },
  };
}

function buildReport({ scan, alerts, device, key, customer, version, machine }) {
  return {
    v: 1, key, machine: machine || '', device: { id: device.id, secret: device.secret }, customer: String(customer || '').slice(0, 120), version,
    pc: { name: scan.computer?.name || '', os: scan.computer?.os || '' },
    disks: (scan?.disks || []).map(diskInfo),
    alerts: (alerts || []).map(a => ({ id: a.id || '', model: a.model, serial: a.key, letters: a.letters || [], kind: a.kind || '', severity: a.severity || '', text: a.text || [] })),
    at: new Date().toISOString(),
  };
}

// What counts as "changed" for sending early: health, status and damage, not temperature.
function stateHash(rep) {
  // M3: a drive that was asleep (not read) does not count as a change.
  return crypto.createHash('sha1').update(JSON.stringify(rep.disks.filter(d => !(d.standby && d.health == null)).map(d => [d.serial, d.health, d.status, d.damage]))).digest('hex');
}

function due(device, rep, now = Date.now()) {
  return rep.alerts.length > 0 || now - (device.lastSent || 0) >= HEARTBEAT_MS || stateHash(rep) !== device.lastHash;
}

async function post(url, body) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url.replace(/\/+$/, '') + '/api/report', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal,
    });
    let j = null; try { j = await r.json(); } catch {}
    return r.ok && j?.ok ? { ok: true } : { ok: false, error: j?.error || `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally { clearTimeout(t); }
}

// opts: { url, key, machine, customer, version, deviceFile, scan, alerts, force }   (machine: S1, for keys made for one PC)
// R3: skipped says why nothing was sent: 'nourl' | 'nokey' (no shop to send to) | 'empty' (no drives and no alerts)
// | 'notdue' (heartbeat not due, never with alerts). A scan with no drives but with alerts ("drive gone") is sent.
async function send(opts) {
  if (!opts.url) return { ok: false, skipped: 'nourl' };
  if (!opts.key) return { ok: false, skipped: 'nokey' };
  if (!opts.scan?.disks?.length && !(opts.alerts || []).length) return { ok: false, skipped: 'empty' };
  const device = loadDevice(opts.deviceFile);
  const rep = buildReport({ ...opts, device });
  if (!opts.force && !due(device, rep)) return { ok: true, skipped: 'notdue' };
  const r = await post(opts.url, rep);
  if (r.ok) saveDevice(opts.deviceFile, { ...device, lastSent: Date.now(), lastHash: stateHash(rep) });
  return r;
}

module.exports = { send, buildReport, diskInfo, due, stateHash, loadDevice, HEARTBEAT_MS };
