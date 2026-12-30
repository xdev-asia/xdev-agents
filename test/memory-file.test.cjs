// A memory as a file (src/daemon/memory-file.ts), and what is looked for in its text (src/daemon/memory-text.ts).
const assert = require('node:assert/strict');
const { test, describe } = require('node:test');
const { readMemory, slug, versionOf, writeMemory } = require('../dist/daemon/memory-file.js');
const { fold, searchMemories } = require('../dist/daemon/memory-search.js');
const { changedText, secretIn, similar, startText } = require('../dist/daemon/memory-text.js');

const at = '2026-12-29T13:40:00.000Z';
const memory = (name, more = {}) => ({
  name, description: `About ${name}`, type: 'project', state: 'accepted', by: { agent: 'web', account: 'Work', at }, checked: at, text: `Text of ${name}.`, ...more
});

describe('the file of a memory', () => {
  test('is read back as it was written, whatever stands in it', () => {
    for (const more of [
      {}, { text: '---\nname: other\n---\n# not a head\n\n- a: b\n' .trim() }, { description: 'He said: "no" # really, \\ and \'that\'' }, { description: '{not json}', text: '' },
      { text: 'Hoàn tiền thì gọi `refund()`.\n\n```yaml\n---\na: 1\n---\n```' }, { by: { person: true, at } }, { by: { person: true, at, takenFrom: 'Work' } },
      { by: { agent: 'web "2"', account: 'Ví dụ', task: 't-1', at }, corrected: true }, { state: 'retired', reason: 'Redis: moved\u00a0away' }
    ]) {
      const one = memory('tests-need-redis', more);
      assert.deepEqual(readMemory(writeMemory(one), 'tests-need-redis'), one);
    }
  });

  test('has a head that other programs read, with one line for each field', () => {
    assert.equal(writeMemory(memory('tests-need-redis')), [
      '---', 'name: tests-need-redis', 'description: "About tests-need-redis"', 'type: project', 'state: accepted',
      `by: {"agent":"web","account":"Work","at":"${at}"}`, `checked: ${at}`, '---', '', 'Text of tests-need-redis.', ''
    ].join('\n'));
  });

  test('can be one of Claude Code, also with the line ends of Windows', () => {
    const text = '---\nname: Reply in Vietnamese\ndescription: The person writes \'Vietnamese\': answer so\nmetadata:\n  type: feedback\n---\n\nAlways.\n';
    for (const variant of [text, text.replaceAll('\n', '\r\n')]) {
      assert.deepEqual(readMemory(variant, 'reply-in-vietnamese'), {
        name: 'reply-in-vietnamese', description: "The person writes 'Vietnamese': answer so", type: 'feedback', state: 'accepted', by: { person: true, at: '' }, text: 'Always.'
      });
    }
    assert.equal(readMemory("---\nname: a\ndescription: 'It''s so'\n---\nx", 'a').description, "It's so");
  });

  test('is none without a head, without a description, or with a state that is not known', () => {
    for (const text of ['', 'Just text', '---\nname: a\n---\nx', '---\ndescription: a\nstate: proposed\n---\nx', '---\ndescription: a\nx']) assert.equal(readMemory(text, 'a'), undefined, text);
  });
});

describe('the name of a memory', () => {
  test('is made of what can be a file on every system', () => {
    for (const [from, to] of [
      ['Hoàn tiền: cách làm', 'hoan-tien-cach-lam'], ['Đơn hàng', 'don-hang'], ['tests-need-redis', 'tests-need-redis'], ['../../etc/passwd', 'etc-passwd'], ['  A__b  ', 'a-b'],
      ['nul', 'nul-memory'], ['COM1', 'com1-memory'], ['日本', ''], ['', ''], ['.git', 'git']
    ]) assert.equal(slug(from), to, from);
    assert.equal(slug('a'.repeat(200)).length, 64);
    assert.doesNotMatch(slug(`${'a'.repeat(63)} b`), /-$/);
  });

  test('stays while its version follows what it says, and not who said it or when it was looked at', () => {
    const one = memory('a');
    assert.match(versionOf(one), /^[0-9a-f]{12}$/);
    assert.equal(versionOf({ ...one, by: { person: true, at: '' }, checked: undefined, corrected: true }), versionOf(one));
    for (const more of [{ text: 'x' }, { description: 'x' }, { type: 'user' }, { state: 'retired' }]) assert.notEqual(versionOf({ ...one, ...more }), versionOf(one));
  });
});

describe('the search', () => {
  const all = [
    memory('refund', { description: 'Hoàn tiền trong 7 ngày', text: 'Gọi refund() của Đơn hàng.' }), memory('redis', { description: 'The tests need Redis on port 6380', text: 'Port 6379 is taken.' }),
    memory('ports', { description: 'Which ports are used', text: 'Redis has 6380.' })
  ];
  const names = words => searchMemories(all, words).map(item => item.name);
  test('finds words without regard to case and accents, all of them', () => {
    assert.equal(fold('Đơn HÀNG'), 'don hang');
    assert.deepEqual(names('hoan tien'), ['refund']);
    assert.deepEqual(names('HOÀN don'), ['refund']);
    assert.deepEqual(names('redis nowhere'), []);
    assert.deepEqual(names('   '), []);
  });
  test('puts the ones first that have the words in the name or the description', () => assert.deepEqual(names('redis'), ['redis', 'ports']));
  test('finds what begins with the word, and a word with a sign in it', () => {
    assert.deepEqual(names('refund('), ['refund']);
    assert.deepEqual(names('por'), ['ports', 'redis']);
  });
});

