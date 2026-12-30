const { readFileSync } = require('node:fs');

// The text of a release, for the CI: `node scripts/release-notes.cjs v0.1.0` in the root prints the part "## 0.1.0" of CHANGELOG.md. It ends with an
// error when the tag is not that of the version in package.json, or when there is no text, so a wrong tag makes no release.

function releaseNotes({ tag, version, changelog }) {
  if (tag !== `v${version}`) throw new Error(`The tag is ${tag}, and package.json has the version ${version}: its tag is v${version}.`);
  const lines = changelog.split(/\r?\n/), from = lines.indexOf(`## ${version}`), rest = from < 0 ? [] : lines.slice(from + 1), to = rest.findIndex(line => line.startsWith('## '));
  const text = (to < 0 ? rest : rest.slice(0, to)).join('\n').trim();
  if (!text) throw new Error(`CHANGELOG.md has nothing under "## ${version}".`);
  return text;
}

module.exports = { releaseNotes };

if (require.main === module) {
  try {
    console.log(releaseNotes({ tag: process.argv[2], version: JSON.parse(readFileSync('package.json', 'utf8')).version, changelog: readFileSync('CHANGELOG.md', 'utf8') }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
