/** The pages of the app itself, for when there is no page of the daemon to show. They have no script and load nothing. */
import { appName } from '../../src/names';
import { actionUrl, type Action } from './guard';

export interface LocalPage {
  title: string;
  text: string;
  /** What went wrong, in the words of the program that said so. */
  detail?: string;
  actions: { action: Action; label: string }[];
}

export const waitingPage = (title: string, text = ''): LocalPage => ({ title, text, actions: [] });

export const failedPage = (detail: string): LocalPage => ({
  title: `${appName} could not be opened`, text: 'Terminals that were open are not touched by this.', detail, actions: [{ action: 'retry', label: 'Try again' }]
});

export const stoppedPage = (): LocalPage => ({
  title: 'The daemon is stopped',
  text: 'Without it there is no page, and tasks and messages wait. Terminals that are open go on with their agents, and are here again once it runs.',
  actions: [{ action: 'start', label: 'Start the daemon' }]
});

export const olderPage = (running: string, own: string): LocalPage => ({
  title: 'An older daemon is running',
  text: `It has version ${running}, and this app brings ${own}. Starting it again takes a few seconds. Terminals that are open go on with their agents.`,
  actions: [{ action: 'replace', label: `Start it again with ${own}` }, { action: 'keep', label: `Go on with ${running}` }]
});

const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const pagePolicy = `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/** Dark, as the page of the daemon is at first: one follows the other in the same window. */
const style = `
:root { color-scheme: dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.5 system-ui, sans-serif; background: #0d0e12; color: #e6e9f0; }
main { max-width: 34rem; padding: 2rem; }
h1 { font-size: 1.4rem; margin: 0 0 .5rem; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: .75rem; border-radius: 6px; background: #1b2333; }
a { display: inline-block; margin: .75rem .5rem 0 0; padding: .5rem 1rem; border-radius: 6px; border: 1px solid #2563eb; color: inherit; text-decoration: none; }
a:first-of-type { background: #2563eb; color: #fff; }
a:focus-visible { outline: 3px solid #f59e0b; outline-offset: 2px; }`;

export function pageHtml(page: LocalPage): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${pagePolicy.replace(` frame-ancestors 'none'`, '')}">
<title>${appName}</title>
<style>${style}
</style>
</head>
<body>
<main>
<h1>${escaped(page.title)}</h1>
${page.text ? `<p>${escaped(page.text)}</p>\n` : ''}${page.detail ? `<pre>${escaped(page.detail)}</pre>\n` : ''}${page.actions.map(({ action, label }) => `<a href="${actionUrl(action)}">${escaped(label)}</a>`).join('\n')}
</main>
</body>
</html>
`;
}
