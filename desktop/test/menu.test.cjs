const assert = require('node:assert/strict');
const { test } = require('node:test');
const { menuTemplate } = require('./load.cjs')('menu');

const items = template => template.flatMap(menu => menu.submenu);
const labelled = (template, label) => items(template).find(item => item.label?.startsWith(label));

for (const platform of ['linux', 'win32', 'darwin']) {
  test(`${platform}: the first menu has the name of the app, and in it the way back in that the page names`, () => {
    const done = [], template = menuTemplate(platform, { signIn: () => done.push('sign in'), stop: () => done.push('stop') });
    assert.equal(template[0].label, 'xDev Agents');
    const signIn = template[0].submenu.find(item => item.label === 'Sign in again');
    signIn.click();
    labelled(template, 'Stop the daemon').click();
    assert.deepEqual(done, ['sign in', 'stop']);
    for (const role of ['quit', 'copy', 'paste', 'reload', 'zoomIn', 'zoomOut', 'resetZoom']) assert.ok(items(template).some(item => item.role === role), role);
    assert.ok(!items(template).some(item => /dev/i.test(item.role ?? '')), 'no developer tools');
  });
}

test('outside macOS no key of a terminal is taken by the menu', () => {
  for (const platform of ['linux', 'win32']) {
    for (const item of items(menuTemplate(platform, {}))) {
      if (!item.role && !item.accelerator) continue;
      // A role brings a key of its own unless one is given here: Ctrl+C, Ctrl+V, Ctrl+R, Ctrl+W and Ctrl+Q all mean something to a shell.
      assert.ok(item.accelerator, `${item.role} has a key given here`);
      assert.doesNotMatch(item.accelerator, /^(Ctrl|CmdOrCtrl|CommandOrControl)\+[A-Z]$/, `${item.role}: ${item.accelerator}`);
    }
  }
});
