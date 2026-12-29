const assert = require('node:assert/strict');
const { test } = require('node:test');
const { actionOf, actionUrl, allowedNavigation, allowedPermission, localPage, outsideLink } = require('./load.cjs')('guard');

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

test('the page may write text to the clipboard, and nothing else', () => {
  assert.equal(allowedPermission('clipboard-sanitized-write', `${origin}/`, origin), true);
  assert.equal(allowedPermission('clipboard-sanitized-write', 'https://example.com/', origin), false);
  assert.equal(allowedPermission('clipboard-sanitized-write', `${origin}/`, undefined), false);
  for (const permission of ['clipboard-read', 'notifications', 'media', 'geolocation', 'openExternal', 'fullscreen', 'display-capture', 'fileSystem', 'usb', 'unknown']) {
    assert.equal(allowedPermission(permission, `${origin}/`, origin), false, permission);
  }
});
