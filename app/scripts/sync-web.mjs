#!/usr/bin/env node
/**
 * Web-to-Capacitor Asset Sync, Boot Loader Injector & Integrity Verifier (`app/scripts/sync-web.mjs`, §4).
 *
 * Guarantees:
 *  1. Validates `web/dist/` BEFORE touching `app/www/`:
 *     - Fails non-zero if `web/dist/index.html` is missing.
 *     - Fails non-zero if any entry contains `..`, null bytes, backslashes, sourcemaps, or symlinks escaping `dist/`.
 *  2. Validates build-time `ICEBERG_API_ORIGIN` (must be `https://` with no path/query/hash/trailing slash).
 *  3. Compiles `app/src/*.ts` via TypeScript API (zero subprocess, no sourcemaps) and writes into a staging dir:
 *     - Full clean copy of `web/dist/`
 *     - `/__app/*.js` (`boot.js` + adapter modules)
 *     - `/__app/app-shell.css` (safe-area + soft-keyboard insets, zero external URLs)
 *  4. Injects `<script type="module" src="/__app/boot.js"></script>` (zero inline scripts!) so `boot.js`
 *     executes `nativeFetch` patch + cold-start deep-link resolution BEFORE dynamically importing Vite's entry.
 *  5. Asserts `<meta http-equiv="Content-Security-Policy">` and `<meta name="referrer">` in `index.html`
 *     are byte-for-byte identical before and after transformation.
 *  6. Scans output for accidental credentials/tokens (`ics_`, `icb_`, `sk-or-`).
 *  7. Generates `app/www/__app/manifest.json` with SHA-256 + byte size for every file, verifies integrity,
 *     and atomically replaces `app/www/` (never leaving a half-written `app/www/` on failure).
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const defaultAppDir = resolve(__dirname, '..');
const defaultRepoRoot = resolve(defaultAppDir, '..');
const defaultDistDir = resolve(defaultRepoRoot, 'web', 'dist');
const defaultOutDir = resolve(defaultAppDir, 'www');

const DEFAULT_API_ORIGIN = 'https://api.iceberg-probe.example';

function parseCliArgs(argv) {
  let verifyOnly = false;
  let distDir = defaultDistDir;
  let outDir = defaultOutDir;
  let apiOrigin = process.env.ICEBERG_API_ORIGIN ?? DEFAULT_API_ORIGIN;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verify' || arg === '--verify-only') {
      verifyOnly = true;
    } else if (arg === '--dist' && argv[i + 1]) {
      distDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--api-origin' && argv[i + 1]) {
      apiOrigin = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { verifyOnly, distDir, outDir, apiOrigin };
}

export function validateBuildApiOrigin(apiOrigin) {
  if (typeof apiOrigin !== 'string' || apiOrigin.length === 0) {
    throw new Error('ICEBERG_API_ORIGIN must be a non-empty string');
  }
  if (apiOrigin.trim() !== apiOrigin || /[\s\0\\]/.test(apiOrigin)) {
    throw new Error('ICEBERG_API_ORIGIN contains whitespace, null byte, or backslash');
  }
  if (!apiOrigin.startsWith('https://')) {
    throw new Error('ICEBERG_API_ORIGIN must start with https:// (http:// is forbidden)');
  }
  if (apiOrigin.endsWith('/')) {
    throw new Error('ICEBERG_API_ORIGIN must not have a trailing slash');
  }
  if (apiOrigin.includes('?') || apiOrigin.includes('#')) {
    throw new Error('ICEBERG_API_ORIGIN must not contain query or hash');
  }
  const hostAndRest = apiOrigin.slice('https://'.length);
  if (!hostAndRest || hostAndRest.includes('/')) {
    throw new Error('ICEBERG_API_ORIGIN must not contain a path');
  }
  let parsed;
  try {
    parsed = new URL(apiOrigin);
  } catch {
    throw new Error('ICEBERG_API_ORIGIN is not a valid URL');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error('ICEBERG_API_ORIGIN must be a pure https:// origin without credentials or path');
  }
  return parsed.origin;
}

function validateAndCollectDistFiles(distDir) {
  if (!existsSync(distDir)) {
    throw new Error(`Input web dist directory does not exist: ${distDir}`);
  }
  const distStat = lstatSync(distDir);
  if (!distStat.isDirectory()) {
    throw new Error(`Input web dist path is not a directory: ${distDir}`);
  }

  const realDistRoot = realpathSync(distDir);
  const indexHtmlPath = join(realDistRoot, 'index.html');
  if (!existsSync(indexHtmlPath) || !statSync(indexHtmlPath).isFile()) {
    throw new Error(`Missing required entry file: ${indexHtmlPath} (run "npm run build:web" first)`);
  }

  const files = [];

  function walk(currentDir) {
    const entries = readdirSync(currentDir);
    for (const name of entries) {
      if (
        !name ||
        name === '.' ||
        name === '..' ||
        name.includes('..') ||
        name.includes('\0') ||
        name.includes('\\')
      ) {
        throw new Error(`Unsafe entry name detected in dist: ${JSON.stringify(name)}`);
      }

      const fullPath = join(currentDir, name);
      const entryStat = lstatSync(fullPath);

      if (entryStat.isSymbolicLink()) {
        let resolvedTarget;
        try {
          resolvedTarget = realpathSync(fullPath);
        } catch {
          throw new Error(`Broken symlink detected in dist: ${fullPath}`);
        }
        if (
          resolvedTarget !== realDistRoot &&
          !resolvedTarget.startsWith(realDistRoot + sep)
        ) {
          throw new Error(`Symlink escapes dist root: ${fullPath} -> ${resolvedTarget}`);
        }
        const targetStat = statSync(resolvedTarget);
        if (targetStat.isDirectory()) {
          throw new Error(`Directory symlinks are forbidden in dist: ${fullPath}`);
        }
        if (targetStat.isFile()) {
          checkForbiddenAssetFile(name, fullPath);
          files.push({
            srcPath: resolvedTarget,
            relPosixPath: relative(realDistRoot, fullPath).split(sep).join('/'),
          });
        }
        continue;
      }

      if (entryStat.isDirectory()) {
        walk(fullPath);
      } else if (entryStat.isFile()) {
        checkForbiddenAssetFile(name, fullPath);
        files.push({
          srcPath: fullPath,
          relPosixPath: relative(realDistRoot, fullPath).split(sep).join('/'),
        });
      } else {
        throw new Error(`Unsupported filesystem entry in dist: ${fullPath}`);
      }
    }
  }

  walk(realDistRoot);
  return { realDistRoot, files };
}

function checkForbiddenAssetFile(fileName, fullPath) {
  const lower = fileName.toLowerCase();
  if (
    lower.endsWith('.map') ||
    lower === '.env' ||
    lower.endsWith('.env') ||
    lower.endsWith('.key') ||
    lower.endsWith('.jks') ||
    lower.endsWith('.keystore')
  ) {
    throw new Error(`Forbidden sourcemap or secret file in web dist: ${fullPath}`);
  }
}

function compileAppRuntimeSources(appDir) {
  const tsconfigPath = join(appDir, 'tsconfig.json');
  const readResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (readResult.error) {
    throw new Error(
      `Failed to read ${tsconfigPath}: ${ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n')}`,
    );
  }

  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    appDir,
    {
      noEmit: false,
      sourceMap: false,
      declaration: false,
      declarationMap: false,
    },
    tsconfigPath,
  );

  const emittedFiles = new Map();
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const emitResult = program.emit(undefined, (fileName, text) => {
    const relName = posix.basename(fileName.split(sep).join('/'));
    emittedFiles.set(relName, text);
  });

  const diagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics);
  if (diagnostics.length > 0) {
    const formatted = diagnostics
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      .join('\n');
    throw new Error(`TypeScript compilation failed in app/src:\n${formatted}`);
  }

  const requiredModules = [
    'httpAdapter.js',
    'nativeFetch.js',
    'deepLink.js',
    'shareBridge.js',
    'runtimeBoot.js',
  ];
  for (const modName of requiredModules) {
    if (!emittedFiles.has(modName)) {
      throw new Error(`Missing compiled runtime module: ${modName}`);
    }
  }

  return emittedFiles;
}

function extractExactMetaTag(html, attrPattern, label) {
  const match = html.match(attrPattern);
  if (!match || !match[0]) {
    throw new Error(`Missing required <meta> tag (${label}) in index.html`);
  }
  return match[0];
}

function transformIndexHtml(originalHtml) {
  const cspRegex = /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/i;
  const referrerRegex = /<meta\s+name="referrer"[^>]*\/>/i;

  const originalCspTag = extractExactMetaTag(originalHtml, cspRegex, 'Content-Security-Policy');
  const originalReferrerTag = extractExactMetaTag(originalHtml, referrerRegex, 'referrer');

  // Locate Vite's module entry script `<script type="module" ... src="/assets/index-*.js"></script>`
  const entryScriptRegex =
    /<script\b[^>]*\btype="module"[^>]*\bsrc="(\/assets\/index-[^"]+\.js)"[^>]*><\/script>/i;
  const entryMatch = originalHtml.match(entryScriptRegex);
  if (!entryMatch || !entryMatch[1]) {
    throw new Error(
      'Could not find Vite entry module script (<script type="module" ... src="/assets/index-*.js"></script>) in dist/index.html',
    );
  }

  const entryAssetPath = entryMatch[1];

  // Replace static entry script with `/__app/boot.js` (zero inline script; boot dynamically imports `entryAssetPath`
  // AFTER synchronous nativeFetch installation and cold-start deep link resolution, per §4 #4 & §5.3).
  let nextHtml = originalHtml.replace(
    entryScriptRegex,
    '<script type="module" src="/__app/boot.js"></script>',
  );

  // Inject local safe-area & soft-keyboard stylesheet `/__app/app-shell.css` right after Vite's stylesheet
  const stylesheetRegex = /(<link\b[^>]*rel="stylesheet"[^>]*href="\/assets\/[^"]+\.css"[^>]*>)/i;
  if (stylesheetRegex.test(nextHtml)) {
    nextHtml = nextHtml.replace(
      stylesheetRegex,
      '$1\n    <link rel="stylesheet" href="/__app/app-shell.css">',
    );
  } else {
    nextHtml = nextHtml.replace(
      '</head>',
      '    <link rel="stylesheet" href="/__app/app-shell.css">\n  </head>',
    );
  }

  // Assert CSP and referrer meta tags are byte-for-byte unchanged (§4 #6)
  const afterCspTag = extractExactMetaTag(nextHtml, cspRegex, 'Content-Security-Policy (after)');
  const afterReferrerTag = extractExactMetaTag(nextHtml, referrerRegex, 'referrer (after)');

  if (afterCspTag !== originalCspTag) {
    throw new Error('CSP meta tag was altered during sync-web transformation');
  }
  if (afterReferrerTag !== originalReferrerTag) {
    throw new Error('Referrer meta tag was altered during sync-web transformation');
  }

  // Assert zero inline scripts exist in transformed index.html (§4 #4, §10.3 #11)
  const allScripts = [...nextHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  if (allScripts.length === 0) {
    throw new Error('Transformed index.html contains no <script> tags');
  }
  for (const scriptMatch of allScripts) {
    const attrs = scriptMatch[1] ?? '';
    const inner = (scriptMatch[2] ?? '').trim();
    if (!/\bsrc="/i.test(attrs) || inner.length > 0) {
      throw new Error('Inline <script> detected in transformed index.html (violates script-src self)');
    }
  }

  return { transformedHtml: nextHtml, entryAssetPath };
}

function buildAppShellCss() {
  return [
    '/* Capacitor Android App Shell Safe-Area & Soft-Keyboard Insets (§7.1, §7.2) — zero external assets */',
    ':root {',
    '  --app-safe-top: env(safe-area-inset-top, 0px);',
    '  --app-safe-right: env(safe-area-inset-right, 0px);',
    '  --app-safe-bottom: env(safe-area-inset-bottom, 0px);',
    '  --app-safe-left: env(safe-area-inset-left, 0px);',
    '  --app-keyboard-inset: 0px;',
    '}',
    '',
    'html {',
    '  scroll-padding-bottom: calc(96px + var(--app-safe-bottom) + var(--app-keyboard-inset));',
    '}',
    '',
    'body {',
    '  padding-left: var(--app-safe-left);',
    '  padding-right: var(--app-safe-right);',
    '}',
    '',
    '.top-bar,',
    '.ix-topbar {',
    '  padding-top: calc(10px + var(--app-safe-top));',
    '}',
    '',
    '.landing-shell,',
    '.crisis-shell {',
    '  padding-top: calc(20px + var(--app-safe-top));',
    '  padding-bottom: calc(20px + var(--app-safe-bottom));',
    '}',
    '',
    '.composer-dock {',
    '  padding-bottom: calc(max(6px, var(--app-safe-bottom)) + var(--app-keyboard-inset));',
    '}',
    '',
    '.ix-main,',
    '.approval-shell,',
    '.insight-shell {',
    '  padding-bottom: calc(28px + var(--app-safe-bottom) + var(--app-keyboard-inset));',
    '}',
    '',
  ].join('\n');
}

