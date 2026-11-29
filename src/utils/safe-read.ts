import { open, realpath } from 'fs/promises';
import { openSync, fstatSync, readSync, closeSync, constants } from 'fs';
import { isAbsolute, join, relative, sep } from 'path';

/**
 * Bounded reads for files inside a scanned project.
 *
 * A repository controls its own manifests, its .context/ files, and any
 * symlink git can commit, so a path in it may lead to a device that never
 * ends, a FIFO that never opens, or a file outside the project. These readers
 * accept regular files only and never read past the limit.
 */

/** Far above any real manifest or map.json; bounds memory, nothing else. */
export const MAX_READ_BYTES = 64 * 1024 * 1024;

// Without O_NONBLOCK, opening a FIFO waits for a writer. Undefined on Windows.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

function assertReadable(path: string, info: { isFile(): boolean; size: number }, maxBytes: number): void {
  if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
  if (info.size > maxBytes) throw new Error(`File is larger than ${maxBytes} bytes: ${path}`);
}

/** Read a regular file of at most `maxBytes`. Rejects anything else; symlinks to regular files are followed. */
export async function readBounded(path: string, maxBytes: number = MAX_READ_BYTES): Promise<Buffer> {
  const handle = await open(path, OPEN_FLAGS);
  try {
    // Checked on the open handle, so the file cannot be swapped in between
    const info = await handle.stat();
    assertReadable(path, info, maxBytes);
    const buf = Buffer.alloc(info.size);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return buf.subarray(0, total);
  } finally {
    await handle.close();
  }
}

/** `readBounded` as UTF-8 text. */
export async function readText(path: string, maxBytes?: number): Promise<string> {
  return (await readBounded(path, maxBytes)).toString('utf-8');
}

/** Synchronous `readText`. */
export function readTextSync(path: string, maxBytes: number = MAX_READ_BYTES): string {
  const fd = openSync(path, OPEN_FLAGS);
  try {
    const info = fstatSync(fd);
    assertReadable(path, info, maxBytes);
    const buf = Buffer.alloc(info.size);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, total);
      if (n === 0) break;
      total += n;
    }
    return buf.toString('utf-8', 0, total);
  } finally {
    closeSync(fd);
  }
}

/**
 * Read a project-relative file named by untrusted data such as map.json.
 * Rejects when the path, after resolving symlinks, leaves the project.
 */
export async function readInside(rootDir: string, file: string, maxBytes?: number): Promise<Buffer> {
  const root = await realpath(rootDir);
  const full = await realpath(join(root, file));
  const rel = relative(root, full);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path is outside the project: ${file}`);
  }
  return readBounded(full, maxBytes);
}
