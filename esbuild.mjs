import fs from 'node:fs';
import * as esbuild from 'esbuild';

const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));

const options = {
  entryPoints: {
    extension: 'src/extension.ts',
    server: 'src/server/main.ts',
    hook: 'src/hook.ts',
    uninstall: 'src/uninstall.ts',
    // Modules that do not depend on vscode, so tests can load them directly
    activity: 'src/activity.ts',
    groups: 'src/groups.ts',
    chats: 'src/chats.ts',
    discovery: 'src/discovery.ts',
    files: 'src/files.ts',
    bridge: 'src/bridge.ts',
    registration: 'src/registration.ts',
    instructions: 'src/instructions.ts',
    history: 'src/history.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  define: { VERSION: JSON.stringify(version) },
  logLevel: 'info',
};

const MERMAID = 'node_modules/mermaid/dist/mermaid.min.js';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Every installed copy of each package, also those nested inside other packages: name -> [{ dir, version }] */
function installedPackages() {
  const found = new Map();
  const walk = (modules) => {
    let names;
    try {
      names = fs.readdirSync(modules);
    } catch {
      return;
    }
    for (const entry of names) {
      if (entry.startsWith('.')) continue;
      const scoped = entry.startsWith('@');
      for (const name of scoped ? fs.readdirSync(`${modules}/${entry}`).map((n) => `${entry}/${n}`) : [entry]) {
        const dir = `${modules}/${name}`;
        if (!fs.existsSync(`${dir}/package.json`)) continue;
        const list = found.get(name) ?? [];
        list.push({ dir, version: readJson(`${dir}/package.json`).version });
        found.set(name, list);
        walk(`${dir}/node_modules`);
      }
    }
  };
  walk('node_modules');
  return found;
}

/**
 * The packages inside dist/mermaid.js, a copy of Mermaid's own prebuilt bundle (Mermaid's build, not ours, decides what it contains).
 * Its source map lists every file the bundle was built from, e.g.
 * `../../../node_modules/.pnpm/d3-path@1.0.9/node_modules/d3-path/src/path.js`, which gives the package and its version.
 * Files of Mermaid's own repository (`../src/...`, `../../parser/...`) are Mermaid and @mermaid-js/parser.
 */
function mermaidPackages() {
  const { sources } = readJson(`${MERMAID}.map`);
  const packages = new Map([[`mermaid@${readJson('node_modules/mermaid/package.json').version}`, { name: 'mermaid', version: readJson('node_modules/mermaid/package.json').version }]]);
  for (const source of sources) {
    const at = source.lastIndexOf('node_modules/');
    if (at < 0) {
      if (source.startsWith('../../parser/')) packages.set('@mermaid-js/parser', { name: '@mermaid-js/parser' });
      continue;
    }
    const name = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(source.slice(at))?.[1];
    if (!name) continue;
    // pnpm's folder: <name with + for />@<version>[_<peer dependencies or patch>]
    const store = /\.pnpm\/([^/]+)\/node_modules\/$/.exec(source.slice(0, at + 'node_modules/'.length))?.[1];
    const prefix = `${name.replace('/', '+')}@`;
    const version = store?.startsWith(prefix) ? store.slice(prefix.length).split('_')[0] : undefined;
    packages.set(`${name}@${version}`, { name, version });
  }
  return [...packages.values()];
}

/** The packages esbuild read into our own bundles */
function ourPackages(inputs) {
  const packages = new Map();
  for (const file of Object.keys(inputs)) {
    const at = file.lastIndexOf('node_modules/');
    const name = at >= 0 && /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file.slice(at))?.[1];
    if (!name) continue;
    const dir = `${file.slice(0, at)}node_modules/${name}`;
    const { version } = readJson(`${dir}/package.json`);
    packages.set(`${name}@${version}`, { name, version, dir });
  }
  return [...packages.values()];
}

/**
 * Write the licenses of every bundled library to dist/THIRD_PARTY_NOTICES.txt.
 * The text comes from the installed copy of the package (the same version when it is installed, otherwise another version of it).
 * A package that is not installed at all, or has no license file, needs licenses/<name, / replaced by +>.txt; otherwise the build fails,
 * so a library is never shipped without its notice.
 */
function writeNotices(inputs) {
  const installed = installedPackages();
  const missing = [];
  const entries = new Map();
  for (const pkg of [...ourPackages(inputs), ...mermaidPackages()]) {
    const copies = installed.get(pkg.name) ?? [];
    const copy = (pkg.dir && { dir: pkg.dir }) ?? copies.find((c) => c.version === pkg.version) ?? copies[0];
    const version = pkg.version ?? (copy && readJson(`${copy.dir}/package.json`).version);
    const key = `${pkg.name}@${version}`;
    if (entries.has(key)) continue;
    const vendored = `licenses/${pkg.name.replace('/', '+')}.txt`;
    const file = copy && fs.readdirSync(copy.dir).find((f) => /^(licen[sc]e|copying)(\.(md|txt))?$/i.test(f));
    const text = file ? fs.readFileSync(`${copy.dir}/${file}`, 'utf8') : fs.existsSync(vendored) ? fs.readFileSync(vendored, 'utf8') : undefined;
    if (!text) {
      missing.push(key);
      continue;
    }
    const meta = copy ? readJson(`${copy.dir}/package.json`) : {};
    const license = typeof meta.license === 'string' ? ` (${meta.license.replace(/^\((.*)\)$/, '$1')})` : '';
    const source = !file ? '' : meta.version !== version ? `License text from version ${meta.version} of the package.\n\n` : '';
    // A NOTICE file carries further notices, e.g. es-toolkit's for the Lodash code it contains
    const notices = copy ? fs.readdirSync(copy.dir).filter((f) => /^notice(\.(md|txt))?$/i.test(f)) : [];
    const extra = notices.map((f) => `\n\n${fs.readFileSync(`${copy.dir}/${f}`, 'utf8').trim()}`).join('');
    entries.set(key, `${pkg.name} ${version ?? ''}${license}\n\n${source}${text.trim()}${extra}\n`);
  }
  if (missing.length) throw new Error(`No license text for ${missing.join(', ')}. Add it to licenses/.`);
  const header = 'Licenses of the libraries bundled in Side Panel for Claude Code: those built into dist/*.js, and Mermaid with every library its own bundle (dist/mermaid.js) contains.\n';
  const notices = [...entries.keys()].sort((a, b) => a.localeCompare(b)).map((key) => entries.get(key));
  fs.writeFileSync('dist/THIRD_PARTY_NOTICES.txt', [header, ...notices].join(`\n${'-'.repeat(60)}\n\n`));
}

fs.mkdirSync('dist', { recursive: true });
fs.copyFileSync(MERMAID, 'dist/mermaid.js');

if (process.argv.includes('--watch')) {
  await (await esbuild.context(options)).watch();
} else {
  const { metafile } = await esbuild.build({ ...options, metafile: true });
  writeNotices(metafile.inputs);
}
