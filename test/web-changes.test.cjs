const assert = require('node:assert/strict');
const { test, describe, after } = require('node:test');
const { loadPage, until } = require('../e2e/web-harness.cjs');
const { sample, sampleChanges, startStandIn } = require('./agents-stand-in.cjs');
const view = require('../dist/web/changes-view.js');

// What an agent changed and the merge: the words and lines of src/web/changes-view.ts, and the pane of the built page in jsdom against the
// stand-in. How it looks and the way with the keyboard are in e2e/run-agents-web.cjs.

const agent = (state, more = {}) => ({ id: 'a', name: 'web', provider: 'claude', accountName: 'Work', project: '/p', folder: '/w', worktree: { path: '/w', branch: 'xdev/agent/web' }, status: { state, since: 0 }, ...more });

describe('the lines of a diff', () => {
  const short = text => view.diffLines(text).map(line => [line.kind, line.old, line.new, line.text]);

  test('have the numbers before and after the change', () => {
    assert.deepEqual(short('@@ -3,3 +3,4 @@ function a()\n one\n-two\n+2\n+2b\n three\n@@ -20 +21 @@\n-x\n+y'), [
      ['part', undefined, undefined, '@@ -3,3 +3,4 @@ function a()'], ['same', 3, 3, 'one'], ['removed', 4, undefined, 'two'], ['added', undefined, 4, '2'], ['added', undefined, 5, '2b'], ['same', 5, 6, 'three'],
      ['part', undefined, undefined, '@@ -20 +21 @@'], ['removed', 20, undefined, 'x'], ['added', undefined, 21, 'y']
    ]);
    assert.deepEqual(view.diffLines(''), []);
  });

  test('a line of the file that looks like a part of a diff stays a line of the file', () => {
    assert.deepEqual(short('@@ -1,2 +1,2 @@\n--- a/x\n+++ b/x\n @@ -9,9 +9,9 @@').slice(1), [['removed', 1, undefined, '-- a/x'], ['added', undefined, 1, '++ b/x'], ['same', 2, 2, '@@ -9,9 +9,9 @@']]);
  });

  test('an empty line, one that was cut, and a file without a new line at its end', () => {
    assert.deepEqual(short('@@ -1,3 +1,3 @@\n a\n\n-b\n\\ No newline at end of file\n+b\n').slice(1), [
      ['same', 1, 1, 'a'], ['same', 2, 2, ''], ['removed', 3, undefined, 'b'], ['note', undefined, undefined, 'No new line at the end of the file'], ['added', undefined, 3, 'b']
    ]);
    assert.deepEqual(short('@@ -1,9 +1,9 @@\n a\n+hal').slice(1), [['same', 1, 1, 'a'], ['added', undefined, 2, 'hal']]);
  });

  test('the ends of lines of Windows show only where they are not the same everywhere', () => {
    assert.deepEqual(view.diffLines('@@ -1 +1 @@\n-a\r\n+b\r').slice(1).map(line => view.plainText(line.text)), ['a', 'b']);
    assert.deepEqual(view.diffLines('@@ -1 +1 @@\n-a\n+a\r').slice(1).map(line => view.plainText(line.text)), ['a', 'a␍']);
  });

  test('characters that turn the direction or are not seen are named', () => {
    assert.equal(view.plainText('a\u202egnp\u2069\u200b\tb\u0000\u001b[1m'), 'a[U+202E]gnp[U+2069][U+200B]\tb[U+0000][U+001B][1m');
    assert.equal(view.plainText('Giỏ hàng 👩‍💻'), 'Giỏ hàng 👩‍💻', 'a joiner of an emoji is none of them');
  });
});

