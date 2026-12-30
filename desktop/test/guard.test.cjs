const assert = require('node:assert/strict');
const { test } = require('node:test');
const { actionOf, actionUrl, allowedNavigation, allowedPermission, asksForWindow, localPage, outsideLink } = require('./load.cjs')('guard');

/** As `showWindowUrl` of src/names.ts has it. */
const showWindowUrl = 'xdev-agents-app://action/show';

const origin = 'http://127.0.0.1:8840';

test('the window goes only to the daemon it was opened for', () => {
  assert.equal(allowedNavigation('http://127.0.0.1:8840/', origin), true);
  assert.equal(allowedNavigation('http://127.0.0.1:8840/?a=1#tasks', origin), true);
  for (const url of [
    'http://127.0.0.1:8841/', 'http://localhost:8840/', 'https://127.0.0.1:8840/', 'http://127.0.0.1:8840@example.com/', 'http://user@127.0.0.1:8840/', 'https://example.com/',
    'file:///etc/passwd', 'data:text/html,x', 'javascript:alert(1)', 'blob:http://127.0.0.1:8840/1', 'about:blank', localPage, actionUrl('start'), 'nothing', ''
  ]) assert.equal(allowedNavigation(url, origin), false, url);
  assert.equal(allowedNavigation('http://127.0.0.1:8840/', undefined), false, 'no daemon, nowhere to go');
});

test('only a web address is handed to the browser of the person', () => {
  assert.equal(outsideLink('https://example.com/a?b=c#d'), 'https://example.com/a?b=c#d');
  assert.equal(outsideLink('http://example.com'), 'http://example.com/');
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'mailto:a@b.c', 'ms-settings:', 'smb://host/share', 'about:blank', '', 'x']) assert.equal(outsideLink(url), undefined, url);
});

test('the local pages ask for something with a link; nothing else is an action', () => {
  for (const action of ['start', 'retry', 'replace', 'keep']) assert.equal(actionOf(actionUrl(action)), action);
  for (const url of [localPage, `${localPage}stop`, actionUrl('stop'), actionUrl('constructor'), 'https://example.com/start', 'x', '']) assert.equal(actionOf(url), undefined, url);
});

test('the page may write text to the clipboard and show notifications, and nothing else', () => {
  for (const permission of ['clipboard-sanitized-write', 'notifications']) {
    assert.equal(allowedPermission(permission, `${origin}/`, origin), true, permission);
    assert.equal(allowedPermission(permission, 'https://example.com/', origin), false, permission);
    assert.equal(allowedPermission(permission, `${origin}/`, undefined), false, permission);
  }
  for (const permission of ['clipboard-read', 'media', 'geolocation', 'openExternal', 'fullscreen', 'display-capture', 'fileSystem', 'usb', 'unknown']) {
    assert.equal(allowedPermission(permission, `${origin}/`, origin), false, permission);
  }
});

test('only the page of the daemon brings the window to the front, and only with the one address for it', () => {
  assert.equal(asksForWindow(showWindowUrl, `${origin}/`, origin), true);
  assert.equal(asksForWindow(showWindowUrl, 'https://example.com/', origin), false);
  assert.equal(asksForWindow(showWindowUrl, `${origin}/`, undefined), false);
  for (const url of [`${showWindowUrl}?x`, 'https://example.com/', `${origin}/`, '']) assert.equal(asksForWindow(url, `${origin}/`, origin), false, url);
  assert.equal(outsideLink(showWindowUrl), undefined, 'it is no link for the browser of the person');
});
