import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contains, real } from './discovery';

export interface FileLink {
  file: string;
  /** Counted from 1 */
  line?: number;
  endLine?: number;
}

/**
 * Resolves a link in a page to a file in the workspace.
 * Accepts "src/a.ts", "src/a.ts#L10-L20", "src/a.ts:10", absolute paths, and file: URLs.
 */
export function resolveFileLink(href: string, folders: string[]): FileLink | undefined {
  const match = /^(.*?)(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?::\d+)?)?$/i.exec(href.trim());
  if (!match?.[1]) return undefined;
  const [, target, hashLine, endLine, colonLine] = match;
  const line = Number(hashLine ?? colonLine) || undefined;
  for (const name of candidates(target)) {
    for (const folder of folders) {
      const file = viaFolder(path.resolve(folder, name), folders);
      // Check the scope before touching the file, so network paths and the like are never accessed
      if (folders.some((f) => contains(f, file)) && isFileInside(file, folders)) {
        return { file, line, endLine: Number(endLine) || undefined };
      }
    }
  }
  return undefined;
}

/** In a folder opened through a symbolic link, Claude may use the absolute path of the real location. Converts it to the path under the opened folder. */
function viaFolder(file: string, folders: string[]): string {
  if (folders.some((f) => contains(f, file))) return file;
  const folder = folders.find((f) => contains(real(f), file));
  return folder ? path.join(folder, path.relative(real(folder), file)) : file;
}

function candidates(target: string): string[] {
  try {
    if (/^file:/i.test(target)) return [fileURLToPath(target)];
    return [...new Set([target, decodeURIComponent(target)])];
  } catch {
    return /^file:/i.test(target) ? [] : [target];
  }
}

/** Also excludes files that lead outside through a symbolic link */
function isFileInside(file: string, folders: string[]): boolean {
  try {
    const target = fs.realpathSync.native(file);
    return fs.statSync(target).isFile() && folders.some((f) => contains(real(f), target));
  } catch {
    return false;
  }
}
