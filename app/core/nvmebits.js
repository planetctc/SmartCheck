// NVMe SMART / Health log "Critical Warning" byte (NVMe base spec, log page 02h, byte 0).
// Only some bits mean the drive is failing; bit 1 (0x02) only says it is hotter than its own warning temperature,
// which laptops and SSDs without a heatsink reach under load. Shared by health.js, assess.js and monitor.js (J2).
const { L } = require('../renderer/i18n');

const BITS = [
  [0x01, () => L('备用空间低于阈值', 'available spare below threshold')],
  [0x02, () => L('温度超过硬盘自己的警告值', 'temperature above the drive\'s own warning limit')],
  [0x04, () => L('可靠性下降（介质或内部错误太多）', 'reliability degraded (too many media or internal errors)')],
  [0x08, () => L('硬盘已变成只读', 'drive has become read-only')],
  [0x10, () => L('断电保护电容失效', 'power-loss protection capacitor failed')],
  [0x20, () => L('持久内存区只读', 'persistent memory region is read-only')],
];
const TEMP_BIT = 0x02;
const FAIL_BITS = 0x01 | 0x04 | 0x08 | 0x10 | 0x20;

// Readable list of the bits set, e.g. ['温度超过硬盘自己的警告值'].
function warningTexts(v) { return BITS.filter(([b]) => (v & b) !== 0).map(([, t]) => t()); }
function failBits(v) { return (Number(v) || 0) & FAIL_BITS; }

module.exports = { TEMP_BIT, FAIL_BITS, warningTexts, failBits };
