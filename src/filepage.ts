import * as fs from 'node:fs';
import * as path from 'node:path';

export const MAX_HTML = 2 * 1024 * 1024;

const IMAGES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
export const PAGE_EXTENSIONS = ['.html', '.htm', ...Object.keys(IMAGES)];

/** Turns a file into page HTML. Images are embedded (scripts inside an SVG do not run). */
export function filePage(file: string): string {
  const extension = path.extname(file).toLowerCase();
  if (!PAGE_EXTENSIONS.includes(extension)) throw new Error(`Only these files can be shown: ${PAGE_EXTENSIONS.join(' ')}`);
  const image = IMAGES[extension];
  const limit = image ? MAX_HTML * 0.7 : MAX_HTML; // Embedding makes it 4/3 as large
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error('Only a regular file can be shown.'); // A named pipe would block the whole server
  const tooLarge = () => new Error(`The file is too large (limit ${Math.floor(limit / 1024)} KB).`);
  if (stat.size > limit) throw tooLarge();
  const data = fs.readFileSync(file);
  if (data.length > limit) throw tooLarge(); // It grew after the check
  if (!image) return data.toString('utf8');
  return `<img style="max-width:100%" alt="" src="data:${image};base64,${data.toString('base64')}">`;
}
