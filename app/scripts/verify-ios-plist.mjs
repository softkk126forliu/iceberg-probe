#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import plist from 'plist';

const scriptPath = fileURLToPath(import.meta.url);
const appDir = resolve(dirname(scriptPath), '../ios/App/App');

export function verifyIosPlists(infoXml, privacyXml) {
  const info = plist.parse(infoXml);
  const privacy = plist.parse(privacyXml);
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    throw new Error('Info.plist must be a dictionary');
  }
  if ('NSAppTransportSecurity' in info) {
    throw new Error('ATS exceptions are not allowed');
  }
  const permissions = Object.keys(info).filter(key => /^NS.*UsageDescription$/.test(key));
  if (permissions.length) {
    throw new Error(`Unexpected iOS permission declarations: ${permissions.join(', ')}`);
  }
  const schemes = (info.CFBundleURLTypes ?? []).flatMap(type => type.CFBundleURLSchemes ?? []);
  if (schemes.length !== 1 || schemes[0] !== 'icebergprobe') {
    throw new Error('Unexpected iOS URL schemes');
  }
  if (!privacy || typeof privacy !== 'object' || Array.isArray(privacy) ||
      privacy.NSPrivacyTracking !== false ||
      !Array.isArray(privacy.NSPrivacyTrackingDomains) ||
      privacy.NSPrivacyTrackingDomains.length !== 0) {
    throw new Error('Privacy manifest must disable tracking and tracking domains');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  try {
    verifyIosPlists(
      readFileSync(resolve(appDir, 'Info.plist'), 'utf8'),
      readFileSync(resolve(appDir, 'PrivacyInfo.xcprivacy'), 'utf8'),
    );
    console.log('[verify-ios-plist] OK');
  } catch (error) {
    console.error(`[verify-ios-plist] ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}
