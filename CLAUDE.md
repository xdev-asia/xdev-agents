# xDev Agents

- New behaviour gets a spec in `docs/specs/` before code; the owner approves the spec, and every merge, push, release and deploy.
- Build and test: `npm test`. Types: `npm run types`. The page in a browser: `npm run test:web`.
- Add a line under **Unreleased** in `CHANGELOG.md` for every user-facing change.
- Never send a key to a terminal whose agent is not known to be idle: in a permission dialog Enter means yes.
- Nothing here depends on VS Code, Squad or an SDLC workflow.
