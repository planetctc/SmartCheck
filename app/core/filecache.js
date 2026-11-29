// P2: keep a small JSON file (settings.json) in memory instead of reading and parsing it on every call; the live
// sensor view used to read it every 2 s. A cheap stat (time + size) still notices when another smartCheck process
// (the tray monitor of another Windows user) saved it, so nobody works with stale settings.
const fs = require('fs');

function stamp(file) {
  try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}`; } catch { return 'none'; }
}

// file: () => path. read: () => value (called only when the file changed or was never read).
function fileCache(file, read) {
  let value, key = null;
  return {
    get() {
      const k = stamp(file());
      if (key === null || k !== key) { value = read(); key = k; }
      return value;
    },
    // After writing the file ourselves: remember the new value without reading it back.
    set(v) { value = v; key = stamp(file()); },
    clear() { key = null; },
  };
}

module.exports = { fileCache };
