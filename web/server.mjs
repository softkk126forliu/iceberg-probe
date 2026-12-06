/**
 * Production Static & Reverse-Proxy HTTP Server for `@iceberg/web` (`node:http`, zero external deps).
 *
 * Security invariants (PR #9 Review Defect #1):
 *  - Emits HTTP `Content-Security-Policy` including `frame-ancestors 'none'` AND `X-Frame-Options: DENY`
 *    on EVERY response (HTML `<meta>` CSP cannot enforce `frame-ancestors`).
 *  - Emits `Cache-Control: no-store, no-cache, must-revalidate` on HTML entrypoints and `/api/*`.
 *  - Strictly blocks path traversal (`..`, `%2e`, `%2f`, `%5c`, null bytes, `//` absolute paths)
 *    before URL normalization, and resolves `realpathSync` to prevent symlink escape outside `dist/`.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = fileURLToPath(new URL('.', import.meta.url));

export const WEB_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const STATIC_SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': WEB_CONTENT_SECURITY_POLICY,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
});

function hasSuspiciousRawPath(rawPath) {
  if (!rawPath || !rawPath.startsWith('/')) return true;
  // Reject protocol-relative / leading double-slash paths (`//etc/passwd`, `//evil.com`)
  if (rawPath.startsWith('//')) return true;
  // Reject null bytes and backslashes
  if (rawPath.includes('\0') || rawPath.includes('\\')) return true;
  // Reject percent-encoded dots, slashes, backslashes, or null bytes (`%2e`, `%2f`, `%5c`, `%00`)
  if (/%(?:2e|2f|5c|00)/i.test(rawPath)) return true;
  // Reject raw `.` or `..` path segments (`/../`, `/..`, `/./`, `/.`)
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPath)) return true;
  return false;
}

function sendStaticResponse(res, statusCode, contentType, bodyBuffer, isHead = false) {
  res.writeHead(statusCode, {
    ...STATIC_SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': bodyBuffer.byteLength,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
  });
  if (isHead) {
    res.end();
  } else {
    res.end(bodyBuffer);
  }
}

function sendErrorResponse(res, statusCode, message, isHead = false) {
  const payload = Buffer.from(JSON.stringify({ error: message }), 'utf8');
  sendStaticResponse(res, statusCode, 'application/json; charset=utf-8', payload, isHead);
}

function proxyToUpstream(req, res, upstreamBaseUrl) {
  const target = new URL(req.url || '/', upstreamBaseUrl);
  const transport = target.protocol === 'https:' ? httpsRequest : httpRequest;

  const proxyReq = transport(
    target,
    {
      method: req.method,
      headers: {
        ...req.headers,
        host: target.host,
      },
    },
    (proxyRes) => {
      const mergedHeaders = {
        ...proxyRes.headers,
        ...STATIC_SECURITY_HEADERS,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Pragma: 'no-cache',
      };
      res.writeHead(proxyRes.statusCode || 502, mergedHeaders);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on('error', () => {
    if (!res.headersSent) {
      sendErrorResponse(res, 502, 'upstream_unavailable');
    } else {
      res.destroy();
    }
  });

  req.pipe(proxyReq);
}

/**
 * Wrap an in-process API handler so every response also carries clickjacking & no-store headers.
 */
function invokeInProcessApiHandler(req, res, apiHandler) {
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = (statusCode, statusMessageOrHeaders, maybeHeaders) => {
    const hasStatusMessage = typeof statusMessageOrHeaders === 'string';
    const rawHeaders = (hasStatusMessage ? maybeHeaders : statusMessageOrHeaders) || {};
    const nextHeaders = {
      ...rawHeaders,
      ...STATIC_SECURITY_HEADERS,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
    };
    if (hasStatusMessage) {
      return origWriteHead(statusCode, statusMessageOrHeaders, nextHeaders);
    }
    return origWriteHead(statusCode, nextHeaders);
  };
  return apiHandler(req, res);
}

/**
 * Create the production static HTTP server for `@iceberg/web`.
 *
 * @param {{
 *   distDir?: string;
 *   apiHandler?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void> | void;
 *   apiUpstream?: string;
 * }} [options]
 */
