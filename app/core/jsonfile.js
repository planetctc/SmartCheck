// M6: settings / monitor / history / device / burn-in files are small JSON files in %ProgramData%\smartDisk.
// Written in place, a power cut halfway left half a file, and reading it then silently fell back to defaults
// (monitoring turned back on, every baseline gone, a new device id in the back office...).
// Now: write file.tmp, flush it to disk, keep the previous good file as file.bak, then rename over the file.
// Reading a broken file falls back to file.bak and writes a line to errors.log next to it.
const fs = require('fs');
const path = require('path');

function log(file, msg) {
  try { fs.appendFileSync(path.join(path.dirname(file), 'errors.log'), `[${new Date().toISOString()}] ${path.basename(file)}: ${msg}\n`); } catch {}
}

function parseFile(f) { return JSON.parse(fs.readFileSync(f, 'utf8')); }

// Returns the parsed object, or fallback when the file does not exist (or nothing readable is left).
function readJson(file, fallback) {
  let err = null;
  try { return parseFile(file); } catch (e) { if (e.code === 'ENOENT') return fallback; err = e; }
  log(file, `cannot read (${err.message}); trying the backup`);
  try { const v = parseFile(file + '.bak'); log(file, 'restored from the backup'); return v; } catch (e) {
    if (e.code !== 'ENOENT') log(file, `backup unreadable too (${e.message})`);
  }
  return fallback;
}

// Throws only when writing fails (callers that never want to throw wrap it themselves).
function writeJson(file, obj, space) {
  const text = JSON.stringify(obj, null, space);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  // Keep the last good version: only a file that still parses becomes the backup.
  try { parseFile(file); fs.copyFileSync(file, file + '.bak'); } catch {}
  fs.renameSync(tmp, file);
}

function writeJsonSafe(file, obj, space) {
  try { writeJson(file, obj, space); return true; } catch (e) { log(file, `cannot write (${e.message})`); return false; }
}

module.exports = { readJson, writeJson, writeJsonSafe };
