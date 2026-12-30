const { createHash } = require('node:crypto');
const { closeSync, fchmodSync, fstatSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } = require('node:fs');
const { isAbsolute, relative } = require('node:path');
const { performance } = require('node:perf_hooks');

// The hooks of Claude Code (src/daemon/agent-settings.ts) run this: it adds one line, an event of src/daemon/agent-state.ts, to the file
// of the agent. The name of the variable is that of src/names.ts. Claude Code reads what some hooks print and how they end, so this
// prints nothing and always ends with 0; an event that cannot be written is lost.
const file = process.env.XDEV_AGENTS_EVENT_FILE;
const leave = () => process.exit(0);
process.on('uncaughtException', leave);
if (!file || !isAbsolute(file)) leave();
// Claude Code sets no limit to a hook in the background.
setTimeout(leave, 5_000);

// The two files of an agent together stay under 1 MB.
const fullAt = 480 * 1024;
const staleLockMs = 10_000;
const inputLimit = 32 * 1024 * 1024;

// ---- What is in a line

/** At most `length` characters, without half of one at the end. */
const cut = (text, length) => text.length <= length ? text : text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
const text = (value, length = 200) => typeof value === 'string' && value ? cut(value, length) : undefined;
const line = value => typeof value === 'string' ? value.slice(0, 2_000).replace(/\p{Cf}+/gu, '').replace(/[\s\p{Cc}]+/gu, ' ').trim() : '';
const quoted = (before, subject) => {
  const room = 200 - before.length - '""?'.length;
  return `${before}"${subject.length > room ? `${cut(subject, room - 1)}…` : subject}"?`;
};

/** What a call of a tool is about, the same for its permission and for its end, so the one can be matched with the other. */
function about(input) {
  const tool = line(input.tool_name).slice(0, 100);
  const values = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (tool === 'AskUserQuestion') return cut(line(values.questions?.[0]?.question), 200) || 'A question';
  if (tool === 'ExitPlanMode') return 'Approve the plan?';
  const command = line(values.command);
  if (command) return quoted('Allow ', command);
  let path = values.file_path ?? values.notebook_path ?? values.path;
  if (typeof path === 'string' && isAbsolute(path) && typeof input.cwd === 'string' && isAbsolute(input.cwd)) {
    const inside = relative(input.cwd, path);
    if (inside && !inside.startsWith('..') && !isAbsolute(inside)) path = inside;
  }
  const subject = line(path) || line(values.url) || line(values.query);
  return subject ? quoted(`Allow ${tool} `, subject) : `Allow ${tool}?`;
}

/** `plainPrompt` of src/daemon/agent-prompt.ts; a test holds the two together. */
function plainPrompt(prompt) {
  let plain = trimNewLines(prompt);
  for (;;) {
    const opening = /^<pasted_content id="([^"\n]{0,64})">\n/.exec(plain);
    const closing = opening && `\n</pasted_content id="${opening[1]}">`;
    if (!opening || !plain.endsWith(closing) || plain.length < opening[0].length + closing.length) return plain.replaceAll('\t', '    ');
    plain = trimNewLines(plain.slice(opening[0].length, -closing.length));
  }
}

function trimNewLines(value) {
  let start = 0, end = value.length;
  while (start < end && value[start] === '\n') start++;
  while (end > start && value[end - 1] === '\n') end--;
  return value.slice(start, end);
}

const typeField = { Notification: 'notification_type', SessionStart: 'source', SessionEnd: 'reason', Interrupt: 'reason', StopFailure: 'error' };

function eventOf(input) {
  const event = input?.hook_event_name;
  if (typeof event !== 'string' || !/^[A-Za-z]{1,64}$/.test(event)) return undefined;
  const result = {
    // The start of this program: closer to the event than now, and not later for a hook that Node.js was slow to start for.
    at: Math.round(performance.timeOrigin), event, type: text(input[typeField[event]]), tool: text(input.tool_name),
    session: text(input.session_id), turn: text(input.prompt_id), agent: text(input.agent_id)
  };
  if (['PermissionRequest', 'PostToolUse', 'PostToolUseFailure'].includes(event)) result.detail = about(input);
  if (event === 'Notification') result.detail = cut(line(input.message), 200) || undefined;
  if (event === 'UserPromptSubmit' && typeof input.prompt === 'string') {
    const plain = plainPrompt(input.prompt);
    result.prompt = text(plain);
    result.hash = createHash('sha256').update(plain).digest('hex');
  }
  if (event === 'Stop' || event === 'StopFailure') {
    result.last = text(input.last_assistant_message, 8_000);
    result.model = text(input.model);
  }
  if (event === 'Stop' && Array.isArray(input.background_tasks)) {
    result.background = input.background_tasks.filter(task => typeof task?.id === 'string' && typeof task.type === 'string')
      .slice(0, 50).map(({ type, id }) => cut(`${type}:${id}`, 200));
  }
  return result;
}

// ---- The file

/** One write in append mode, so lines of hooks that run at the same time do not mix. Gives the size the file has then. */
function append(added) {
  const fd = openSync(file, 'a+', 0o600);
  try {
    const { size, mode } = fstatSync(fd);
    if (process.platform !== 'win32' && mode & 0o077) fchmodSync(fd, 0o600);
    // A hook that was killed while it wrote leaves half a line; this one then begins on a line of its own.
    const last = Buffer.alloc(1);
    const half = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
    writeSync(fd, `${half ? '\n' : ''}${added}\n`);
    return fstatSync(fd).size;
  } finally {
    closeSync(fd);
  }
}

/**
 * A full file is put aside as `<file>.old`, in place of the one that was there, and the next hook begins a new one. Nothing is rewritten:
 * a hook that has the file open still writes to the same file, and the daemon reads both. The lock is for two hooks that find it full
 * at the same time: the second would put the new file in the place of the full one.
 */
function putAside() {
  const lock = `${file}.lock`;
  try {
    closeSync(openSync(lock, 'wx', 0o600));
  } catch {
    if (Date.now() - statSync(lock).mtimeMs > staleLockMs) unlinkSync(lock);
    return;
  }
  try {
    if (statSync(file).size >= fullAt) renameSync(file, `${file}.old`);
  } finally {
    unlinkSync(lock);
  }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('error', leave);
process.stdin.on('data', chunk => {
  input += chunk;
  if (input.length > inputLimit) leave();
});
process.stdin.on('end', () => {
  try {
    const event = eventOf(JSON.parse(input));
    if (event && append(JSON.stringify(event)) >= fullAt) putAside();
  } catch { /* See above: nothing is said. */ }
  leave();
});
