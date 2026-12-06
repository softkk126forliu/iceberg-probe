#!/usr/bin/env node
/**
 * AndroidManifest & Cleartext Traffic Policy Verifier (`app/scripts/verify-android-manifest.mjs`, §8.2).
 *
 * Enforces:
 *  1. Permission allowlist: ONLY `android.permission.INTERNET` and `android.permission.ACCESS_NETWORK_STATE`.
 *  2. Explicit permission blocklist (`READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`, `CAMERA`,
 *     `RECORD_AUDIO`, `READ_CONTACTS`, `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`,
 *     `POST_NOTIFICATIONS`, `QUERY_ALL_PACKAGES`, `SYSTEM_ALERT_WINDOW`, `REQUEST_INSTALL_PACKAGES`)
 *     plus strict rejection of ANY unknown `<uses-permission>` / `<uses-permission-sdk-23>`.
 *  3. Cleartext prohibition: `<application>` MUST declare `android:usesCleartextTraffic="false"`
 *     (or reference a valid `networkSecurityConfig` XML with `cleartextTrafficPermitted="false"`
 *     and zero `cleartextTrafficPermitted="true"` rules).
 *  4. Observer route isolation: `<intent-filter>` deep-link `<data>` tags MUST NOT expose `/observer`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const defaultManifestPath = resolve(
  __dirname,
  '..',
  'android',
  'app',
  'src',
  'main',
  'AndroidManifest.xml',
);

export const ALLOWED_ANDROID_PERMISSIONS = new Set([
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
]);

export const FORBIDDEN_ANDROID_PERMISSION_SUFFIXES = Object.freeze([
  'READ_EXTERNAL_STORAGE',
  'WRITE_EXTERNAL_STORAGE',
  'CAMERA',
  'RECORD_AUDIO',
  'READ_CONTACTS',
  'ACCESS_FINE_LOCATION',
  'ACCESS_COARSE_LOCATION',
  'POST_NOTIFICATIONS',
  'QUERY_ALL_PACKAGES',
  'SYSTEM_ALERT_WINDOW',
  'REQUEST_INSTALL_PACKAGES',
]);

function stripXmlComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

export function verifyAndroidManifestContent(manifestXml, options = {}) {
  const cleanXml = stripXmlComments(manifestXml);

  if (!/<manifest\b/i.test(cleanXml) || !/<application\b/i.test(cleanXml)) {
    throw new Error('Malformed AndroidManifest.xml: missing <manifest> or <application> element');
  }

  // 1. Inspect all <uses-permission> and <uses-permission-sdk-23> declarations
  const permissionTagRegex = /<uses-permission(?:-sdk-23)?\b([^>]*?)\/?>/gi;
  const declaredPermissions = [];

  for (const match of cleanXml.matchAll(permissionTagRegex)) {
    const attrs = match[1] ?? '';
    const nameMatch = attrs.match(/\bandroid:name\s*=\s*"([^"]+)"/);
    if (!nameMatch || !nameMatch[1]) {
      throw new Error(`Found <uses-permission> tag without android:name attribute: ${match[0]}`);
    }
    const permName = nameMatch[1].trim();
    declaredPermissions.push(permName);

    for (const forbidden of FORBIDDEN_ANDROID_PERMISSION_SUFFIXES) {
      if (permName === forbidden || permName.endsWith(`.${forbidden}`)) {
        throw new Error(`Forbidden Android permission detected: ${permName}`);
      }
    }

    if (!ALLOWED_ANDROID_PERMISSIONS.has(permName)) {
      throw new Error(`Disallowed Android permission (not in allowlist): ${permName}`);
    }
  }

  if (!declaredPermissions.includes('android.permission.INTERNET')) {
    throw new Error('Missing required permission: android.permission.INTERNET');
  }

  // 2. Inspect <application> cleartext traffic configuration
  const appTagMatch = cleanXml.match(/<application\b([\s\S]*?)>/i);
  if (!appTagMatch) {
    throw new Error('Missing <application> opening tag in AndroidManifest.xml');
  }
  const appAttrs = appTagMatch[1] ?? '';

  const cleartextAttrMatch = appAttrs.match(/\bandroid:usesCleartextTraffic\s*=\s*"([^"]+)"/);
  const hasExplicitCleartextFalse = Boolean(
    cleartextAttrMatch && cleartextAttrMatch[1] === 'false',
  );
  if (cleartextAttrMatch && cleartextAttrMatch[1] !== 'false') {
    throw new Error(
      `Insecure android:usesCleartextTraffic="${cleartextAttrMatch[1]}" (must be "false")`,
    );
  }

  const netSecMatch = appAttrs.match(/\bandroid:networkSecurityConfig\s*=\s*"@xml\/([^"]+)"/);
  let hasVerifiedNetworkSecurityConfig = false;

  if (netSecMatch && netSecMatch[1]) {
    const xmlName = netSecMatch[1];
    if (typeof options.readXmlResource === 'function') {
      const netSecXml = stripXmlComments(options.readXmlResource(xmlName));
      if (/cleartextTrafficPermitted\s*=\s*"true"/i.test(netSecXml)) {
        throw new Error(
          `res/xml/${xmlName}.xml contains cleartextTrafficPermitted="true" (HTTPS-only required)`,
        );
      }
      if (!/<base-config\b[^>]*\bcleartextTrafficPermitted\s*=\s*"false"/i.test(netSecXml)) {
        throw new Error(
          `res/xml/${xmlName}.xml must declare <base-config cleartextTrafficPermitted="false">`,
        );
      }
      hasVerifiedNetworkSecurityConfig = true;
    }
  }

  if (!hasExplicitCleartextFalse && !hasVerifiedNetworkSecurityConfig) {
    throw new Error(
      'AndroidManifest.xml <application> must set android:usesCleartextTraffic="false" (or valid HTTPS-only networkSecurityConfig)',
    );
  }

  // 3. Ensure /observer is never registered as a deep-link path in AndroidManifest.xml
  if (/android:path(?:Prefix|Pattern)?\s*=\s*"\/observer\b/i.test(cleanXml)) {
    throw new Error('AndroidManifest.xml must not expose /observer deep-link intent filter');
  }

  return {
    permissions: declaredPermissions,
    usesCleartextTrafficFalse: hasExplicitCleartextFalse,
    networkSecurityConfigVerified: hasVerifiedNetworkSecurityConfig,
  };
}

export function verifyAndroidManifestFile(manifestPath = defaultManifestPath) {
  if (!existsSync(manifestPath)) {
    throw new Error(`AndroidManifest.xml not found at: ${manifestPath}`);
  }
  const mainDir = dirname(manifestPath);
  const manifestXml = readFileSync(manifestPath, 'utf8');

  return verifyAndroidManifestContent(manifestXml, {
    readXmlResource(xmlName) {
      const xmlPath = resolve(mainDir, 'res', 'xml', `${xmlName}.xml`);
      if (!existsSync(xmlPath)) {
        throw new Error(`Referenced networkSecurityConfig XML not found: ${xmlPath}`);
      }
      return readFileSync(xmlPath, 'utf8');
    },
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  try {
    let targetPath = defaultManifestPath;
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--manifest' && args[i + 1]) {
        targetPath = resolve(args[i + 1]);
        i += 1;
      } else {
        throw new Error(`Unknown argument: ${args[i]}`);
      }
    }

    const report = verifyAndroidManifestFile(targetPath);
    process.stdout.write(
      `[verify-android-manifest] OK (${targetPath}) permissions=[${report.permissions.join(', ')}] usesCleartextTraffic=false\n`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[verify-android-manifest] ERROR: ${msg}\n`);
    process.exit(1);
  }
}
