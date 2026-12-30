# xDev Agents

- New behaviour gets a spec in `docs/specs/` before code; the owner approves the spec, and every merge, push, release and deploy.
- Build and test: `npm test`. Types: `npm run types`. The page in a browser: `npm run test:web`.
- Add a line under **Unreleased** in `CHANGELOG.md` for every user-facing change.
- Never send a key to a terminal whose agent is not known to be idle: in a permission dialog Enter means yes.
- Nothing here depends on VS Code, Squad or an SDLC workflow.

## Fewer tokens

- To find or understand code, ask CodeGraph before grep or whole files: `codegraph explore "<symbols or a question>"`. Before a change of something shared: `codegraph impact <symbol>`. For words in strings and comments use grep.
- The index is `.codegraph/`, not committed. `codegraph init` builds it once in each checkout, worktrees too. Its telemetry stays off (`codegraph telemetry off`).
- RTK shortens the output of shell commands by itself (`rtk init -g`), but not that of `npm test`: write that to a file, and read the summary and the failures. When a short output is of no use: `rtk bypass <command>`. Never make a patch from its output: `git diff` is cut there, so use `/usr/bin/git diff`.
- In a test, never give an element of the page to `assert.equal`: when it fails, node prints all of jsdom and takes many GB. Compare a text or a boolean, and wait with `until` after a click.

## Skills

Superpowers is for the process: `brainstorming` before a spec, `test-driven-development`, and `verification-before-completion`. Specs go in `docs/specs/`, not in its own folder.

For the page (`src/web/`), read the one for the work first. Where two differ, `xdev-ui-*` wins.

| Work | Skill |
| --- | --- |
| A screen, a list, a form, a dialog | `xdev-ui-design`, `xdev-ui-admin`; `ui-ux-design` for the first start and the sign-in |
| Accounts and what connects to a provider | `integrations-ux` |
| Settings | `settings-page-design` |
| Motion | `xdev-ui-motion`, `interface-motion` |
| Keyboard, contrast, screen readers | `xdev-ui-ux-standards` |
| Better or checked before a commit | `xdev-ui-improve`, `xdev-ui-review` |

They are copies in `.claude/skills/`: `xdev-ui-*` from the package (`npx xdev-ui-skills install --force` after a new version of `@xdev-asia/ui`), the others from [xdev-asia/skills](https://github.com/xdev-asia/skills). Change them there.
