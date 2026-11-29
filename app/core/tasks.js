// Background-monitor logon task and helper process rules (0.19.10 re-audit T5 / T6 / T7), kept apart from main.js so
// they can be unit-tested.

// T7: the user in `schtasks /Query /XML` output. schtasks writes in the console code page; main.js asks for UTF-8
// (chcp 65001), and when the name still comes back garbled (U+FFFD) the answer is null ("cannot tell": the task is
// then created as before) rather than a wrong name that makes keepUser skip it.
function taskUserFromXml(text) {
  const s = String(text || '');
  const u = (s.match(/<UserId>([^<]*)<\/UserId>/) || [])[1];
  if (!u || /�/.test(u)) return null;
  return u;
}
// The schtasks query, through cmd so the code page can be switched to UTF-8 first. Verbatim arguments: Node would
// escape the inner quotes as \" which cmd does not understand; /s strips the outer pair.
function schtasksQuery(name) {
  return ['cmd.exe', ['/d', '/s', '/c', `"chcp 65001 >nul & schtasks.exe /Query /TN "${name}" /XML"`],
    { windowsHide: true, windowsVerbatimArguments: true, encoding: 'utf8', timeout: 15000 }];
}
// "The task does not exist" from schtasks (English / Chinese Windows), as opposed to any other failure.
const taskMissing = (text) => /cannot find|does not exist|找不到|不存在/i.test(String(text || ''));

// T6: when Save in Settings touches the logon task. Only when the monitor was just turned on, or the task is missing
// (task === ''); not on every save, which used to move the task to whoever was signed in (a technician's own account
// on the customer's PC). task === null means "could not tell": left alone (Settings offers a button for it).
function saveTouchesTask({ on, was, task }) {
  if (!on) return was ? 'delete' : 'none';
  if (!was || task === '') return 'create';
  return 'none';
}

// T5: a helper stuck in a kernel I/O call cannot be killed and stays behind. The monitor starts one every 15 minutes,
// so with a drive that never recovers they would pile up. At most MAX_HELPERS may be alive; past that a check does
// not start another one and counts as "the helper timed out".
const MAX_HELPERS = 2;
const canStartHelper = (alive) => alive < MAX_HELPERS;

module.exports = { schtasksQuery, taskUserFromXml, taskMissing, saveTouchesTask, canStartHelper, MAX_HELPERS };
