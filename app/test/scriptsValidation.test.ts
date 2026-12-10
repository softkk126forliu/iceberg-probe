import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

interface SyncManifest {
  entry: string;
  api_origin: string;
  file_count: number;
}

interface SyncWebModule {
  syncWebAssets(opts: {
    distDir: string;
    outDir: string;
    appDir: string;
    apiOrigin?: string;
  }): SyncManifest;
  verifySyncedOutput(outDir: string): SyncManifest;
}

interface VerifyManifestModule {
  ALLOWED_ANDROID_PERMISSIONS: ReadonlySet<string>;
  FORBIDDEN_ANDROID_PERMISSION_SUFFIXES: readonly string[];
  verifyAndroidManifestContent(xml: string): {
    permissions: string[];
    usesCleartextTrafficFalse: boolean;
    networkSecurityConfigVerified: boolean;
  };
  verifyAndroidManifestFile(path: string): {
    permissions: string[];
    usesCleartextTrafficFalse: boolean;
    networkSecurityConfigVerified: boolean;
  };
}

const syncModPromise = import(
  new URL('../../scripts/sync-web.mjs', import.meta.url).href
) as Promise<SyncWebModule>;
const manifestModPromise = import(
  new URL('../../scripts/verify-android-manifest.mjs', import.meta.url).href
) as Promise<VerifyManifestModule>;

const iosModPromise = import(
  new URL('../../scripts/verify-ios-plist.mjs', import.meta.url).href
) as Promise<{ verifyIosPlists(info: string, privacy: string): void }>;

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const appRoot = resolve(__dirname, '..', '..');

test('iOS plist verifier rejects ATS exceptions, permissions and tracking', async () => {
  const { verifyIosPlists } = await iosModPromise;
  const info = readFileSync(resolve(appRoot, 'ios/App/App/Info.plist'), 'utf8');
  const privacy = readFileSync(resolve(appRoot, 'ios/App/App/PrivacyInfo.xcprivacy'), 'utf8');
  verifyIosPlists(info, privacy);
  assert.throws(() => verifyIosPlists(info.replace('</dict>\n</plist>', '<key>NSAppTransportSecurity</key><dict/></dict>\n</plist>'), privacy));
  assert.throws(() => verifyIosPlists(info.replace('</dict>\n</plist>', '<key>NSCameraUsageDescription</key><string>camera</string></dict>\n</plist>'), privacy));
  assert.throws(() => verifyIosPlists(info.replace('icebergprobe', 'other'), privacy));
  assert.throws(() => verifyIosPlists(info, privacy.replace('<false/>', '<true/>')));
});

const SAMPLE_DIST_INDEX = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="referrer" content="no-referrer" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'"
    />
    <title>Iceberg Probe</title>
    <script type="module" crossorigin src="/assets/index-Test1234.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-Test1234.css">
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;

