// Removes a folder of a test and everything in it, and waits for programs that end a little later. `maxRetries` of Node.js 22 does not: it gives up
// at once on a folder that a program holds (EBUSY on Windows), and does not look again at one that got a file meanwhile (ENOTEMPTY).
const { rmSync } = require('node:fs');

module.exports = function removeFolder(folder, ms = 10_000) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (const end = Date.now() + ms; ; Atomics.wait(pause, 0, 0, 100)) {
    try { rmSync(folder, { recursive: true, force: true }); return; } catch (error) { if (Date.now() > end) throw error; }
  }
};
