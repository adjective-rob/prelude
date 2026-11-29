import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, symlink } from 'fs/promises';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { readBounded, readText, readTextSync, readInside } from '../src/utils/safe-read.js';
import { loadGitignore } from '../src/utils/gitignore.js';
import { readJSON } from '../src/utils/fs.js';
import { scanContent } from '../src/core/locate.js';
import { inferProjectMetadata } from '../src/core/infer.js';
import type { CodeMap } from '../src/schema/index.js';

// Device files, FIFOs and unprivileged symlinks do not exist on Windows
describe.skipIf(process.platform === 'win32')('bounded reads', () => {
  let base: string;
  let root: string;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'prelude-safe-read-'));
    root = join(base, 'project');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(base, 'outside.txt'), 'topsecret');
    await writeFile(join(root, 'src', 'a.ts'), '// topsecret\nexport const a = 1;\n');
    await writeFile(join(root, '..dots.ts'), '// topsecret\n');
    await writeFile(join(root, 'empty.ts'), '');
    await symlink(join(base, 'outside.txt'), join(root, 'escape.ts'));
    await symlink('src/a.ts', join(root, 'alias.ts'));
    await symlink('/dev/zero', join(root, 'zero.ts'));
    execFileSync('mkfifo', [join(root, 'fifo.ts')]);
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const map = (...files: string[]): CodeMap =>
    ({ modules: [{ path: '.', files: files.map(file => ({ file, lang: 'ts', lines: 1 })) }] }) as unknown as CodeMap;

  it('reads regular files, including empty ones and through a symlink', async () => {
    expect(await readText(join(root, 'src', 'a.ts'))).toContain('topsecret');
    expect(readTextSync(join(root, 'alias.ts'))).toContain('topsecret');
    expect(await readText(join(root, 'empty.ts'))).toBe('');
  });

  it('rejects devices, FIFOs and directories instead of hanging', async () => {
    for (const name of ['zero.ts', 'fifo.ts', 'src']) {
      await expect(readBounded(join(root, name))).rejects.toThrow(/Not a regular file/);
      expect(() => readTextSync(join(root, name))).toThrow(/Not a regular file/);
    }
  });

  it('rejects files over the limit', async () => {
    await expect(readBounded(join(root, 'src', 'a.ts'), 4)).rejects.toThrow(/larger than 4 bytes/);
    expect(() => readTextSync(join(root, 'src', 'a.ts'), 4)).toThrow(/larger than 4 bytes/);
  });

  it('readInside rejects traversal and symlinks that leave the project', async () => {
    await expect(readInside(root, '../outside.txt')).rejects.toThrow(/outside the project/);
    await expect(readInside(root, 'src/../../outside.txt')).rejects.toThrow(/outside the project/);
    await expect(readInside(root, 'escape.ts')).rejects.toThrow(/outside the project/);
    expect((await readInside(root, 'alias.ts')).toString()).toContain('topsecret');
    expect((await readInside(root, '..dots.ts')).toString()).toContain('topsecret');
  });

  it('locate ignores hostile map entries and still matches the rest', async () => {
    const hits = await scanContent(
      root,
      map('../outside.txt', 'escape.ts', 'zero.ts', 'fifo.ts', '../../../../../../../../dev/zero', 'src/a.ts'),
      'topsecret'
    );
    expect([...hits.keys()]).toEqual(['src/a.ts']);
  });

  it('locate works when the project root is itself a symlink', async () => {
    const link = join(base, 'link');
    await symlink(root, link);
    expect([...(await scanContent(link, map('src/a.ts'), 'topsecret')).keys()]).toEqual(['src/a.ts']);
  });

  it('context files, .gitignore and manifests that are devices do not hang the CLI', async () => {
    const dir = join(base, 'hostile');
    await mkdir(dir);
    for (const name of ['map.json', '.gitignore', 'README.md']) await symlink('/dev/zero', join(dir, name));
    await expect(readJSON(join(dir, 'map.json'))).rejects.toThrow(/Not a regular file/);
    expect((await loadGitignore(dir))('src', true)).toBe(false);
    await expect(inferProjectMetadata(dir)).resolves.toBeDefined();

    // An unreadable package.json is reported, like malformed JSON
    await symlink('/dev/zero', join(dir, 'package.json'));
    await expect(inferProjectMetadata(dir)).rejects.toThrow(/Not a regular file/);
  });
});
