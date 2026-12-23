import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { dataDir, readInstances } from './discovery';
import { findClaude, registeredConfig, setHooks, setPermission, unregister } from './registration';

/**
 * Runs once when VSCode restarts after the extension is uninstalled (vscode:uninstall in package.json).
 * Reverts the settings added by "Connect" and "Start activity" and deletes the files we placed. The vscode API is not available.
 */
async function main(): Promise<void> {
  const extensions = path.resolve(__dirname, '../..');
  if (otherVersionInstalled(extensions)) return; // Only replaced by another version
  // Another VS Code (Insiders, VSCodium, ...) shares ~/.claude-side-panel and the Claude Code settings: leave them while it is running Side Panel,
  // or has Side Panel installed even if it is not running now
  if (readInstances().length > 0) return;
  if (installedElsewhere(extensions)) return;

  const errors: unknown[] = [];
  const attempt = async (step: () => unknown) => {
    try {
      await step();
    } catch (e) {
      errors.push(e);
    }
  };
  await attempt(() => setHooks(false));
  await attempt(() => setPermission(false));
  await attempt(async () => {
    if (!registeredConfig()) return;
    const claude = findClaude(claudeExtension(extensions));
    if (!claude) throw new Error('Claude Code was not found, so the MCP server stays registered.');
    await unregister(claude);
  });
  // If the registration remains and server.js is deleted too, Claude Code fails to start it every time
  // Only what we put there (CLAUDE_SIDE_PANEL_HOME may name a folder that holds the user's own files), then the folder if nothing else is in it
  if (errors.length === 0) await attempt(() => removeOurFiles(dataDir()));
  for (const e of errors) console.error(e);
}

const OUR_FILES = ['server.js', 'hook.js', 'hookrun', 'hook.sh', 'hook.cmd', 'runtime.json', 'register.lock', path.join('hook', 'run.cmd')];
// Folders Side Panel fills with <pid>.json, <pid>.lock and their temporary files; only those are removed, and the folder only if it is then empty
const OUR_FOLDERS = ['instances', 'owners'];
const OUR_ENTRY = /^\d+\.(json|lock)(\.\d+\.tmp)?$/;

function removeOurFiles(dir: string): void {
  for (const name of OUR_FILES) fs.rmSync(path.join(dir, name), { force: true });
  for (const folder of OUR_FOLDERS) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(dir, folder));
    } catch {
      // Not there
    }
    for (const name of names) if (OUR_ENTRY.test(name)) fs.rmSync(path.join(dir, folder, name), { force: true });
  }
  for (const folder of ['hook', ...OUR_FOLDERS, '']) {
    try {
      fs.rmdirSync(path.join(dir, folder)); // Fails, and stays, when something else is in it
    } catch {
      // Not empty, or not there
    }
  }
}

function installed(extensions: string, prefix: string): string[] {
  let obsolete: Record<string, boolean> = {};
  try {
    obsolete = JSON.parse(fs.readFileSync(path.join(extensions, '.obsolete'), 'utf8'));
  } catch {
    // Nothing is scheduled for removal
  }
  return fs
    .readdirSync(extensions)
    .filter((name) => name.toLowerCase().startsWith(prefix) && !obsolete[name])
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

const self = () => path.basename(path.resolve(__dirname, '..'));
/** The extension ID with a trailing hyphen, e.g. "local.claude-side-panel-" for the folder "local.claude-side-panel-0.9.4" */
const prefix = () => `${self().replace(/-\d+\.\d+\.\d+.*$/, '')}-`.toLowerCase();

function otherVersionInstalled(extensions: string): boolean {
  return installed(extensions, prefix()).some((name) => name !== self());
}

/** The extension folders of the other VS Code flavours that share the home folder */
const FLAVOURS = ['.vscode', '.vscode-insiders', '.vscode-oss', '.vscode-server', '.vscode-server-insiders', '.cursor', '.windsurf', '.trae', '.positron'];

function installedElsewhere(extensions: string): boolean {
  const same = (a: string, b: string) =>
    process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
  return FLAVOURS.map((dir) => path.join(os.homedir(), dir, 'extensions'))
    .filter((dir) => !same(dir, extensions))
    .some((dir) => {
      try {
        return installed(dir, prefix()).length > 0;
      } catch {
        return false; // this flavour is not installed
      }
    });
}

function claudeExtension(extensions: string): string | undefined {
  const name = installed(extensions, 'anthropic.claude-code-').at(-1);
  return name && path.join(extensions, name);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
