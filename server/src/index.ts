/**
 * Iceberg Probe Step 3a Server Entrypoint.
 *
 * Exports `createIcebergServer()` for programmatic usage and deterministic HTTP testing,
 * and starts listening when invoked directly via `node dist/src/index.js`.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MigrationError,
  ServerDatabase,
  UnsupportedNodeRuntimeError,
} from './db.js';
import { createRequestHandler } from './routes.js';
import { SERVER_EXIT_CODES } from './types.js';

export * from './types.js';
export * from './crypto.js';
export * from './db.js';
export * from './routes.js';

export interface CreateServerOptions {
  dbPath?: string;
  publicBaseUrl?: string;
  nowIso?: () => string;
}

export interface IcebergServerHandle {
  db: ServerDatabase;
  httpServer: Server;
  listen: (port?: number, host?: string) => Promise<{ host: string; port: number; baseUrl: string }>;
  close: () => Promise<void>;
}

export function createIcebergServer(options: CreateServerOptions = {}): IcebergServerHandle {
  const db = new ServerDatabase(options.dbPath ?? ':memory:', {
    nowIso: options.nowIso,
    autoMigrate: true,
  });

  let dynamicBaseUrl = options.publicBaseUrl ?? 'http://127.0.0.1:8787';
  const handler = createRequestHandler(db, {
    get publicBaseUrl() {
      return dynamicBaseUrl;
    },
  });

  const httpServer = createServer((req, res) => {
    void handler(req, res);
  });

  return {
    db,
    httpServer,
    listen(port = 8787, host = '127.0.0.1') {
      return new Promise((resolveListen, rejectListen) => {
        httpServer.once('error', rejectListen);
        httpServer.listen(port, host, () => {
          httpServer.off('error', rejectListen);
          const addr = httpServer.address() as AddressInfo;
          const baseUrl = `http://${host}:${addr.port}`;
          if (!options.publicBaseUrl) {
            dynamicBaseUrl = baseUrl;
          }
          resolveListen({ host, port: addr.port, baseUrl });
        });
      });
    },
    close() {
      return new Promise((resolveClose, rejectClose) => {
        if (!httpServer.listening) {
          db.close();
          resolveClose();
          return;
        }
        httpServer.close((err) => {
          db.close();
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    },
  };
}

async function main(): Promise<void> {
  const portRaw = process.env.PORT ?? '8787';
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`[INVALID CONFIG] Invalid PORT "${portRaw}" (expected integer 0..65535)`);
    process.exit(SERVER_EXIT_CODES.INVALID_CONFIG);
  }
  const host = process.env.HOST?.trim() || '127.0.0.1';
  const dbPath = process.env.ICEBERG_DB_PATH?.trim() || ':memory:';
  const publicBaseUrl = process.env.ICEBERG_PUBLIC_BASE_URL?.trim();

  try {
    const server = createIcebergServer({ dbPath, publicBaseUrl });
    const bound = await server.listen(port, host);
    console.log(
      `[iceberg-server] Step 3a listening on ${bound.baseUrl} (db=${dbPath}, schema=v${server.db.schemaVersion()})`,
    );

    const shutdown = () => {
      void server.close().then(() => process.exit(SERVER_EXIT_CODES.OK));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (err) {
    if (err instanceof UnsupportedNodeRuntimeError) {
      console.error(`[UNSUPPORTED NODE] ${err.message}`);
      process.exit(SERVER_EXIT_CODES.UNSUPPORTED_NODE_VERSION);
    }
    if (err instanceof MigrationError) {
      console.error(`[MIGRATION FAILED] ${err.message}`);
      process.exit(SERVER_EXIT_CODES.MIGRATION_FAILED);
    }
    console.error(`[RUNTIME ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(SERVER_EXIT_CODES.RUNTIME_ERROR);
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  void main();
}
