# The desktop app

The page of the daemon in a window of its own (Electron), for Linux, Windows and macOS. In the root, run `npm ci` first, then here `npm ci`.

| Command | Does |
| --- | --- |
| `npm start` | Prepares `build/` and starts the app from the repository |
| `npm test` | Types and the tests that need no window; the ones that start a daemon need `npm run app` first |
| `npm run test:app` | Starts the real app with folders of its own, after `npm run app`; with `-- --packed` the one of `build:dir` |
| `npm run build:dir` | The unpacked app in `dist/` |
| `npm run build` | The packages in `dist/`: AppImage and deb, dmg, or the installer of Windows |

- A package is made on the system and the processor it is for. Nothing is signed with a key, so Windows and macOS warn before the first start, and the app does not update itself.
- The CI makes the packages after each push to `main`; how a release is made stands in [README.md](../README.md#releases).
- The app brings a Node.js of its own (`scripts/node.json`) and copies it with the daemon to `<data folder>/runtime/`, where the daemon, the terminals and the hooks run on. They go on when the app ends. **Stop the daemon** in the app menu ends the daemon, and with its box ticked the terminals too; do that before you remove the app.
- An AppImage cannot use the sandbox of the browser engine on Ubuntu 24.04 and newer, and the app does not run without it. Use the deb there.
