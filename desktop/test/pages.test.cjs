const assert = require('node:assert/strict');
const { test } = require('node:test');
const { failedPage, olderPage, pageHtml, stoppedPage, waitingPage } = require('./load.cjs')('pages');
const { actionOf } = require('./load.cjs')('guard');

const links = html => [...html.matchAll(/href="([^"]*)"/g)].map(([, url]) => actionOf(url));

test('a local page has no script, loads nothing and shows text as text', () => {
  const html = pageHtml(failedPage('<img src=x onerror=alert(1)> & "quotes"'));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;quotes&quot;/);
  assert.doesNotMatch(html, /<img|<script|\son\w+=\S*"/);
  assert.match(html, /default-src 'none'/);
  for (const page of [waitingPage('Starting'), failedPage('x'), stoppedPage(), olderPage('0.1.0', '0.2.0')]) assert.doesNotMatch(pageHtml(page), /https?:|<script|src=/);
});

test('each page offers what can be done about it', () => {
  assert.deepEqual(links(pageHtml(waitingPage('Starting'))), []);
  assert.deepEqual(links(pageHtml(stoppedPage())), ['start']);
  assert.deepEqual(links(pageHtml(failedPage('x'))), ['retry']);
  const older = pageHtml(olderPage('0.1.0', '0.2.0'));
  assert.deepEqual(links(older), ['replace', 'keep']);
  assert.match(older, /0\.1\.0[\s\S]*0\.2\.0/);
});
