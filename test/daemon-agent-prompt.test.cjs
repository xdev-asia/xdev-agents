// The hash by which "delivered" is recognised: that of a text the daemon sent is that of what the hook sees of it.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { plainPrompt, promptHash } = require('../dist/daemon/agent-prompt.js');
const { recorded } = require('./agent-hook-lines.cjs');

const prompts = recorded('answers-and-dialogs').map(({ input }) => input.prompt).filter(Boolean);

test('the recorded prompts have the hash of the texts that were sent', () => {
  assert.equal(promptHash(prompts[0]), promptHash('Reply with the word ONE only.\n\tA second line with a tab, và tiếng Việt.'), 'a tab arrives as four spaces');
  const line = 'Line with some words, @README and /clear and "quotes" \\ in it. xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
  const count = prompts[1].split(line).length - 1;
  const sent = `${`${line}\n`.repeat(count)}\nReply with the word TWO only.`;
  assert.match(prompts[1], /^\n\n<pasted_content id="9aea">\n/, 'a long paste arrives in a frame');
  assert.equal(plainPrompt(prompts[1]), sent);
  assert.equal(promptHash(prompts[1]), promptHash(sent));
  assert.equal(promptHash(prompts[2]), promptHash('Create the file hello.txt with the text hi. Use the Write tool.'));
});

test('new lines around a text do not count, everything else does', () => {
  assert.equal(promptHash('\nfix it\n\n'), promptHash('fix it'));
  for (const other of ['fix  it', 'Fix it', ' fix it', 'fix it ', 'fix\nit', 'fix it.', '']) assert.notEqual(promptHash(other), promptHash('fix it'), JSON.stringify(other));
  assert.match(promptHash(''), /^[0-9a-f]{64}$/);
});

test('only a frame around the whole text is taken off, also when the text that was sent has one', () => {
  const framed = (text, id = 'ab12') => `\n\n<pasted_content id="${id}">\n${text}\n</pasted_content id="${id}">\n`;
  assert.equal(plainPrompt(framed('a\n\nb')), 'a\n\nb');
  assert.equal(plainPrompt(framed(framed('a', 'x'))), plainPrompt(framed('a', 'x')));
  assert.notEqual(promptHash(`typed before${framed('a')}`), promptHash('a'), 'text of a person stood in the field');
  assert.notEqual(promptHash(`${framed('a')}typed after`), promptHash('a'));
  assert.notEqual(promptHash(`${framed('a')}${framed('b', 'cd34')}`), promptHash('a'));
  assert.equal(plainPrompt('<pasted_content id="1">\n</pasted_content id="1">'), '<pasted_content id="1">\n</pasted_content id="1">', 'the two lines share no new line');
});

test('a long run of new lines takes no time', { timeout: 5_000 }, () => {
  plainPrompt(`${'\n'.repeat(500_000)}x${'\n'.repeat(500_000)}y`);
});
