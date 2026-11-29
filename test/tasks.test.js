// 0.19.10 re-audit T5 / T6 / T7: the background monitor's logon task and helper processes.
const test = require('node:test');
const assert = require('node:assert/strict');
const tasks = require('../app/core/tasks');

test('T6: Save only touches the logon task when the monitor was just turned on or the task is missing', () => {
  assert.equal(tasks.saveTouchesTask({ on: true, was: true, task: 'PC\\customer' }), 'none');   // shop name changed
  assert.equal(tasks.saveTouchesTask({ on: true, was: true, task: null }), 'none');             // cannot tell: leave it
  assert.equal(tasks.saveTouchesTask({ on: true, was: true, task: '' }), 'create');             // went missing
  assert.equal(tasks.saveTouchesTask({ on: true, was: false }), 'create');                      // just turned on
  assert.equal(tasks.saveTouchesTask({ on: false, was: true }), 'delete');
  assert.equal(tasks.saveTouchesTask({ on: false, was: false }), 'none');
});

test('T7: a garbled user name from schtasks is "cannot tell", not a wrong name', () => {
  const xml = (u) => `<?xml version="1.0"?><Task><Principals><Principal id="Author"><UserId>${u}</UserId></Principal></Principals></Task>`;
  assert.equal(tasks.taskUserFromXml(xml('DESKTOP-1\\陈先生')), 'DESKTOP-1\\陈先生');
  assert.equal(tasks.taskUserFromXml(xml('DESKTOP-1\\���')), null);
  assert.equal(tasks.taskUserFromXml('no xml'), null);
  assert.ok(tasks.taskMissing('ERROR: The system cannot find the file specified.'));
  assert.ok(tasks.taskMissing('错误: 系统找不到指定的文件。'));
  assert.ok(!tasks.taskMissing('ERROR: Access is denied.'));
});

test('T5: no more than 2 helpers at a time (a stuck one cannot be killed)', () => {
  assert.equal(tasks.MAX_HELPERS, 2);
  assert.ok(tasks.canStartHelper(0));
  assert.ok(tasks.canStartHelper(1));
  assert.ok(!tasks.canStartHelper(2));
});

test('T7: on Windows the schtasks query runs and a missing task reads as missing', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { execFile } = require('child_process');
  const [file, args, o] = tasks.schtasksQuery('smartCheck test task that does not exist');
  const r = await new Promise((res) => execFile(file, args, o, (err, out) => res({ err, out })));
  console.log(String(r.err && r.err.message), String(r.out));
  assert.ok(r.err, 'schtasks fails for a missing task');
  assert.ok(tasks.taskMissing(String(r.err.message) + String(r.out || '')), 'recognised as "missing"');
});