describe('the words for the agent', () => {
  test('a line by its number now, and a removed one by the number and the name it had', () => {
    const [, same, removed, added] = view.diffLines('@@ -8,2 +9,2 @@\n a\n-b\n+c');
    const file = { path: 'src/new.js', from: 'src/old.js' };
    assert.equal(view.mention(file, same), 'src/new.js:9 ');
    assert.equal(view.mention(file, added), 'src/new.js:10 ');
    assert.equal(view.mention(file, removed), 'src/old.js:9 (before the change) ');
    assert.equal(view.mention({ path: 'my docs/a.md' }, same), '"my docs/a.md":9 ');
    assert.equal(view.mention({ path: 'a\nb' }, same), '"a\\nb":9 ');
  });

  test('go to the end of what was typed, each in its own line unless a space says otherwise', () => {
    assert.equal(view.withMention('', 'a:1 '), 'a:1 ');
    assert.equal(view.withMention('Look at ', 'a:1 '), 'Look at a:1 ');
    assert.equal(view.withMention('a:1 rename it', 'b:2 '), 'a:1 rename it\nb:2 ');
  });

  test('a conflict is a task that names the files as far as a message has room', () => {
    const words = view.resolveWords({ files: ['a.js', 'b.js'], branch: 'xdev/agent/web', into: 'main' });
    assert.match(words, /xdev\/agent\/web cannot be merged into main.*\n- a\.js\n- b\.js\nMerge main into your branch.*run the tests, and commit\.$/);
    const many = view.resolveWords({ files: Array.from({ length: 900 }, (_, index) => `src/folder/file-${index}.js`), branch: 'b', into: 'main' });
    assert.ok(many.length <= 8_000 && many.length > 7_000, String(many.length));
    assert.match(many, /\n- \d+ more\nMerge main/);
    assert.match(view.resolveWords({ files: ['x'.repeat(9_000)], branch: 'b', into: 'main' }), /\n- 1 file\n/);
  });

  test('are typed by the person where the page has no message field', () => {
    assert.equal(view.byHand(agent('idle')), undefined);
    assert.deepEqual(view.byHand(agent('unknown', { provider: 'codex' })), { text: 'Type this in the terminal of web:', type: true });
    assert.match(view.byHand(agent('stopped', { provider: 'codex' })).text, /^Start web and type/);
    assert.deepEqual(view.byHand(agent('stopped', { accountName: undefined })), { text: 'The account of web was removed, so nobody can ask it. Do it yourself in /w.', type: false });
  });
});

describe('the offer to merge', () => {
  test('follows the daemon, and the state of the agent when that is newer', () => {
    const changes = { into: 'main', tip: 't', files: [], total: {} };
    assert.deepEqual(view.mergeOffer(agent('idle'), changes), { into: 'main' });
    assert.deepEqual(view.mergeOffer(agent('stopped'), changes), { into: 'main' });
    assert.match(view.mergeOffer(agent('working'), changes).text, /done with this turn/);
    assert.match(view.mergeOffer(agent('unknown'), changes).text, /^Stop web/);
    assert.ok(view.mergeOffer(agent('idle'), { ...changes, into: undefined }).text);
    assert.deepEqual(view.mergeOffer(agent('idle'), { ...changes, noMerge: { why: 'commit', text: 'Not committed.' } }), { text: 'Not committed.', commit: true });
    assert.deepEqual(view.mergeOffer(agent('idle'), { ...changes, noMerge: { why: 'project', text: 'Changes there.' } }), { text: 'Changes there.' });
  });
});

