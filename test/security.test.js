// Batch 4 of the 0.19.5 audit (S3 / S4): what smartCheck runs or installs, and who can read its secrets.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const secure = require('../app/core/secure');
const sensors = require('../app/core/sensors');
const remote = require('../app/core/remote');

// ---------------- S3 ----------------
const NAMAZSO = 'E=admin@namazso.eu, CN=namazso.eu, O=namazso, L=Debrecen, C=HU';

test('S3: only the published PawnIO 2.2.0 installer, signed by namazso, is run', () => {
  const H = sensors.PAWNIO_SHA256;
  assert.equal(sensors.checkPawnIO(H, `Valid|${NAMAZSO}`), null);
  assert.equal(sensors.checkPawnIO(H.toUpperCase(), `Valid|${NAMAZSO}\r\n`), null);
  assert.equal(sensors.checkPawnIO('0'.repeat(64), `Valid|${NAMAZSO}`), 'hash');                       // another file
  assert.equal(sensors.checkPawnIO(H, 'Valid|CN=Some Other Company, O=Some Other Company'), 'signer');  // someone else's signature
  assert.equal(sensors.checkPawnIO(H, 'Valid|CN=namazso.eu.evil.com, O=namazso'), 'signer');
  assert.equal(sensors.checkPawnIO(H, `HashMismatch|${NAMAZSO}`), 'signature HashMismatch');
  assert.equal(sensors.checkPawnIO(H, 'NotSigned|'), 'signature NotSigned');
});

// ---------------- S4 ----------------
const PIN = { thumbprint: 'AB12CD34EF56AB12CD34EF56AB12CD34EF56AB12' };

test('S4: an update must be signed with the same PLANET certificate', () => {
  assert.equal(secure.checkUpdateSignature(`Valid|${PIN.thumbprint}`, PIN), null);
  assert.equal(secure.checkUpdateSignature(`UnknownError|${PIN.thumbprint.toLowerCase()}\r\n`, PIN), null);   // self-signed: root not trusted
  assert.equal(secure.checkUpdateSignature('Valid|0000000000000000000000000000000000000000', PIN), 'not signed by PLANET');
  assert.equal(secure.checkUpdateSignature(`HashMismatch|${PIN.thumbprint}`, PIN), 'signature HashMismatch');   // file changed after signing
  assert.equal(secure.checkUpdateSignature('NotSigned|', PIN), 'signature NotSigned');
  assert.equal(secure.checkUpdateSignature('NotSigned|', null), null);   // a build without the certificate checks nothing (as before)
});

test('S4: the private folder is made admin-only by SID (any Windows language)', () => {
  assert.deepEqual(secure.aclArgs('C:\\ProgramData\\smartDisk\\private'),
    ['C:\\ProgramData\\smartDisk\\private', '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F']);
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-')), 'private');
  const calls = [];
  assert.equal(secure.adminOnlyDir(dir, { platform: 'win32', exec: (f, a) => calls.push([f, a]) }), true);
  assert.ok(fs.existsSync(dir));
  assert.equal(calls[0][0], 'icacls.exe');
  assert.equal(secure.adminOnlyDir(dir, { platform: 'linux' }), false);
});

test('S4: the licence key and device file move out of the folder every user can read', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
  fs.mkdirSync(path.join(base, 'private'));
  fs.writeFileSync(path.join(base, 'license.key'), 'KEY');
  fs.writeFileSync(path.join(base, 'device.json'), '{"id":"1"}');
  fs.writeFileSync(path.join(base, 'device.json.bak'), '{"id":"0"}');
  assert.equal(secure.moveIn(path.join(base, 'license.key'), path.join(base, 'private', 'license.key')), path.join(base, 'private', 'license.key'));
  secure.moveIn(path.join(base, 'device.json'), path.join(base, 'private', 'device.json'));
  assert.equal(fs.readFileSync(path.join(base, 'private', 'license.key'), 'utf8'), 'KEY');
  assert.equal(fs.readFileSync(path.join(base, 'private', 'device.json.bak'), 'utf8'), '{"id":"0"}');
  assert.ok(!fs.existsSync(path.join(base, 'license.key')));
  assert.ok(!fs.existsSync(path.join(base, 'device.json')));
  assert.ok(!fs.existsSync(path.join(base, 'device.json.bak')));
  // A file already in the private folder is kept; a stale public copy is just removed.
  fs.writeFileSync(path.join(base, 'license.key'), 'OLD');
  secure.moveIn(path.join(base, 'license.key'), path.join(base, 'private', 'license.key'));
  assert.equal(fs.readFileSync(path.join(base, 'private', 'license.key'), 'utf8'), 'KEY');
});

// ---------------- S1 (client side) ----------------
test('S1: reports carry the computer ID, for keys made for one PC', () => {
  const rep = remote.buildReport({ device: { id: 'x' }, machine: 'AAAA-BBBB-CCCC-DDDD', scan: { computer: {}, disks: [] }, alerts: [] });
  assert.equal(rep.machine, 'AAAA-BBBB-CCCC-DDDD');
});

// ---------------- 0.19.10 re-audit T4 ----------------
test('T4: updates signed with any listed certificate are accepted (to move to a new certificate)', () => {
  const OLD = 'AB12CD34EF56AB12CD34EF56AB12CD34EF56AB12', NEW = '1111111111222222222233333333334444444444';
  const pin = { thumbprints: [OLD, NEW.toLowerCase()] };
  assert.equal(secure.checkUpdateSignature(`UnknownError|${OLD}`, pin), null);
  assert.equal(secure.checkUpdateSignature(`Valid|${NEW}`, pin), null);
  assert.equal(secure.checkUpdateSignature('Valid|0000000000000000000000000000000000000000', pin), 'not signed by PLANET');
  assert.equal(secure.checkUpdateSignature(`HashMismatch|${NEW}`, pin), 'signature HashMismatch');
  // The 0.19.9 file form still works; junk entries are ignored; an empty list checks nothing (unsigned build).
  assert.equal(secure.checkUpdateSignature(`Valid|${OLD}`, { thumbprint: OLD }), null);
  assert.deepEqual(secure.pinnedThumbprints({ thumbprints: ['', 'xyz', ` ${NEW} `] }), [NEW]);
  assert.equal(secure.checkUpdateSignature('NotSigned|', { thumbprints: [] }), null);
});

test('T4: CI writes the thumbprint list, and the updater reports a refused update', () => {
  const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'build.yml'), 'utf8');
  assert.match(yml, /thumbprints = /);
  assert.match(yml, /CODESIGN_NEXT_THUMBPRINTS/);
  const upd = fs.readFileSync(path.join(__dirname, '..', 'app', 'core', 'updater.js'), 'utf8');
  assert.match(upd, /update\.log/);
  assert.match(upd, /签名不对/);
});
