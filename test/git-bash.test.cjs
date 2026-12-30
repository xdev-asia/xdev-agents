const assert = require('node:assert/strict');
const { test } = require('node:test');
const { gitBash } = require('../dist/git-bash.js');

const beside = 'C:\\Program Files\\Git\\bin\\bash.exe', named = 'D:\\tools\\bash.exe';
const exists = file => [beside, named].includes(file);
const git = where => () => where;
const usual = git('C:\\Program Files\\Git\\cmd\\git.exe');

test('the bash of Claude Code on Windows is the one CLAUDE_CODE_GIT_BASH_PATH names, else the one beside git', () => {
  assert.equal(gitBash({ CLAUDE_CODE_GIT_BASH_PATH: named }, usual, exists, 'win32'), named);
  assert.equal(gitBash({ claude_code_git_bash_path: named }, usual, exists, 'win32'), named, 'Windows reads the name of a variable in any case');
  assert.equal(gitBash({ CLAUDE_CODE_GIT_BASH_PATH: 'D:\\gone\\bash.exe' }, usual, exists, 'win32'), undefined, 'a variable that names no file is not replaced by a guess');
  assert.equal(gitBash({ CLAUDE_CODE_GIT_BASH_PATH: '' }, usual, exists, 'win32'), beside, 'an empty variable is no variable');
  for (const where of ['cmd', 'bin', 'mingw64\\bin']) {
    assert.equal(gitBash({}, git(`C:\\Program Files\\Git\\${where}\\git.exe`), exists, 'win32'), beside, where);
  }
});

test('without a bash beside git, without git, and on other systems there is none', () => {
  assert.equal(gitBash({}, git('C:\\Tools\\PortableGit\\cmd\\git.exe'), exists, 'win32'), undefined);
  assert.equal(gitBash({}, () => { throw new Error('git was not found on PATH.'); }, exists, 'win32'), undefined);
  assert.equal(gitBash({ CLAUDE_CODE_GIT_BASH_PATH: named }, git('/usr/bin/git'), () => true, 'linux'), undefined);
});
