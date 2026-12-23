import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * If the first line is this mark, the built-in instructions are replaced; otherwise the text is appended after them.
 * The mark also appears inside the template's explanatory comment, so it is not shaped like an HTML comment (that would close the comment there)
 */
export const REPLACE_MARK = '[replace]';
const MAX = 20_000;

/**
 * Instructions to Claude written by the user. Kept in the Claude Code config folder rather than ~/.claude-side-panel,
 * so they survive uninstalling the extension. The MCP server inherits Claude Code's environment variables, so it looks in the same place.
 */
export function instructionsFile(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'side-panel-instructions.md');
}

/** The instructions given to Claude. If the file is missing, unreadable, or empty, the built-in ones are used as is */
export function loadInstructions(builtIn: string): string {
  let text: string;
  try {
    text = fs.readFileSync(instructionsFile(), 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return builtIn;
  }
  const body = text.replace(/<!--[\s\S]*?(-->|$)/g, '').trim(); // Comments are explanations, so they are not passed on
  const replace = body.split('\n', 1)[0].trim() === REPLACE_MARK;
  const own = (replace ? body.slice(body.indexOf(REPLACE_MARK) + REPLACE_MARK.length) : body).trim().slice(0, MAX);
  if (!own) return builtIn;
  return replace ? own : `${builtIn}\n\nThe user added these instructions about the pane. They take precedence over the ones above:\n${own}`;
}
