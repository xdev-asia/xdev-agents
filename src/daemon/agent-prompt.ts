/**
 * How the daemon knows that a text it typed into a terminal reached the agent: the hash of the text is the one the hook writes for the
 * prompt of `UserPromptSubmit`. media/agent-event.cjs has the same two functions, since it runs without the daemon's files.
 */
import { createHash } from 'node:crypto';

/**
 * A prompt without what Claude Code does to a text that is pasted (the recorded runs in test/fixtures/agent-hooks): new lines around it,
 * a `<pasted_content id="...">` frame around a long one, and four spaces for a tab. Nothing else is taken for the same text.
 */
export function plainPrompt(prompt: string): string {
  let plain = trimNewLines(prompt);
  for (;;) {
    const opening = /^<pasted_content id="([^"\n]{0,64})">\n/.exec(plain);
    const closing = opening && `\n</pasted_content id="${opening[1]}">`;
    if (!opening || !closing || !plain.endsWith(closing) || plain.length < opening[0].length + closing.length) return plain.replaceAll('\t', '    ');
    plain = trimNewLines(plain.slice(opening[0].length, -closing.length));
  }
}

/** Not a pattern: `\n+$` takes the square of the time for a long run of new lines that is not at the end. */
function trimNewLines(value: string): string {
  let start = 0, end = value.length;
  while (start < end && value[start] === '\n') start++;
  while (end > start && value[end - 1] === '\n') end--;
  return value.slice(start, end);
}

/** A prompt that the CLI wrote itself, such as the report of a subagent: it begins with an element whose name has a hyphen. */
export const ownPrompt = (prompt: string | undefined) => /^\s*<[a-z]+(?:-[a-z]+)+[\s>]/.test(prompt ?? '');

export function promptHash(text: string): string {
  return createHash('sha256').update(plainPrompt(text)).digest('hex');
}
