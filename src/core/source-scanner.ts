import { readdir, stat } from 'fs/promises';
import { readText } from '../utils/safe-read.js';
import { join, relative, basename, dirname, extname } from 'path';
import { IGNORE_PATTERNS } from '../constants.js';
import { loadGitignore } from '../utils/gitignore.js';

// --- Exported interfaces ---

export interface SourceScanResult {
  reactPatterns: {
    serverComponents: string[];
    clientComponents: string[];
    serverActions: string[];
    hooks: HookInfo[];
    providers: ProviderInfo[];
    layouts: string[];
  };
  routes: RouteInfo[];
  middleware: MiddlewareInfo[];
  apiEndpoints: APIEndpointInfo[];
  keyFiles: KeyFileInfo[];
  importPatterns: {
    internalAliases: string[];
    heavyImporters: string[];
  };
}

export interface HookInfo {
  file: string;
  hooks: string[];
}

export interface ProviderInfo {
  file: string;
  name: string;
  contextName?: string;
}

export interface RouteInfo {
  file: string;
  path: string;
  methods?: string[];
  isDynamic: boolean;
}

export interface MiddlewareInfo {
  file: string;
  type: string;
  guards?: string[];
}

export interface APIEndpointInfo {
  file: string;
  path: string;
  methods: string[];
}

export interface KeyFileInfo {
  file: string;
  role: string;
}

// --- Constants ---

export const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go']);
const MAX_READ_LINES = 100;
const MAX_FULL_READ_BYTES = 512 * 1024;
const FULL_READ_EXTENSIONS = new Set(['.py', '.go', '.rs']);
const MAX_READ_BYTES = 4096;
export const SKIP_DIRS = new Set([
  'node_modules', '.next', 'dist', 'build', '.git', '.context', 'coverage', '.turbo',
  '__pycache__', '.venv', 'venv', '.mypy_cache', '.ruff_cache', '.pytest_cache',
  'target', 'vendor',
]);
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

// --- Helpers ---

function matchesIgnorePattern(filePath: string): boolean {
  for (const pattern of IGNORE_PATTERNS) {
    // Convert glob pattern to a simple check
    const stripped = pattern.replace(/\*\*/g, '').replace(/\*/g, '');
    if (stripped && filePath.includes(stripped.replace(/\//g, '/'))) {
      return true;
    }
  }
  return false;
}

const TEST_DIR_MARKERS = ['/tests/', '/test/', '/__tests__/', '/spec/'];
const TEST_BASENAME_PATTERNS = [
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /^test_.*\.py$/,
  /_test\.py$/,
  /^conftest\.py$/,
  /_test\.go$/,
];

/** True for test files: under a tests directory, or named like a test. */
export function isTestFile(file: string): boolean {
  const normalized = '/' + file.replace(/\\/g, '/');
  if (TEST_DIR_MARKERS.some(m => normalized.includes(m))) return true;
  const base = basename(normalized);
  return TEST_BASENAME_PATTERNS.some(re => re.test(base));
}

async function collectSourceFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [];
  const ignored = await loadGitignore(rootDir);

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 8) return;

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.') && !entry.name.endsWith('.egg-info') &&
            !ignored(relative(rootDir, fullPath), true)) {
          await walk(fullPath, depth + 1);
        }
      } else if (entry.isFile()) {
        const ext = extname(entry.name);
        if (SOURCE_EXTENSIONS.has(ext)) {
          const rel = relative(rootDir, fullPath);
          // matchesIgnorePattern's glob stripping cannot express `*.test.*`
          if (!matchesIgnorePattern(rel) && !isTestFile(rel) && !ignored(rel, false)) {
            files.push(rel);
          }
        }
      }
    }
  }

  await walk(rootDir, 0);
  return files;
}

async function readFileHead(rootDir: string, file: string): Promise<string | null> {
  try {
    const fullPath = join(rootDir, file);
    const { createReadStream } = await import('fs');

    return await new Promise<string | null>((resolve) => {
      const chunks: Buffer[] = [];

      const stream = createReadStream(fullPath, { end: MAX_READ_BYTES - 1 });
      stream.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        chunks.push(buf);
      });
      stream.on('end', () => {
        const content = Buffer.concat(chunks).toString('utf-8');
        // Check for binary content (null bytes in first 512 bytes)
        if (content.slice(0, 512).includes('\0')) {
          resolve(null);
          return;
        }
        // Limit to first MAX_READ_LINES lines
        const lines = content.split('\n');
        resolve(lines.slice(0, MAX_READ_LINES).join('\n'));
      });
      stream.on('error', () => resolve(null));
    });
  } catch {
    return null;
  }
}

