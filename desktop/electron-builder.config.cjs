const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Arch } = require('electron-builder');

// The packages of the app, each made on its own system and processor: scripts/prepare.cjs puts the Node.js and the terminal library of the computer it
// runs on into build/runtime/. Nothing is published, updated or signed with a key.

const root = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'asia.xdev.agents',
  extraMetadata: { version: root.version },
  directories: { buildResources: 'assets', output: 'dist' },
  files: ['build/app/**/*'],
  // The packager leaves out every node_modules inside a folder, so that one is named.
  extraResources: [{ from: 'build/runtime', to: 'runtime' }, { from: 'build/runtime/node_modules', to: 'runtime/node_modules' }],
  artifactName: 'xdev-agents-desktop-${version}-${os}-${arch}.${ext}',
  npmRebuild: false,
  electronLanguages: ['en-US'],
  electronDownload: { checksums: require('electron/checksums.json') },
  publish: null,
  beforePack({ electronPlatformName, arch }) {
    const { target } = JSON.parse(readFileSync(join(__dirname, 'build', 'runtime', 'runtime.json'), 'utf8')), wanted = `${electronPlatformName}-${Arch[arch]}`;
    if (target !== wanted) throw new Error(`build/runtime is for ${target}, and the package for ${wanted}.`);
  },
  // All closed: the daemon and the hooks have a Node.js of their own, so nobody needs the one in the app.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
    loadBrowserProcessSpecificV8Snapshot: false,
    // The page has no cookies, and with this on macOS would ask for the keychain at the first start.
    enableCookieEncryption: false
  },
  linux: {
    // Not xdev-agents: the .deb puts it into /usr/bin, and that is the name of the command.
    executableName: 'xdev-agents-desktop',
    // The menus of Linux do not look for a size of 1024, the one of icon.png.
    icon: 'assets/icons',
    syncDesktopName: true,
    target: ['AppImage', 'deb'],
    category: 'Development',
    synopsis: 'One app for all your coding agents',
    maintainer: 'xDev Asia <xdev-asia@users.noreply.github.com>'
  },
  // The runtime of the AppImage that needs no FUSE 2, and that does not write --no-sandbox into its menu entry.
  toolsets: { appimage: '1.0.3' },
  mac: {
    target: ['dmg'],
    category: 'public.app-category.developer-tools',
    // Without a key: `-` only puts sums into the app, without which a Mac with an Apple processor starts nothing. The Node.js keeps its own signature.
    identity: '-',
    hardenedRuntime: false,
    gatekeeperAssess: false,
    signIgnore: ['/Contents/Resources/runtime/']
  },
  dmg: { sign: false },
  win: { target: ['nsis'] },
  // For the person who installs it, without an administrator.
  nsis: { oneClick: true, perMachine: false }
};
