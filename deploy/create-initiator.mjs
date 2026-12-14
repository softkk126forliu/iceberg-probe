/**
 * Admin CLI to provision an Initiator account & one-time Bearer API Key (`icb_...`).
 *
 * Why CLI-only:
 *  - Iceberg Probe intentionally exposes NO public self-registration HTTP endpoint so
 *    unauthenticated internet traffic cannot mint initiator keys or consume LLM quota.
 *  - Plaintext `icb_...` keys are shown ONCE to the operator and never stored in SQLite
 *    (only SHA-256 digests are persisted).
 *
 * Usage inside Docker Compose on VPS:
 *   docker compose exec iceberg node deploy/create-initiator.mjs "测试发起人"
 *   docker compose exec iceberg node deploy/create-initiator.mjs "研发管理 1-on-1" --role workplace_manager --days 90
 */

import { ServerDatabase, resolveCliDbPath } from '../server/dist/src/index.js';

const ALLOWED_ROLES = new Set([
  'general',
  'counselor',
  'coach',
  'workplace_manager',
  'workplace_hr',
]);

function parseArgs(argv) {
  let displayName = '';
  let roleContext = 'general';
  let label = 'vps-cli';
  let expiresInDays;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--role' && argv[i + 1]) {
      roleContext = argv[i + 1].trim();
      i += 1;
    } else if (arg === '--label' && argv[i + 1]) {
      label = argv[i + 1].trim();
      i += 1;
    } else if (arg === '--days' && argv[i + 1]) {
      expiresInDays = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node deploy/create-initiator.mjs "<display_name>" [--role general|counselor|coach|workplace_manager|workplace_hr] [--days <N>] [--label <label>] [--json]',
      );
      process.exit(0);
    } else if (!arg.startsWith('-') && !displayName) {
      displayName = arg.trim();
    }
  }

  return {
    displayName: displayName || 'VPS 测试发起人',
    roleContext,
    label,
    expiresInDays,
    jsonOutput,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!ALLOWED_ROLES.has(opts.roleContext)) {
    console.error(
      `[ERROR] Invalid --role "${opts.roleContext}" (allowed: ${Array.from(ALLOWED_ROLES).join(', ')})`,
    );
    process.exit(2);
  }
  if (
    opts.expiresInDays !== undefined &&
    (!Number.isInteger(opts.expiresInDays) || opts.expiresInDays <= 0)
  ) {
    console.error('[ERROR] --days must be a positive integer');
    process.exit(2);
  }

  const { dbPath } = resolveCliDbPath(process.env.ICEBERG_DB_PATH || '/data/iceberg.sqlite');
  if (dbPath === ':memory:') {
    console.error(
      '[ERROR] ICEBERG_DB_PATH is ":memory:". A separate CLI process cannot write to an in-memory DB; configure a persistent file path (e.g. /data/iceberg.sqlite).',
    );
    process.exit(2);
  }

  const db = new ServerDatabase(dbPath, { autoMigrate: true });
  try {
    const created = db.createInitiatorWithKey({
      display_name: opts.displayName,
      role_context: opts.roleContext,
      credential_label: opts.label,
      expires_in_days: opts.expiresInDays,
    });

    const publicBase = (process.env.ICEBERG_PUBLIC_BASE_URL?.trim() || 'http://127.0.0.1:4173').replace(
      /\/+$/,
      '',
    );

    if (opts.jsonOutput) {
      process.stdout.write(
        `${JSON.stringify({
          initiator_id: created.initiator.id,
          display_name: created.initiator.display_name,
          role_context: created.initiator.role_context,
          credential_id: created.credential_id,
          key_prefix: created.key_prefix,
          api_key: created.api_key,
          workbench_url: `${publicBase}/initiator`,
        })}\n`,
      );
      return;
    }

    console.log('======================================================================');
    console.log(' Iceberg Probe — 发起人凭证创建成功（明文仅展示一次，请妥善保存）');
    console.log('======================================================================');
    console.log(` 发起人名称 : ${created.initiator.display_name}`);
    console.log(` 发起人 ID  : ${created.initiator.id}`);
    console.log(` 角色场景   : ${created.initiator.role_context}`);
    console.log(` 工作台入口 : ${publicBase}/initiator`);
    console.log(` API 凭证   : ${created.api_key}`);
    console.log('======================================================================');
  } finally {
    db.close();
  }
}

main();