async function readFileFull(rootDir: string, file: string): Promise<string | null> {
  try {
    const fullPath = join(rootDir, file);
    const info = await stat(fullPath);
    if (info.size > MAX_FULL_READ_BYTES) return readFileHead(rootDir, file);
    const content = await readText(fullPath);
    if (content.slice(0, 512).includes('\0')) return null;
    return content;
  } catch {
    return null;
  }
}

function inferRoutePath(file: string): string {
  // app/dashboard/settings/page.tsx → /dashboard/settings
  // app/api/users/route.ts → /api/users
  // pages/api/hello.ts → /api/hello
  let routePath = file
    .replace(/^.*?(?:src\/)?app\//, '/')
    .replace(/^.*?(?:src\/)?pages\//, '/')
    .replace(/\/(page|route)\.(tsx?|jsx?)$/, '')
    .replace(/\.(tsx?|jsx?)$/, '')
    .replace(/\/index$/, '/');

  // Normalize double slashes
  routePath = routePath.replace(/\/+/g, '/');

  // Convert [param] to :param for readability
  routePath = routePath.replace(/\[([^\]]+)\]/g, ':$1');

  return routePath || '/';
}

// --- Scanner functions ---

function scanReactPatterns(file: string, content: string, result: SourceScanResult): void {
  const firstNonComment = content.replace(/^\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/, '').trimStart();

  // "use client" / "use server" directives at file top
  if (/^["']use client["']/.test(firstNonComment)) {
    result.reactPatterns.clientComponents.push(file);
  }
  if (/^["']use server["']/.test(firstNonComment)) {
    result.reactPatterns.serverComponents.push(file);
  }

  // "use server" inside function body (not at top) → server actions
  if (!/^["']use server["']/.test(firstNonComment)) {
    if (/["']use server["']/.test(content)) {
      result.reactPatterns.serverActions.push(file);
    }
  }

  // Custom hooks: exported functions matching use[A-Z]
  const hookNames: string[] = [];
  const hookPatterns = [
    /export\s+(?:default\s+)?function\s+(use[A-Z]\w+)/g,
    /export\s+const\s+(use[A-Z]\w+)/g,
  ];
  for (const pattern of hookPatterns) {
    let match;
    while ((match = pattern.exec(content)) !== null) {
      hookNames.push(match[1]);
    }
  }
  if (hookNames.length > 0) {
    result.reactPatterns.hooks.push({ file, hooks: hookNames });
  }

  // Context providers
  const hasCreateContext = /createContext[<(]/.test(content);
  if (hasCreateContext) {
    const providerMatch = content.match(/export\s+(?:const|function|default\s+function)\s+(\w*(?:Provider|Context)\w*)/);
    const contextMatch = content.match(/(?:const|let)\s+(\w+)\s*=\s*createContext/);
    if (providerMatch || contextMatch) {
      result.reactPatterns.providers.push({
        file,
        name: providerMatch?.[1] || contextMatch?.[1] || 'Unknown',
        contextName: contextMatch?.[1],
      });
    }
  }

  // Layouts (Next.js App Router)
  if (/(?:^|\/)(?:src\/)?app\//.test(file) && /layout\.(tsx?|jsx?)$/.test(file)) {
    result.reactPatterns.layouts.push(file);
  }
}

function scanRoutes(file: string, content: string, result: SourceScanResult): void {
  // Next.js App Router pages
  if (/(?:^|\/)(?:src\/)?app\/.*\/page\.(tsx?|jsx?)$/.test(file) || /(?:^|\/)(?:src\/)?app\/page\.(tsx?|jsx?)$/.test(file)) {
    result.routes.push({
      file,
      path: inferRoutePath(file),
      isDynamic: file.includes('['),
    });
  }

  // Next.js App Router route handlers
  if (/(?:^|\/)(?:src\/)?app\/.*\/route\.(tsx?|jsx?)$/.test(file) || /(?:^|\/)(?:src\/)?app\/route\.(tsx?|jsx?)$/.test(file)) {
    const methods: string[] = [];
    for (const method of HTTP_METHODS) {
      const re = new RegExp(`export\\s+(?:async\\s+)?function\\s+${method}\\b`);
      if (re.test(content)) {
        methods.push(method);
      }
    }
    const path = inferRoutePath(file);
    result.apiEndpoints.push({ file, path, methods });
  }

  // Pages Router API routes
  if (/(?:^|\/)(?:src\/)?pages\/api\//.test(file)) {
    result.apiEndpoints.push({
      file,
      path: inferRoutePath(file),
      methods: ['handler'],
    });
  }

  // Express-style routes
  const expressRoutePattern = /(?:router|app)\.(get|post|put|patch|delete)\s*\(/gi;
  const expressMethods: string[] = [];
  let match;
  while ((match = expressRoutePattern.exec(content)) !== null) {
    const method = match[1].toUpperCase();
    if (!expressMethods.includes(method)) {
      expressMethods.push(method);
    }
  }
  if (expressMethods.length > 0) {
    result.routes.push({
      file,
      path: file,
      methods: expressMethods,
      isDynamic: false,
    });
  }
}

function scanMiddleware(file: string, content: string, result: SourceScanResult): void {
  const fileName = basename(file);
  const dirName = dirname(file);

  // Next.js middleware at root or src/
  if ((fileName === 'middleware.ts' || fileName === 'middleware.js') &&
      (dirName === '.' || dirName === 'src')) {
    const guards: string[] = [];
    const matcherMatch = content.match(/matcher\s*:\s*\[(.*?)\]/s);
    if (matcherMatch) {
      const matcherContent = matcherMatch[1];
      const pathMatches = matcherContent.match(/['"]([^'"]+)['"]/g);
      if (pathMatches) {
        guards.push(...pathMatches.map(m => m.replace(/['"]/g, '')));
      }
    }
    result.middleware.push({
      file,
      type: 'Next.js middleware',
      ...(guards.length > 0 ? { guards } : {}),
    });
    return;
  }

  // Files in a middleware/ directory
  if (/(?:^|\/)middleware\//.test(file)) {
    result.middleware.push({
      file,
      type: 'custom',
    });
  }
}

function scanKeyFiles(file: string, content: string, result: SourceScanResult): void {
  const fileName = basename(file);
  const fileLower = file.toLowerCase();

  // Database connections
  if (/drizzle\(/.test(content) || /new PrismaClient/.test(content) || /createClient/.test(content)) {
    if (/(?:db|database|drizzle|prisma|supabase)/i.test(fileLower)) {
      result.keyFiles.push({ file, role: 'database connection' });
      return;
    }
  }
  if (/^(src\/)?(lib\/)?db\.\w+$/.test(file) || /^db\/index\.\w+$/.test(file)) {
    result.keyFiles.push({ file, role: 'database connection' });
    return;
  }

  // Auth config
  if (/(?:next-auth|@clerk|lucia|@supabase\/auth-helpers|@auth\/)/.test(content)) {
    result.keyFiles.push({ file, role: 'auth config' });
    return;
  }
  if (/^(src\/)?(lib\/)?auth\.\w+$/.test(file)) {
    result.keyFiles.push({ file, role: 'auth config' });
    return;
  }

  // Framework config
  if (/^(next|vite|nuxt|svelte)\.config\.\w+$/.test(fileName)) {
    result.keyFiles.push({ file, role: 'framework config' });
    return;
  }

  // Env config
  if (/^env\.\w+$/.test(fileName)) {
    result.keyFiles.push({ file, role: 'env config' });
    return;
  }
  const envCount = (content.match(/process\.env\./g) || []).length;
  if (envCount >= 5) {
    result.keyFiles.push({ file, role: 'env config' });
  }
}

function scanImportPatterns(file: string, content: string, result: SourceScanResult): void {
  // Internal aliases
  const aliasPattern = /from\s+['"](@\/|~\/|#)/g;
  let match;
  while ((match = aliasPattern.exec(content)) !== null) {
    const alias = match[1];
    if (!result.importPatterns.internalAliases.includes(alias)) {
      result.importPatterns.internalAliases.push(alias);
    }
  }

  // Heavy importers (10+ import lines)
  const importLines = content.split('\n').filter(line => /^import\s/.test(line.trimStart()));
  if (importLines.length >= 10) {
    result.importPatterns.heavyImporters.push(file);
  }
}

// --- Python scanners ---

function scanPythonRoutes(file: string, content: string, result: SourceScanResult): void {
  // Router objects declared in this file, with their prefixes:
  //   router = APIRouter(prefix="/api/v1", tags=[...])   app = FastAPI(...)
  const prefixes = new Map<string, string>([['app', ''], ['router', '']]);
  const declPattern = /^(\w+)\s*=\s*(?:fastapi\.)?(APIRouter|FastAPI)\s*\(([^)]*)\)/gm;
  let decl;
  while ((decl = declPattern.exec(content)) !== null) {
    const prefix = decl[2] === 'APIRouter' ? decl[3].match(/prefix\s*=\s*["']([^"']*)["']/)?.[1] ?? '' : '';
    prefixes.set(decl[1], prefix.replace(/\/+$/, ''));
  }

  // FastAPI / Starlette decorator routes: @app.get("/path"), @router.post("/path")
  const fastapiPattern = /@(\w+)\.(get|post|put|patch|delete|head|options)\s*\(\s*["']([^"']*)["']/gi;
  const pathMap = new Map<string, string[]>();
  let match;

  while ((match = fastapiPattern.exec(content)) !== null) {
    const prefix = prefixes.get(match[1]);
    if (prefix === undefined) continue;
    const method = match[2].toUpperCase();
    const path = (prefix + match[3]) || '/';
    if (!pathMap.has(path)) pathMap.set(path, []);
    const methods = pathMap.get(path)!;
    if (!methods.includes(method)) methods.push(method);
  }

  for (const [path, methods] of pathMap) {
    result.apiEndpoints.push({ file, path, methods });
  }

  // Flask routes: @app.route("/path") or @blueprint.route("/path")
  const flaskPattern = /@(?:app|blueprint|bp)\.route\s*\(\s*["']([^"']+)["']/gi;
  while ((match = flaskPattern.exec(content)) !== null) {
    // Check for methods= kwarg
    const methodsMatch = content.slice(match.index).match(/methods\s*=\s*\[([^\]]+)\]/);
    const methods = methodsMatch
      ? methodsMatch[1].match(/["'](\w+)["']/g)?.map(m => m.replace(/["']/g, '').toUpperCase()) || ['GET']
      : ['GET'];
    result.apiEndpoints.push({ file, path: match[1], methods });
  }
}

function scanPythonKeyFiles(file: string, content: string, result: SourceScanResult): void {
  const fileName = basename(file);

  if (fileName === 'manage.py') {
    result.keyFiles.push({ file, role: 'Django management' });
    return;
  }
  if (fileName === 'wsgi.py' || fileName === 'asgi.py') {
    result.keyFiles.push({ file, role: 'WSGI/ASGI entry' });
    return;
  }
  if (fileName === 'conftest.py') {
    result.keyFiles.push({ file, role: 'pytest fixtures' });
    return;
  }
  if (fileName === '__main__.py') {
    result.keyFiles.push({ file, role: 'module entry point' });
    return;
  }
  if (fileName === 'cli.py' || fileName === 'main.py') {
    if (/(?:typer|click|argparse)/.test(content)) {
      result.keyFiles.push({ file, role: 'CLI entry point' });
      return;
    }
  }
  if (/(?:app\s*=\s*(?:FastAPI|Flask|Starlette|Sanic|Falcon))\s*\(/.test(content) && !file.includes('test')) {
    result.keyFiles.push({ file, role: 'application entry' });
    return;
  }

  // Database connections
  if (/(?:create_engine|sessionmaker|AsyncSession)\s*\(/.test(content)) {
    if (/(?:db|database|engine|session)/i.test(file)) {
      result.keyFiles.push({ file, role: 'database connection' });
    }
  }
}

function scanPythonPatterns(file: string, content: string, result: SourceScanResult): void {
  const ext = extname(file);
  if (ext !== '.py') return;

  scanPythonRoutes(file, content, result);
  scanPythonKeyFiles(file, content, result);

  // Import patterns — detect heavy importers
  const importLines = content.split('\n').filter(line =>
    /^(?:import|from)\s/.test(line.trimStart())
  );
  if (importLines.length >= 10) {
    if (!result.importPatterns.heavyImporters.includes(file)) {
      result.importPatterns.heavyImporters.push(file);
    }
  }
}

// --- Rust scanners ---

function scanRustPatterns(file: string, content: string, result: SourceScanResult): void {
  // Actix/Axum/Rocket route handlers
  const rustRoutePattern = /#\[(?:get|post|put|patch|delete)\s*\(\s*"([^"]+)"\s*\)\]/gi;
  let match;
  while ((match = rustRoutePattern.exec(content)) !== null) {
    const method = match[0].match(/#\[(\w+)/)?.[1]?.toUpperCase() || 'GET';
    result.apiEndpoints.push({ file, path: match[1], methods: [method] });
  }

  // Key files
  const fileName = basename(file);
  if (fileName === 'main.rs' && file.includes('src/')) {
    result.keyFiles.push({ file, role: 'binary entry point' });
  } else if (fileName === 'lib.rs' && file.includes('src/')) {
    result.keyFiles.push({ file, role: 'library entry point' });
  } else if (fileName === 'build.rs') {
    result.keyFiles.push({ file, role: 'build script' });
  }

  // Import patterns (heavy use statements)
  const useLines = content.split('\n').filter(line => /^use\s/.test(line.trimStart()));
  if (useLines.length >= 10) {
    result.importPatterns.heavyImporters.push(file);
  }
}

// --- Go scanners ---

function scanGoPatterns(file: string, content: string, result: SourceScanResult): void {
  // Gin/Echo/Chi route handlers
  const ginPattern = /(?:router|r|g|e)\.(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*\(\s*"([^"]+)"/gi;
  let match;
  while ((match = ginPattern.exec(content)) !== null) {
    result.apiEndpoints.push({ file, path: match[2], methods: [match[1].toUpperCase()] });
  }

  // http.HandleFunc patterns
  const httpPattern = /http\.HandleFunc\s*\(\s*"([^"]+)"/g;
  while ((match = httpPattern.exec(content)) !== null) {
    result.apiEndpoints.push({ file, path: match[1], methods: ['handler'] });
  }

  // Key files
  const fileName = basename(file);
  if (fileName === 'main.go') {
    result.keyFiles.push({ file, role: 'application entry' });
  }

  // Import patterns
  const importLines = content.split('\n').filter(line => /^\s*"/.test(line) || /^import\s/.test(line));
  if (importLines.length >= 10) {
    result.importPatterns.heavyImporters.push(file);
  }
}

// --- Main export ---

export async function scanSources(rootDir: string): Promise<SourceScanResult> {
  const result: SourceScanResult = {
    reactPatterns: {
      serverComponents: [],
      clientComponents: [],
      serverActions: [],
      hooks: [],
      providers: [],
      layouts: [],
    },
    routes: [],
    middleware: [],
    apiEndpoints: [],
    keyFiles: [],
    importPatterns: {
      internalAliases: [],
      heavyImporters: [],
    },
  };

  const files = await collectSourceFiles(rootDir);

  for (const file of files) {
    // Route decorators can be anywhere in a Python/Go/Rust file; read it whole
    const fullRead = FULL_READ_EXTENSIONS.has(extname(file));
    const content = fullRead ? await readFileFull(rootDir, file) : await readFileHead(rootDir, file);
    if (content === null) continue;

    try {
      const ext = extname(file);
      if (ext === '.py') {
        scanPythonPatterns(file, content, result);
      } else if (ext === '.rs') {
        scanRustPatterns(file, content, result);
      } else if (ext === '.go') {
        scanGoPatterns(file, content, result);
      } else {
        scanReactPatterns(file, content, result);
        scanRoutes(file, content, result);
        scanMiddleware(file, content, result);
        scanKeyFiles(file, content, result);
        scanImportPatterns(file, content, result);
      }
    } catch {
      // Skip files that cause errors in any scanner
      continue;
    }
  }

  return result;
}