function buildBootJs(entryAssetPath) {
  return [
    '// Auto-generated by app/scripts/sync-web.mjs (§4 #5, §5.3). Do not edit manually.',
    "import { API_ORIGIN } from './httpAdapter.js';",
    "import { bootAppShell } from './runtimeBoot.js';",
    '',
    `const ENTRY = ${JSON.stringify(entryAssetPath)};`,
    'await bootAppShell({ apiOrigin: API_ORIGIN, entryModulePath: ENTRY });',
    '',
  ].join('\n');
}

const SECRET_LEAK_PATTERNS = [
  /\bics_[A-Za-z0-9_-]{8,}/,
  /\bicb_[A-Za-z0-9_-]{8,}/,
  /\bsk-or-v1-[A-Za-z0-9_-]+/,
  /OPENROUTER_API_KEY\s*=\s*['"]?[A-Za-z0-9_-]{8,}/,
];

const TEXT_EXTENSIONS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt']);

function assertNoSecretsInStagingFile(relPosixPath, contentBuffer) {
  const ext = extname(relPosixPath).toLowerCase();
  if (!TEXT_EXTENSIONS.has(ext)) return;
  const text = contentBuffer.toString('utf8');
  for (const pattern of SECRET_LEAK_PATTERNS) {
    if (pattern.test(text)) {
      throw new Error(`Secret or token pattern (${pattern}) detected in synced asset: ${relPosixPath}`);
    }
  }
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function collectAllRegularFiles(rootDir) {
  const results = [];
  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Unexpected symlink in output directory: ${full}`);
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        results.push({
          fullPath: full,
          relPosixPath: relative(rootDir, full).split(sep).join('/'),
        });
      }
    }
  }
  walk(rootDir);
  results.sort((a, b) => a.relPosixPath.localeCompare(b.relPosixPath));
  return results;
}

export function verifySyncedOutput(outDir) {
  const manifestPath = join(outDir, '__app', 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing sync manifest: ${manifestPath}`);
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!manifest || !Array.isArray(manifest.files) || typeof manifest.entry !== 'string') {
    throw new Error('Malformed __app/manifest.json structure');
  }

  validateBuildApiOrigin(manifest.api_origin);

  const actualFiles = collectAllRegularFiles(outDir).filter(
    (f) => f.relPosixPath !== '__app/manifest.json',
  );

  if (actualFiles.length !== manifest.files.length) {
    throw new Error(
      `Manifest file count mismatch: expected ${manifest.files.length}, found ${actualFiles.length}`,
    );
  }

  const manifestMap = new Map(manifest.files.map((item) => [item.path, item]));
  for (const actual of actualFiles) {
    const expected = manifestMap.get(actual.relPosixPath);
    if (!expected) {
      throw new Error(`Untracked file in synced output: ${actual.relPosixPath}`);
    }
    const buf = readFileSync(actual.fullPath);
    if (buf.byteLength !== expected.size) {
      throw new Error(
        `Size mismatch for ${actual.relPosixPath}: expected ${expected.size}, got ${buf.byteLength}`,
      );
    }
    const digest = sha256Hex(buf);
    if (digest !== expected.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${actual.relPosixPath}: expected ${expected.sha256}, got ${digest}`,
      );
    }
  }

  // Verify entry asset exists in manifest
  const normalizedEntry = manifest.entry.replace(/^\/+/, '');
  if (!manifestMap.has(normalizedEntry)) {
    throw new Error(`Entry asset ${manifest.entry} is missing from manifest files`);
  }
  if (!manifestMap.has('__app/boot.js')) {
    throw new Error('Boot loader __app/boot.js is missing from manifest files');
  }

  return manifest;
}

export function syncWebAssets(options = {}) {
  const distDir = options.distDir ?? defaultDistDir;
  const outDir = options.outDir ?? defaultOutDir;
  const appDir = options.appDir ?? defaultAppDir;
  const validatedOrigin = validateBuildApiOrigin(
    options.apiOrigin ?? process.env.ICEBERG_API_ORIGIN ?? DEFAULT_API_ORIGIN,
  );

  // 1. Validate web/dist before touching anything
  const { realDistRoot, files: distFiles } = validateAndCollectDistFiles(distDir);
  const originalIndexHtml = readFileSync(join(realDistRoot, 'index.html'), 'utf8');
  const { transformedHtml, entryAssetPath } = transformIndexHtml(originalIndexHtml);

  // Verify referenced entry JS exists inside web/dist
  const relEntryPath = entryAssetPath.replace(/^\/+/, '');
  if (!distFiles.some((f) => f.relPosixPath === relEntryPath)) {
    throw new Error(`Vite entry script ${entryAssetPath} not found in ${realDistRoot}`);
  }

  // 2. Compile app/src/*.ts in memory
  const runtimeModules = compileAppRuntimeSources(appDir);

  // 3. Stage complete output in a sibling temp directory for atomic swap (§4 #2, #8)
  const parentDir = dirname(outDir);
  mkdirSync(parentDir, { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const stagingDir = join(parentDir, `.www-staging-${token}`);
  const backupDir = join(parentDir, `.www-old-${token}`);

  try {
    mkdirSync(stagingDir, { recursive: true });

    for (const file of distFiles) {
      if (file.relPosixPath === 'index.html') {
        continue;
      }
      const targetPath = join(stagingDir, ...file.relPosixPath.split('/'));
      mkdirSync(dirname(targetPath), { recursive: true });
      copyFileSync(file.srcPath, targetPath);
    }

    writeFileSync(join(stagingDir, 'index.html'), transformedHtml, 'utf8');

    const appMetaDir = join(stagingDir, '__app');
    mkdirSync(appMetaDir, { recursive: true });

    // Write compiled adapter & boot modules with build-time API_ORIGIN baked into httpAdapter.js
    for (const [modName, modCode] of runtimeModules.entries()) {
      const finalCode =
        modName === 'httpAdapter.js'
          ? `const __ICEBERG_BUILD_API_ORIGIN__ = ${JSON.stringify(validatedOrigin)};\n${modCode}`
          : modCode;
      writeFileSync(join(appMetaDir, modName), finalCode, 'utf8');
    }

    writeFileSync(join(appMetaDir, 'boot.js'), buildBootJs(entryAssetPath), 'utf8');
    writeFileSync(join(appMetaDir, 'app-shell.css'), buildAppShellCss(), 'utf8');

    // 4. Scan all staged files and build SHA-256 manifest (§4 #3, #7)
    const stagedFiles = collectAllRegularFiles(stagingDir);
    const manifestEntries = [];

    for (const item of stagedFiles) {
      const buf = readFileSync(item.fullPath);
      assertNoSecretsInStagingFile(item.relPosixPath, buf);
      manifestEntries.push({
        path: item.relPosixPath,
        size: buf.byteLength,
        sha256: sha256Hex(buf),
      });
    }

    const manifest = {
      schema_version: 1,
      entry: entryAssetPath,
      boot: '/__app/boot.js',
      api_origin: validatedOrigin,
      file_count: manifestEntries.length,
      files: manifestEntries,
    };

    writeFileSync(
      join(appMetaDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );

    // Self-verify staging directory before swapping
    verifySyncedOutput(stagingDir);

    // 5. Atomic clean replacement of outDir (`app/www/`)
    const hadExistingOut = existsSync(outDir);
    if (hadExistingOut) {
      renameSync(outDir, backupDir);
    }
    try {
      renameSync(stagingDir, outDir);
    } catch (swapErr) {
      if (hadExistingOut && existsSync(backupDir) && !existsSync(outDir)) {
        try {
          renameSync(backupDir, outDir);
        } catch {
          // Ignore rollback failure
        }
      }
      throw swapErr;
    }

    if (hadExistingOut && existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true });
    }

    return manifest;
  } catch (err) {
    if (existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
    if (existsSync(backupDir) && existsSync(outDir)) {
      rmSync(backupDir, { recursive: true, force: true });
    }
    throw err;
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.verifyOnly) {
      const verified = verifySyncedOutput(cli.outDir);
      process.stdout.write(
        `[sync-web] verified ${verified.file_count} files in ${cli.outDir} (entry=${verified.entry}, api_origin=${verified.api_origin})\n`,
      );
    } else {
      const manifest = syncWebAssets({
        distDir: cli.distDir,
        outDir: cli.outDir,
        apiOrigin: cli.apiOrigin,
      });
      process.stdout.write(
        `[sync-web] synced ${manifest.file_count} files -> ${cli.outDir} (entry=${manifest.entry}, api_origin=${manifest.api_origin})\n`,
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[sync-web] ERROR: ${msg}\n`);
    process.exit(1);
  }
}