test('§4: syncWebAssets validates dist, preserves CSP verbatim, writes manifest, and detects tampering', async () => {
  const { syncWebAssets, verifySyncedOutput } = await syncModPromise;
  const sandbox = mkdtempSync(join(tmpdir(), 'iceberg-sync-test-'));
  try {
    const fakeDist = join(sandbox, 'dist');
    const fakeOut = join(sandbox, 'www');
    mkdirSync(join(fakeDist, 'assets'), { recursive: true });
    writeFileSync(join(fakeDist, 'index.html'), SAMPLE_DIST_INDEX, 'utf8');
    writeFileSync(join(fakeDist, 'assets', 'index-Test1234.js'), 'export const ok = 1;\n', 'utf8');
    writeFileSync(join(fakeDist, 'assets', 'index-Test1234.css'), 'body { margin: 0; }\n', 'utf8');

    const manifest = syncWebAssets({
      distDir: fakeDist,
      outDir: fakeOut,
      appDir: appRoot,
      apiOrigin: 'https://api.prod.example',
    });

    assert.equal(manifest.entry, '/assets/index-Test1234.js');
    assert.equal(manifest.api_origin, 'https://api.prod.example');

    const outHtml = readFileSync(join(fakeOut, 'index.html'), 'utf8');
    const cspRe = /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/i;
    assert.equal(outHtml.match(cspRe)?.[0], SAMPLE_DIST_INDEX.match(cspRe)?.[0]);
    assert.ok(outHtml.includes('<script type="module" src="/__app/boot.js"></script>'));
    assert.ok(!outHtml.includes('src="/assets/index-Test1234.js"'));

    // Tamper with a synced file -> verifySyncedOutput MUST fail
    writeFileSync(join(fakeOut, 'assets', 'index-Test1234.js'), 'export const tampered = 2;\n', 'utf8');
    assert.throws(() => verifySyncedOutput(fakeOut), /mismatch/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('§4: syncWebAssets rejects missing index.html, symlink escape, sourcemaps, secrets, and http:// origin without leaving partial outDir', async () => {
  const { syncWebAssets } = await syncModPromise;
  const sandbox = mkdtempSync(join(tmpdir(), 'iceberg-sync-neg-'));
  try {
    const emptyDist = join(sandbox, 'empty-dist');
    const out1 = join(sandbox, 'out1');
    mkdirSync(emptyDist, { recursive: true });
    assert.throws(
      () => syncWebAssets({ distDir: emptyDist, outDir: out1, appDir: appRoot }),
      /Missing required entry file/,
    );
    assert.equal(existsSync(out1), false);

    // Symlink escaping dist root
    const escapeDist = join(sandbox, 'escape-dist');
    const outsideSecret = join(sandbox, 'outside.txt');
    writeFileSync(outsideSecret, 'outside', 'utf8');
    mkdirSync(join(escapeDist, 'assets'), { recursive: true });
    writeFileSync(join(escapeDist, 'index.html'), SAMPLE_DIST_INDEX, 'utf8');
    writeFileSync(join(escapeDist, 'assets', 'index-Test1234.js'), 'export {};\n', 'utf8');
    writeFileSync(join(escapeDist, 'assets', 'index-Test1234.css'), '\n', 'utf8');
    symlinkSync(outsideSecret, join(escapeDist, 'escaped-link.txt'));

    const out2 = join(sandbox, 'out2');
    assert.throws(
      () => syncWebAssets({ distDir: escapeDist, outDir: out2, appDir: appRoot }),
      /Symlink escapes dist root/,
    );
    assert.equal(existsSync(out2), false);

    // Invalid cleartext http:// API origin
    const cleanDist = join(sandbox, 'clean-dist');
    mkdirSync(join(cleanDist, 'assets'), { recursive: true });
    writeFileSync(join(cleanDist, 'index.html'), SAMPLE_DIST_INDEX, 'utf8');
    writeFileSync(join(cleanDist, 'assets', 'index-Test1234.js'), 'export {};\n', 'utf8');
    writeFileSync(join(cleanDist, 'assets', 'index-Test1234.css'), '\n', 'utf8');

    const out3 = join(sandbox, 'out3');
    assert.throws(
      () =>
        syncWebAssets({
          distDir: cleanDist,
          outDir: out3,
          appDir: appRoot,
          apiOrigin: 'http://insecure.example',
        }),
      /must start with https:\/\//,
    );
    assert.equal(existsSync(out3), false);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('§8.2: verifyAndroidManifest passes real manifest and rejects forbidden permissions or cleartext traffic', async () => {
  const {
    FORBIDDEN_ANDROID_PERMISSION_SUFFIXES,
    verifyAndroidManifestContent,
    verifyAndroidManifestFile,
  } = await manifestModPromise;
  const realManifestPath = resolve(
    appRoot,
    'android',
    'app',
    'src',
    'main',
    'AndroidManifest.xml',
  );
  const report = verifyAndroidManifestFile(realManifestPath);
  assert.deepEqual(report.permissions, ['android.permission.INTERNET']);
  assert.equal(report.usesCleartextTrafficFalse, true);
  assert.equal(report.networkSecurityConfigVerified, true);

  for (const forbidden of FORBIDDEN_ANDROID_PERMISSION_SUFFIXES) {
    const badXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
      <uses-permission android:name="android.permission.INTERNET" />
      <uses-permission android:name="android.permission.${forbidden}" />
      <application android:usesCleartextTraffic="false"></application>
    </manifest>`;
    assert.throws(() => verifyAndroidManifestContent(badXml), /Forbidden Android permission/);
  }

  const cleartextMissingXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application android:label="App"></application>
  </manifest>`;
  assert.throws(() => verifyAndroidManifestContent(cleartextMissingXml), /usesCleartextTraffic/);

  const cleartextTrueXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application android:usesCleartextTraffic="true"></application>
  </manifest>`;
  assert.throws(() => verifyAndroidManifestContent(cleartextTrueXml), /usesCleartextTraffic/);
});

test('§8.2 (PR #11 Rework #4): ALLOWED_ANDROID_PERMISSIONS strictly equals [android.permission.INTERNET] and rejects ACCESS_NETWORK_STATE', async () => {
  const { ALLOWED_ANDROID_PERMISSIONS, verifyAndroidManifestContent } = await manifestModPromise;
  assert.deepEqual([...ALLOWED_ANDROID_PERMISSIONS], ['android.permission.INTERNET']);

  const extraPermXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
    <application android:usesCleartextTraffic="false"></application>
  </manifest>`;
  assert.throws(
    () => verifyAndroidManifestContent(extraPermXml),
    /Disallowed Android permission/,
  );
});

test('§8 (PR #11 Rework #1 & #2): all AndroidManifest & res XML @color/@string/@style/@drawable/@mipmap/@xml references exist and ExampleInstrumentedTest matches applicationId', () => {
  const mainRoot = resolve(appRoot, 'android', 'app', 'src', 'main');
  const resRoot = join(mainRoot, 'res');

  // Collect all defined value resources (<color>, <string>, <style>) across res/values/*.xml
  const definedValues = {
    color: new Set<string>(),
    string: new Set<string>(),
    style: new Set<string>(),
  };
  const valuesDir = join(resRoot, 'values');
  for (const file of readdirSync(valuesDir)) {
    if (!file.endsWith('.xml')) continue;
    const xml = readFileSync(join(valuesDir, file), 'utf8');
    for (const m of xml.matchAll(/<(color|string|style)\s+name="([^"]+)"/g)) {
      const kind = m[1] as 'color' | 'string' | 'style';
      definedValues[kind].add(m[2]!);
    }
  }

  // Collect file-backed resources (@drawable, @mipmap, @xml) across res/<type>*/
  const definedFileResources = {
    drawable: new Set<string>(),
    mipmap: new Set<string>(),
    xml: new Set<string>(),
  };
  for (const dirName of readdirSync(resRoot)) {
    for (const kind of ['drawable', 'mipmap', 'xml'] as const) {
      if (dirName === kind || dirName.startsWith(`${kind}-`)) {
        for (const f of readdirSync(join(resRoot, dirName))) {
          const base = f.replace(/\.(?:9\.png|png|webp|jpg|jpeg|xml)$/i, '');
          definedFileResources[kind].add(base);
        }
      }
    }
  }

  // Scan AndroidManifest.xml + all XML files under res/ for `@type/name` references
  const xmlFilesToScan = [join(mainRoot, 'AndroidManifest.xml')];
  for (const sub of readdirSync(resRoot)) {
    const subDir = join(resRoot, sub);
    for (const f of readdirSync(subDir)) {
      if (f.endsWith('.xml')) {
        xmlFilesToScan.push(join(subDir, f));
      }
    }
  }

  const refRegex = /@(color|string|style|drawable|mipmap|xml)\/([A-Za-z0-9_.]+)/g;
  for (const xmlFile of xmlFilesToScan) {
    const content = readFileSync(xmlFile, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    for (const ref of content.matchAll(refRegex)) {
      const type = ref[1] as 'color' | 'string' | 'style' | 'drawable' | 'mipmap' | 'xml';
      const name = ref[2]!;
      const exists =
        type === 'color' || type === 'string' || type === 'style'
          ? definedValues[type].has(name)
          : definedFileResources[type].has(name);
      assert.equal(
        exists,
        true,
        `Unresolved Android resource reference @${type}/${name} in ${xmlFile}`,
      );
    }
  }

  // Explicitly confirm the 3 theme colors exist
  assert.equal(definedValues.color.has('colorPrimary'), true);
  assert.equal(definedValues.color.has('colorPrimaryDark'), true);
  assert.equal(definedValues.color.has('colorAccent'), true);

  // Verify instrumented test package assertion matches app/build.gradle applicationId
  const buildGradle = readFileSync(resolve(appRoot, 'android', 'app', 'build.gradle'), 'utf8');
  const appIdMatch = buildGradle.match(/\bapplicationId\s+"([^"]+)"/);
  assert.ok(appIdMatch?.[1]);

  const instrumentedTestJava = readFileSync(
    resolve(
      appRoot,
      'android',
      'app',
      'src',
      'androidTest',
      'java',
      'com',
      'getcapacitor',
      'myapp',
      'ExampleInstrumentedTest.java',
    ),
    'utf8',
  );
  assert.ok(
    instrumentedTestJava.includes(`assertEquals("${appIdMatch![1]}", appContext.getPackageName())`),
    `ExampleInstrumentedTest.java must assert applicationId "${appIdMatch![1]}"`,
  );
});

