import * as fs from 'node:fs';

const RENAME_TRIES = 20;
const RENAME_WAIT_MS = 25;

/**
 * Writes next to the file and then swaps it in, so a crash midway does not corrupt the original content.
 * A symbolic link stays a link; the file it points to is rewritten.
 */
export function writeAtomic(file: string, content: string | Buffer, mode?: number): void {
  let target = file;
  let existing: number | undefined;
  try {
    target = fs.realpathSync(file);
    existing = fs.statSync(target).mode & 0o777;
  } catch {
    // The file does not exist yet
  }
  // A file the user made read-only on purpose is not replaced behind their back (renaming over it would not notice)
  if (existing !== undefined && (existing & 0o200) === 0) throw Object.assign(new Error(`${target} is read-only`), { code: 'EACCES' });
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', existing ?? mode);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd); // So a power loss after the swap cannot leave an empty file
    } finally {
      fs.closeSync(fd);
    }
    if (existing !== undefined) fs.chmodSync(tmp, existing); // Restore the bits removed by umask
    rename(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** On Windows a file cannot be replaced while another program is reading it, so wait a little and retry */
function rename(from: string, to: string): void {
  for (let i = 1; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const busy = ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '');
      if (!busy || process.platform !== 'win32' || i >= RENAME_TRIES) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAIT_MS);
    }
  }
}
