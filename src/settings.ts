import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { writeAtomic } from './files';
import { THEMES } from './appearance';
import { instructionsFile } from './instructions';

/** The settings the pane's settings screen can change, and whether a value fits */
const EDITABLE: Record<string, (value: unknown) => boolean> = {
  autoReveal: (v) => typeof v === 'boolean',
  notify: (v) => typeof v === 'boolean',
  showSubagents: (v) => typeof v === 'boolean',
  followActiveChat: (v) => typeof v === 'boolean',
  theme: (v) => (THEMES as readonly unknown[]).includes(v),
};
/** More than this is not given to Claude (see instructions.ts); the screen does not save it either */
const MAX_PROMPT = 20_000;

export interface SettingsData {
  values: Record<string, unknown>;
  /** The user's instructions to Claude as in the file, comments included. Empty when there is no file */
  prompt: string;
  /** Set after a save: whether it worked, or 'conflict' when the file is no longer what the text was based on */
  saved?: boolean | 'conflict';
}

/** The instructions file as a textarea holds it: without a byte order mark, with LF line ends */
function readPrompt(): string {
  try {
    return fs.readFileSync(instructionsFile(), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  } catch {
    return ''; // No file yet
  }
}

export function readSettings(saved?: boolean | 'conflict'): SettingsData {
  const config = vscode.workspace.getConfiguration('claudeSidePanel');
  const values = Object.fromEntries(Object.keys(EDITABLE).map((key) => [key, config.get(key, key === 'theme' ? 'auto' : true)]));
  const prompt = readPrompt();
  return { values, prompt, ...(saved === undefined ? {} : { saved }) };
}

/** Saved where the value in effect comes from, so that the change takes effect: the workspace if it sets it, else the user settings */
export async function changeSetting(key: string, value: unknown): Promise<void> {
  if (!Object.hasOwn(EDITABLE, key) || !EDITABLE[key](value)) return;
  const config = vscode.workspace.getConfiguration('claudeSidePanel');
  const inWorkspace = config.inspect?.(key)?.workspaceValue !== undefined;
  await config.update(key, value, inWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
}

/** base: what the file held when the text was begun. A file changed since is not overwritten */
export function savePrompt(text: unknown, base?: unknown): boolean | 'conflict' {
  if (typeof text !== 'string' || text.length > MAX_PROMPT) return false;
  if (typeof base === 'string' && readPrompt() !== base) return 'conflict';
  try {
    fs.mkdirSync(path.dirname(instructionsFile()), { recursive: true });
    writeAtomic(instructionsFile(), text);
    return true;
  } catch (e) {
    console.error('Side Panel: could not save the instructions', e);
    return false;
  }
}
