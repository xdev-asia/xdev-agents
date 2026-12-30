/**
 * The page the daemon serves at `/`: a root element and the bundle of `src/web/`, built by `scripts/build.cjs` into `dist/web/`. No
 * inline script, so the page runs under its CSP (`shellCsp` in http.ts); the bundle holds the code that trades the one-time code,
 * proves the daemon, and opens `/ws` (`src/web/session.ts`).
 */
import { appName } from '../names';

/** The only files of `dist/web/` the daemon serves, under `/web/`. */
export const webAssets = ['app.js', 'app.css'] as const;
export const webPath = '/web/';

export const shellHtml = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${appName}</title>
<link rel="stylesheet" href="${webPath}app.css">
<script src="${webPath}app.js" defer></script>
</head>
<body>
<div id="root"></div>
<noscript>${appName} needs JavaScript.</noscript>
</body>
</html>
`;
