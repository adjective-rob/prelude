import { join } from 'path';
import { readText } from './safe-read.js';

/**
 * Minimal .gitignore matcher for the project root's .gitignore.
 *
 * Supports comments, blank lines, negation (`!`), directory-only patterns
 * (trailing `/`), root anchoring (leading or inner `/`), `*`, `?`, `**`, and
 * character classes. Nested .gitignore files and global excludes are not
 * read. Best-effort: a missing or unreadable file ignores nothing.
 */

/** Returns true when `relPath` (forward slashes, relative to the root) is ignored. */
export type IgnoreFn = (relPath: string, isDir: boolean) => boolean;

interface Rule {
  nodes: Node[];
  negate: boolean;
  dirOnly: boolean;
}

/**
 * Globs are matched by tracking every reachable position at once rather than
 * with a regular expression: a pattern such as `*a*a*a*a*b` makes a
 * backtracking regex exponential in practice, and .gitignore is untrusted.
 * Cost is pattern length times path length.
 */
type Node =
  | { kind: 'char'; value: string }
  | { kind: 'one' }                    // "?" — one character other than "/"
  | { kind: 'class'; re: RegExp }      // "[a-z]" — tested on one character only
  | { kind: 'star' }                   // "*" — any run without "/"
  | { kind: 'globstar' }               // "**" — any run
  | { kind: 'optDirs' }                // "**/" — nothing, or enter the dirs node that follows
  | { kind: 'dirs' };                  // consumes characters until it leaves on a "/"

const ANY_DIRS: Node[] = [{ kind: 'optDirs' }, { kind: 'dirs' }];

/** Throws when a character class is invalid. */
function compileGlob(glob: string): Node[] {
  const out: Node[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const atStart = i === 0 || glob[i - 1] === '/';
        if (atStart && glob[i + 2] === '/') {
          out.push(...ANY_DIRS);       // "**/" — any number of leading directories
          i += 2;
        } else {
          out.push({ kind: 'globstar' }); // "/**" or a bare "**"
          i += 1;
        }
      } else {
        out.push({ kind: 'star' });
      }
    } else if (c === '?') {
      out.push({ kind: 'one' });
    } else if (c === '[') {
      const close = glob.indexOf(']', i + 1);
      if (close === -1) {
        out.push({ kind: 'char', value: '[' });
      } else {
        let body = glob.slice(i + 1, close).replace(/\\/g, '\\\\');
        if (body.startsWith('!')) body = '^' + body.slice(1);
        out.push({ kind: 'class', re: new RegExp(`^[${body}]$`) });
        i = close;
      }
    } else {
      out.push({ kind: 'char', value: c });
    }
  }
  return out;
}

function matchGlob(nodes: Node[], path: string): boolean {
  const end = nodes.length;
  let current = new Set<number>();
  let next = new Set<number>();

  // Enter a position, plus every position reachable without consuming a character
  const enter = (set: Set<number>, start: number): void => {
    for (let i = start; !set.has(i); i++) {
      set.add(i);
      if (i === end) return;
      const kind = nodes[i].kind;
      if (kind === 'optDirs') {
        set.add(i + 1);                // the dirs node itself
        i++;                           // and whatever follows it
      } else if (kind !== 'star' && kind !== 'globstar') {
        return;
      }
    }
  };

  enter(current, 0);
  for (let p = 0; p < path.length && current.size > 0; p++) {
    const c = path[p];
    next.clear();
    for (const i of current) {
      if (i === end) continue;
      const node = nodes[i];
      switch (node.kind) {
        case 'char': if (c === node.value) enter(next, i + 1); break;
        case 'one': if (c !== '/') enter(next, i + 1); break;
        case 'class': if (node.re.test(c)) enter(next, i + 1); break;
        case 'star': if (c !== '/') enter(next, i); break;
        case 'globstar': enter(next, i); break;
        case 'dirs':
          next.add(i);
          if (c === '/') enter(next, i + 1);
          break;
      }
    }
    [current, next] = [next, current];
  }
  return current.has(end);
}

/** Drop trailing whitespace, keeping one space that a backslash escapes. */
function trimTrailing(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1].trim() === '') end--;
  if (end > 0 && end < line.length && line[end - 1] === '\\') end++;
  return line.slice(0, end);
}

export function parseGitignore(content: string): IgnoreFn {
  const rules: Rule[] = [];
  for (const raw of content.split(/\r?\n/)) {
    let line = trimTrailing(raw);
    if (!line || line.startsWith('#')) continue;

    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1);
    }

    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;

    // A slash at the start or in the middle anchors the pattern to the root;
    // otherwise it matches a name at any depth.
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);

    try {
      const body = compileGlob(line);
      rules.push({ nodes: anchored ? body : [...ANY_DIRS, ...body], negate, dirOnly });
    } catch {
      // Unparseable pattern: skip it rather than fail the scan
    }
  }

  if (rules.length === 0) return () => false;

  return (relPath, isDir) => {
    const path = relPath.replace(/\\/g, '/');
    let ignored = false;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue;
      if (matchGlob(rule.nodes, path)) ignored = !rule.negate;
    }
    return ignored;
  };
}

/** Load the root .gitignore. Walkers prune ignored directories, so files beneath them are never visited. */
export async function loadGitignore(rootDir: string): Promise<IgnoreFn> {
  try {
    return parseGitignore(await readText(join(rootDir, '.gitignore')));
  } catch {
    return () => false;
  }
}