describe('the Changes pane', () => {
  let daemon, page;
  const started = [];
  const doc = () => page.window.document;
  /** While the list is read the button takes no click. */
  const refresh = async () => page.click(await until(() => {
    const button = page.button('Refresh');
    return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.getAttribute('aria-busy') !== 'true' && button;
  }, 'Refresh, not busy'));
  const words = element => element.textContent.replace(/\s+/g, ' ');
  const tab = name => doc().querySelector(`#agent-pane-tab-${name}`);
  const pane = () => doc().querySelector('#agent-pane-panel-changes');
  const file = path => [...pane().querySelectorAll('.app-file')].find(item => item.textContent.includes(path));
  const line = (path, number) => [...file(path).closest('li').querySelectorAll('[data-line]')].find(item => item.getAttribute('aria-label') === number);
  const box = () => doc().querySelector('.app-message textarea');
  const calls = path => daemon.calls.filter(item => item.path === path).map(item => item.body);
  const looks = () => calls('/api/agents/changes').length;
  const idle = { status: { state: 'idle', since: Date.now() - 60_000 } };

  /** The page of an agent with its changes; `change` adapts what the stand-in begins with. */
  async function open(name, change = () => {}, wait = true) {
    const data = { ...sample(), changes: sampleChanges() };
    change(data);
    daemon = await startStandIn(data);
    page = loadPage(daemon.url, daemon.port, { realSockets: true });
    started.push({ daemon, page });
    page.click(await until(() => [...doc().querySelectorAll('button')].find(item => item.getAttribute('aria-label') === `Open ${name}`), `the agent ${name}`));
    if (!wait) return;
    page.click(await until(() => tab('changes'), 'the tab'));
    await until(() => pane().querySelector('.app-files') || /changed nothing/.test(words(pane())), 'the list');
  }
  after(async () => { for (const { daemon: server, page: shown } of started) { assert.deepEqual(shown.errors, []); shown.close(); await server.stop(); } });

  test('is there for an agent with a worktree, reads nothing before it is opened, and leaves the terminal as it is', async () => {
    await open('leader', undefined, false);
    await until(() => doc().querySelector('.app-agent-terminal'), 'the page of the leader');
    assert.equal(tab('changes'), null, 'it works in the folder of the project');

    await open('web', undefined, false);
    const screen = await until(() => doc().querySelector('.xterm-rows'), 'the terminal');
    assert.equal(looks(), 0);
    assert.equal(words(tab('changes')), 'Changes');
    page.click(tab('changes'));
    await until(() => words(tab('changes')) === 'Changes5', 'the number of files');
    assert.equal(doc().querySelector('#agent-pane-panel-terminal').hidden, true);
    page.click(tab('terminal'));
    await until(() => !doc().querySelector('#agent-pane-panel-terminal').hidden, 'the terminal again');
    assert.equal(doc().querySelector('.xterm-rows'), screen, 'the same terminal');
    assert.equal(page.sockets.filter(socket => /\/term\//.test(socket.address)).length, 1, 'with the same stream');
    assert.equal(words(tab('changes')), 'Changes', 'web works, so the number is not known any more');
  });

  test('lists what changed in words, and a file opens with its lines as text', async () => {
    await open('web');
    assert.deepEqual([...pane().querySelectorAll('.app-file')].map(item => [words(item.querySelector('.app-file-kind')), words(item.querySelector('.app-file-path'))]), [
      ['Changed', 'src/checkout/Page.tsx'], ['New', 'src/checkout/cards.ts'], ['Deleted', 'src/form/legacy-fields.tsx'], ['Renamed', 'src/form/Field.tsxfrom src/form/Input.tsx'],
      ['New', 'public/images/cards/a-long-name-of-a-picture-that-somebody-exported-from-another-program@2x.png']
    ]);
    assert.match(words(pane()), /5 files.*left main, with what is not committed yet/);
    const button = file('cards.ts');
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    page.click(button);
    await until(() => line('cards.ts', 'Line 1, added'), 'the lines');
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(calls('/api/agents/changes/file'), [{ agent: 'agent-web', path: 'src/checkout/cards.ts' }]);
    const text = words(button.closest('li'));
    assert.match(text, /<b>The<\/b> saved cards/);
    assert.match(text, /\[U\+202E\]gnp\.exe\[U\+202C\] is a file/, 'a character that turns the direction is named');
    assert.equal(button.closest('li').querySelector('b'), null);
    page.click(file('legacy-fields'));
    await until(() => line('legacy-fields', 'Line 2 before the change, removed'), 'the lines of a deleted file');
    assert.match(words(file('legacy-fields').closest('li')), /No new line at the end of the file/);
    page.click(file('Field.tsx'));
    await until(() => /Only its name changed\./.test(words(pane())), 'a file that only moved');
    page.click(file('.png'));
    await until(() => /This is a binary file/.test(words(pane())), 'a binary one');
    assert.deepEqual(calls('/api/agents/changes/file')[2], { agent: 'agent-web', path: 'src/form/Field.tsx', from: 'src/form/Input.tsx' });
    page.click(button);
    await until(() => !line('cards.ts', 'Line 1, added'), 'the file closed');
  });

  test('a line goes to the end of the message, which keeps its task', async () => {
    await open('web');
    page.type(box(), 'Two things:');
    page.click(file('Page.tsx'));
    const first = await until(() => line('Page.tsx', 'Line 3, added'), 'the lines');
    assert.equal([...pane().querySelectorAll('[data-line]')].filter(item => item.tabIndex === 0).length, 1, 'one stop for Tab');
    page.click(first);
    await until(() => box().value === 'Two things:\nsrc/checkout/Page.tsx:3 ' && doc().activeElement === box(), 'the line in the field, with the focus');
    assert.equal(box().selectionStart, box().value.length);
    page.type(box(), `${box().value}is not needed`);
    page.click(line('Page.tsx', 'Line 2 before the change, removed'));
    await until(() => /is not needed\nsrc\/checkout\/Page\.tsx:2 \(before the change\) $/.test(box().value), 'the second line');
    page.click(page.button('Send'));
    await until(() => calls('/api/tasks/reply').length === 1, 'the reply');
    assert.equal(calls('/api/tasks/reply')[0].task, 'task-3', 'on the task of the agent');
  });

  test('a long file is drawn in parts, and one that was cut says so', async () => {
    const text = `@@ -0,0 +1,2500 @@\n${Array.from({ length: 2_500 }, (_, index) => `+line ${index + 1}`).join('\n')}`;
    await open('docs', data => { Object.assign(data.changes['agent-docs'].files[0], { text, cut: true }); data.changes['agent-docs'].total = 1_200; });
    assert.match(words(pane()), /1200 files.*The first 2 of 1,200 files are shown/);
    page.click(file('refunds.md'));
    await until(() => page.button('Show 1,000 more of 2,501 lines'), 'the rest');
    assert.match(words(pane()), /This is only the beginning/);
    assert.equal(pane().querySelectorAll('.app-diff-line').length, 1_000);
    page.click(page.button('Show 1,000 more of 2,501 lines'));
    page.click(await until(() => page.button('Show 501 more of 2,501 lines'), 'the last part'));
    await until(() => pane().querySelectorAll('.app-diff-line').length === 2_501, 'all lines');
  });

  test('is read again when the agent is done with a turn, with Refresh and when it comes back, and an older answer does not win', async () => {
    await open('web');
    page.click(file('cards.ts'));
    await until(() => line('cards.ts', 'Line 1, added'), 'the lines');
    assert.equal(looks(), 1);
    const own = daemon.state.changes['agent-web'];
    own.files[1].text = '@@ -0,0 +1 @@\n+other';
    daemon.changeAgent('agent-web', idle);
    await until(() => looks() === 2 && /other/.test(words(file('cards.ts').closest('li'))), 'the list and the open file, read again');
    await refresh();
    await until(() => looks() === 3, 'Refresh');
    page.click(tab('terminal'));
    await until(() => pane().hidden, 'the terminal');
    assert.equal(words(tab('changes')), 'Changes5', 'an idle agent changes nothing, so the number stays');
    page.click(tab('changes'));
    await until(() => looks() === 4, 'back');
    assert.ok(/other/.test(words(file('cards.ts').closest('li'))), 'the file is still open');

    // The answer to the first of two looks comes after the one to the second.
    const real = page.window.fetch, held = [];
    page.window.fetch = (path, init) => { const answer = real(path, init); return path === '/api/agents/changes' && !held.length ? new Promise(done => held.push(() => done(answer))) : answer; };
    await refresh();
    await until(() => looks() === 5, 'the look that waits');
    own.files = own.files.slice(0, 2);
    // A turn that is over before the page drew it once.
    daemon.changeAgent('agent-web', { status: { state: 'working', since: Date.now() } });
    daemon.changeAgent('agent-web', { status: { state: 'idle', since: Date.now() } });
    await until(() => words(tab('changes')) === 'Changes2', 'the newer answer');
    held[0]();
    await new Promise(done => setTimeout(done, 100));
    assert.equal(words(tab('changes')), 'Changes2');
  });

  test('a look that fails keeps the list and says so', async () => {
    await open('docs');
    daemon.refuse('/api/agents/changes', 504, 'git did not answer in time.');
    await refresh();
    await until(() => /The changes could not be read again.*What is shown may be old\. git did not answer in time\./.test(words(pane())), 'the reason');
    assert.ok(file('refunds.md'));
    page.click(page.button('Try again'));
    await until(() => !/could not be read/.test(words(pane())), 'the list of now');
    daemon.refuse('/api/agents/changes/file', 404, 'This file has no changes any more.');
    page.click(file('refunds.md'));
    await until(() => /The text of this file did not load.*no changes any more/.test(words(pane())), 'the reason of a file');
  });

  test('Merge asks once, naming both branches, and then says what was made', async () => {
    await open('docs');
    page.click(page.button('Merge into main'));
    const dialog = await until(() => page.dialog(), 'the question');
    assert.match(words(dialog), /Merge into main\?.*xdev\/agent\/docs, 2 files, goes into main.*\/home\/me\/code\/handbook.*Nothing is pushed, and the branch of docs stays\./);
    assert.equal(calls('/api/agents/merge').length, 0);
    page.click(page.button('Merge', dialog));
    await until(() => !page.dialog() && /docs changed nothing/.test(words(pane())), 'the merge and a new look');
    assert.deepEqual(calls('/api/agents/merge'), [{ agent: 'agent-docs', tip: '2'.repeat(40), into: 'main' }], 'not into another branch than the one of the question');
    assert.match(page.text(), /Merged into main\..*3333333333.*not pushed/);
    assert.equal(page.button('Merge into main'), undefined);
    await until(() => words(tab('changes')) === 'Changes', 'a tab without a number');
  });

  test('a merge of what is not the newest is refused in the question, and the list is read again', async () => {
    await open('docs');
    daemon.state.changes['agent-docs'].tip = '4'.repeat(40);
    page.click(page.button('Merge into main'));
    page.click(page.button('Merge', await until(() => page.dialog(), 'the question')));
    await until(() => /This did not work.*newer commit/.test(words(page.dialog())), 'the reason');
    await until(() => looks() === 2, 'a new look');
    page.click(page.button('Cancel', page.dialog()));
    await until(() => !page.dialog(), 'the dialog closed');
    daemon.changeAgent('agent-docs', { status: { state: 'working', since: Date.now() } });
    await until(() => /It can be merged when docs is done with this turn/.test(words(pane())) && !page.button('Merge into main'), 'no merge while it works');
  });

  test('Ask to commit replies on the task of the agent, or makes one, and waits for the end of its turn', async () => {
    await open('web', data => { data.agents.find(item => item.name === 'web').status = idle.status; });
    assert.match(words(pane()), /not committed yet, and a merge takes only what is/);
    assert.equal(page.button('Merge into main'), undefined);
    page.click(page.button('Ask to commit'));
    await until(() => /web was asked to commit\. The list is read again when it is done\./.test(words(pane())), 'the word about it');
    assert.deepEqual(calls('/api/tasks/reply'), [{ task: 'task-3', text: view.commitWords }]);
    assert.equal(page.button('Ask to commit'), undefined, 'not twice');
    delete daemon.state.changes['agent-web'].uncommitted;
    daemon.changeAgent('agent-web', { status: { state: 'working', since: Date.now() } });
    daemon.changeAgent('agent-web', { status: { state: 'needs', since: Date.now(), detail: 'Allow "git commit"?' } });
    await until(() => words(tab('terminal')) === 'Terminalasks', 'the question is in the terminal');
    daemon.changeAgent('agent-web', idle);
    await until(() => page.button('Merge into main'), 'the merge');

    await open('web', data => { data.tasks = []; data.agents.find(item => item.name === 'web').status = { state: 'stopped', since: 1 }; });
    page.click(page.button('Ask to commit'));
    await until(() => calls('/api/tasks/add').length === 1, 'a new task');
    assert.equal(calls('/api/tasks/add')[0].agent, 'agent-web');
    await until(() => /web is stopped\. A message goes out when it was started/.test(words(pane())), 'when it goes out');
  });

  test('a conflict names the files, and Ask to resolve makes it a task of the agent', async () => {
    await open('docs', data => { data.changes['agent-docs'].conflict = ['docs/index.md']; });
    page.click(page.button('Merge into main'));
    page.click(page.button('Merge', await until(() => page.dialog(), 'the question')));
    await until(() => !page.dialog() && /Not merged: there is a conflict.*docs and main changed the same lines\. The folder of the project is as it was\.docs\/index\.md/.test(words(pane())), 'the conflict');
    assert.equal(page.button('Merge into main'), undefined);
    page.click(tab('terminal'));
    await until(() => pane().hidden, 'the terminal');
    page.click(tab('changes'));
    await until(() => looks() === 2, 'a new look');
    assert.ok(page.button('Ask to resolve'), 'it is still there after a look at the terminal');
    page.click(page.button('Ask to resolve'));
    await until(() => calls('/api/tasks/reply').length === 1, 'the message');
    assert.match(calls('/api/tasks/reply')[0].text, /xdev\/agent\/docs cannot be merged into main.*\n- docs\/index\.md\nMerge main into your branch/);
    await until(() => /docs was asked to resolve it/.test(words(pane())), 'the word about it');
    await refresh();
    await until(() => page.button('Merge into main'), 'another try');
  });

  test('a Codex agent gets no message from here: the words are there to type', async () => {
    await open('tests', data => { data.changes['agent-tests'] = { ...data.changes['agent-web'], branch: 'xdev/agent/tests' }; data.agents.find(item => item.name === 'tests').status = { state: 'stopped', since: 1 }; });
    assert.match(words(pane()), new RegExp(`Start tests and type this in its terminal: ?${view.commitWords.replace('.', '\\.')}`));
    assert.equal(page.button('Ask to commit'), undefined);
    page.click(file('Page.tsx'));
    await until(() => pane().querySelector('.app-diff-line'), 'the lines');
    assert.equal(pane().querySelector('[data-line]'), null, 'no field, so no button that writes into it');
    assert.equal(pane().querySelector('[data-kind="removed"] [role="img"]').getAttribute('aria-label'), 'removed');
  });
});