export function createWebStaticServer(options = {}) {
  const configuredDist = options.distDir ?? resolve(__dirname, 'dist');
  const apiHandler = options.apiHandler;
  const apiUpstream = options.apiUpstream ?? process.env.API_UPSTREAM ?? process.env.VITE_API_PROXY_TARGET ?? '';

  return createServer(async (req, res) => {
    const rawUrl = req.url || '/';
    const qIndex = rawUrl.indexOf('?');
    const hIndex = rawUrl.indexOf('#');
    const cutIndex =
      qIndex === -1 ? hIndex : hIndex === -1 ? qIndex : Math.min(qIndex, hIndex);
    const rawPathname = cutIndex === -1 ? rawUrl : rawUrl.slice(0, cutIndex);

    if (hasSuspiciousRawPath(rawPathname)) {
      sendErrorResponse(res, 400, 'invalid_path');
      return;
    }

    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(rawPathname);
    } catch {
      sendErrorResponse(res, 400, 'malformed_uri');
      return;
    }

    if (hasSuspiciousRawPath(decodedPathname)) {
      sendErrorResponse(res, 400, 'invalid_path');
      return;
    }

    // Forward `/api/*` and `/health` when an in-process handler or upstream URL is configured
    if (
      decodedPathname === '/health' ||
      decodedPathname === '/api' ||
      decodedPathname.startsWith('/api/')
    ) {
      if (apiHandler) {
        await invokeInProcessApiHandler(req, res, apiHandler);
        return;
      }
      if (apiUpstream) {
        proxyToUpstream(req, res, apiUpstream);
        return;
      }
      sendErrorResponse(res, 404, 'not_found');
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const isHead = method === 'HEAD';
    if (method !== 'GET' && !isHead) {
      sendErrorResponse(res, 405, 'method_not_allowed');
      return;
    }

    if (!existsSync(configuredDist)) {
      sendErrorResponse(res, 500, 'dist_not_built', isHead);
      return;
    }

    let realDistRoot;
    try {
      realDistRoot = realpathSync(configuredDist);
    } catch {
      sendErrorResponse(res, 500, 'dist_not_built', isHead);
      return;
    }

    const isSpaEntryRoute =
      decodedPathname === '/' ||
      /^\/s\/[^/]+\/?$/.test(decodedPathname) ||
      decodedPathname === '/initiator' ||
      /^\/initiator(?:\/[A-Za-z0-9_-]+)+\/?$/.test(decodedPathname) ||
      decodedPathname === '/observer' ||
      decodedPathname === '/observer/';

    const relativeTarget = isSpaEntryRoute
      ? 'index.html'
      : decodedPathname.replace(/^\/+/, '');

    // Reject absolute paths on all platforms
    if (!relativeTarget || relativeTarget.startsWith('/') || /^[A-Za-z]:/.test(relativeTarget)) {
      sendErrorResponse(res, 400, 'invalid_path', isHead);
      return;
    }

    const resolvedCandidate = resolve(realDistRoot, relativeTarget);
    if (
      resolvedCandidate !== realDistRoot &&
      !resolvedCandidate.startsWith(realDistRoot + sep)
    ) {
      sendErrorResponse(res, 400, 'invalid_path', isHead);
      return;
    }

    if (!existsSync(resolvedCandidate)) {
      sendErrorResponse(res, 404, 'not_found', isHead);
      return;
    }

    // Resolve symlinks to block symlink escape outside `realDistRoot`
    let realTarget;
    try {
      realTarget = realpathSync(resolvedCandidate);
    } catch {
      sendErrorResponse(res, 404, 'not_found', isHead);
      return;
    }

    if (!realTarget.startsWith(realDistRoot + sep)) {
      sendErrorResponse(res, 404, 'not_found', isHead);
      return;
    }

    let stat;
    try {
      stat = statSync(realTarget);
    } catch {
      sendErrorResponse(res, 404, 'not_found', isHead);
      return;
    }

    if (!stat.isFile()) {
      sendErrorResponse(res, 404, 'not_found', isHead);
      return;
    }

    try {
      const content = readFileSync(realTarget);
      const mime = MIME_TYPES[extname(realTarget).toLowerCase()] || 'application/octet-stream';
      sendStaticResponse(res, 200, mime, content, isHead);
    } catch {
      sendErrorResponse(res, 500, 'read_error', isHead);
    }
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.WEB_PORT || process.env.PORT || 4173);
  const host = process.env.WEB_HOST || process.env.HOST || '127.0.0.1';
  const server = createWebStaticServer();
  server.listen(port, host, () => {
    process.stdout.write(`[iceberg-web] static server listening on http://${host}:${port}\n`);
  });
}
