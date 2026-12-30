const { readFileSync, renameSync, writeFileSync, writeSync } = require('node:fs');
const { isAbsolute } = require('node:path');

// The hook of Claude Code for the start of a conversation (src/daemon/agent-settings.ts), only for an agent that takes part in the shared
// memory. Claude Code waits for it and gives what it prints to the model. The daemon wrote the text before; this picks the one that fits:
// all of it when the conversation begins, was cleared or was compacted, and only what changed when it goes on. Then it notes what was told.
// It never gets in the way: whatever is wrong, it prints nothing and ends with 0. The name of the variable is that of src/names.ts.
const file = process.env.XDEV_AGENTS_MEMORY_FILE;
process.on('uncaughtException', () => process.exit(0));
setTimeout(() => process.exit(0), 8_000).unref();

if (file && isAbsolute(file)) {
  const { full, changed, told } = JSON.parse(readFileSync(file, 'utf8'));
  let source;
  try { source = JSON.parse(readFileSync(0, 'utf8')).source; } catch { /* then it begins */ }
  const text = source === 'resume' ? changed : full;
  if (typeof text === 'string' && told && typeof told === 'object') {
    // Letters outside of ASCII are written as escapes: PowerShell passes them on in the code page of the console.
    const answer = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }).replace(/[\u007f-\uffff]/g, letter => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`);
    if (text) for (let rest = Buffer.from(answer); rest.length;) rest = rest.subarray(writeSync(1, rest));
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(told), { mode: 0o600 });
    renameSync(temporary, `${file}.told`);
  }
}