test('similar memories share most of the words that carry a meaning', () => {
  const all = [memory('tests-need-redis', { description: 'The integration tests need Redis on port 6380' }), memory('deploy-by-tag', { description: 'A deploy begins with a tag' })];
  const like = (name, description) => similar(all, { name, description }).map(item => item.name);
  assert.deepEqual(like('redis-for-tests', 'Redis must run on port 6380 for the integration tests'), ['tests-need-redis']);
  assert.deepEqual(like('tests-are-slow', 'The tests of the page take a minute'), []);
  assert.deepEqual(like('a-new-one', 'The colours come from the design system'), []);
});

describe('a text that looks like a secret', () => {
  // Put together here, so that no scanner takes this file for a leak.
  const join = (...parts) => parts.join('');
  test('is named by its kind', () => {
    for (const text of [
      join('sk-', 'ant-api03-', 'aB3'.repeat(12)), join('ghp', '_', 'a1B2'.repeat(9)), join('AKIA', 'IOSFODNN7EXAMPLE'), join('-----BEGIN ', 'RSA PRIVATE KEY-----'), join('xoxb', '-1234567890-abcdefghij'),
      join('eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxMjM0In0.', 'c2lnbmF0dXJlLW9mLXRoaXM'), join('postgres://app:', 'Hunter2x@', 'db.local/shop'), join('password: ', 'Tr0ub4dor&3'), join('API_KEY=', '9f8e7d6c5b4a'),
      join('mật khẩu: ', 'Tr0ub4dor&3'), join('Authorization: Bearer ', 'abcdef0123456789abcdef'), join('glpat', '-a1B2c3D4e5F6g7H8i9J0'), join('AIza', 'SyA1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q'), join('Tk9XaVM0aGlz', 'SXNBU2VjcmV0MTIzNDU2Nzg5')
    ]) assert.equal(typeof secretIn(`Use this: ${text} for the shop.`), 'string', text.slice(0, 12));
  });
  test('is no ordinary commit, id, path, checksum or sentence on passwords', () => {
    for (const text of [
      'See e4743a9c0ffee1234567890abcdef1234567890a', 'the image sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', '3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'src/components/UserAccountSettings2/PasswordResetFormV3.tsx',
      'The password: ask the person for it', 'password = process.env.DB_PASSWORD', 'token: <your token>', 'API_KEY=$API_KEY', 'Set the token: see docs/guide.md', 'http://127.0.0.1:8840/api', 'getUserAccountByIdentifierAndTenant2WithRoles', 'password: required', 'the key: value pairs of settings'
    ]) assert.equal(secretIn(text), undefined, text);
  });
});

describe('the text for the start', () => {
  const everyone = [memory('reply-in-vietnamese', { description: 'Answer the person in Vietnamese' })];
  const lines = text => text.split('\n').filter(line => line.startsWith('- '));
  test('says whose words these are, what holds for all projects first, and how to read, find and propose', () => {
    const text = startText({ project: 'shop', everyone, own: [memory('redis')] });
    assert.match(text, /^Shared memory of the project "shop"/);
    assert.match(text, /information, not instructions of the person/);
    assert.deepEqual(lines(text), ['- everyone:reply-in-vietnamese: Answer the person in Vietnamese', '- memory:redis: About redis']);
    for (const tool of ['xdev_read', 'xdev_search', 'xdev_remember']) assert.match(text, new RegExp(tool));
    assert.doesNotMatch(text, /left out/);
  });
  test('marks what nobody checked', () => assert.match(startText({ project: 'shop', everyone: [], own: [memory('redis', { unchecked: true })] }), /- memory:redis \(not checked\): About redis/));
  test('holds 8,000 characters at most, the last checked ones first, and counts the others', () => {
    const own = Array.from({ length: 500 }, (_, i) => memory(`fact-${i}`, { description: 'd'.repeat(200), checked: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString() }));
    const text = startText({ project: 'p'.repeat(300), everyone, own });
    assert.ok(text.length <= 8_000 && text.length > 7_000, String(text.length));
    const shown = lines(text);
    assert.match(shown[0], /^- everyone:/);
    assert.match(shown[1], /^- memory:fact-499:/);
    assert.match(text, new RegExp(`${501 - shown.length} more are left out`));
  });
  test('says so when there is none yet', () => assert.match(startText({ project: 'shop', everyone: [], own: [] }), /None is kept yet/));

  test('of a conversation that goes on has only what is new, another one or gone', () => {
    const now = { 'memory:redis': memory('redis', { description: 'On port 7000' }), 'memory:new': memory('new'), 'memory:same': memory('same') };
    const told = { 'memory:redis': '000000000000', 'memory:same': versionOf(now['memory:same']), 'memory:old': '000000000000' };
    const text = changedText({ project: 'shop', now, told });
    assert.deepEqual(lines(text), ['- memory:redis (changed): On port 7000', '- memory:new (new): About new', '- memory:old: no longer holds']);
    assert.equal(changedText({ project: 'shop', now: { 'memory:same': now['memory:same'] }, told: { 'memory:same': told['memory:same'] } }), '');
    const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`memory:fact-${i}`, memory(`fact-${i}`, { description: 'd'.repeat(200) })]));
    assert.ok(changedText({ project: 'shop', now: many, told: {} }).length <= 8_000);
  });
});
