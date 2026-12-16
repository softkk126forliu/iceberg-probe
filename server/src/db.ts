/**
 * Step 3a Storage Engine: `node:sqlite` + Transactional Migrations + Tenant-Scoped Repositories.
 *
 * Security invariants enforced at the storage layer:
 *  - Zero external native dependencies (uses Node built-in `node:sqlite`).
 *  - Explicit runtime check for Node >= 22.13.0 with actionable error message (§8.1).
 *  - Transactional, idempotent forward migrations + clean rollback (§4.1).
 *  - First-class tenant ownership (`initiator_id`) + composite foreign keys `(probe_id, initiator_id)`.
 *  - Route handlers access tenant data exclusively through `ScopedInitiatorRepo` (which binds
 *    `initiator_id` into every WHERE clause), structurally preventing forgotten tenant filters (§5.3).
 *  - Plaintext secrets (initiator API keys, short link tokens, respondent session tokens) are NEVER
 *    persisted in SQLite — only SHA-256 hex digests are stored (§4.3, §6.5).
 *  - `audit_logs` is append-only at the SQLite engine level via BEFORE UPDATE / BEFORE DELETE triggers (§4.1).
 *  - Zero LLM dependency (no orchestrator/turn progression/quotas/dashboard/memory queries — Step 3b/3c).
 */

import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import {
  generateInitiatorApiKey,
  generateResourceId,
  generateSessionToken,
  generateShortLinkToken,
  safeEqualHex,
  sha256Hex,
} from './crypto.js';
import { assertValidReservationBounds } from './quota.js';
import {
  NON_MEDICAL_DISCLAIMER,
  WORKPLACE_DELEGATION_NOTICE,
  type ApprovedBriefPayload,
  type AuditLogInput,
  type AuditLogRecord,
  type DashboardProbeItem,
  type DashboardSearchPage,
  type DashboardSearchResultItem,
  type FlowMode,
  type InitiatorBriefResponse,
  type InitiatorCredentialRecord,
  type InitiatorRecord,
  type InitiatorRoleContext,
  type ProbeRecord,
  type RedeemShortLinkResponse,
  type RespondentProbeView,
  type RespondentSessionResponse,
  type ShortLinkOwnerView,
  type UsageAggregateSummary,
} from './types.js';

// ============================================================================
// Constants & Runtime Version Check (§8.1)
// ============================================================================

export const DEFAULT_PROBE_TTL_HOURS = 24;
export const DEFAULT_SESSION_TTL_HOURS = 23;
export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_MAX_TURNS = 8;
export const DEFAULT_MAX_TOKENS = 20_000;
/**
 * Dedicated system initiator namespace for direct self-exploration (`flow_mode = 'solo'`).
 * Never issued any `initiator_credentials` row, so no caller can authenticate as it or list
 * other users' solo sessions via initiator endpoints.
 */
export const SOLO_SYSTEM_INITIATOR_ID = 'ini_solo_system';

export class UnsupportedNodeRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedNodeRuntimeError';
  }
}

export class MigrationError extends Error {
  constructor(
    message: string,
    public readonly version: number,
    public readonly direction: 'up' | 'down',
  ) {
    super(message);
    this.name = 'MigrationError';
  }
}

export class DomainStateError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DomainStateError';
  }
}

/**
 * Verify Node.js runtime meets `>=22.13.0 <23.0.0` (matching root `package.json` engines,
 * where built-in `node:sqlite` requires no CLI flag).
 */
export function assertSupportedNodeVersion(versionString: string = process.versions.node): void {
  const parts = versionString.split('.').map((n) => Number.parseInt(n, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  if (major !== 22 || minor < 13) {
    throw new UnsupportedNodeRuntimeError(
      `Iceberg Probe server requires Node.js >=22.13.0 <23.0.0 for unflagged built-in node:sqlite (detected v${versionString}). Use Node 22.13+ LTS (<23).`,
    );
  }
}

/**
 * Lazily load Node built-in `node:sqlite` AFTER verifying Node >=22.13.0 <23.0.0 so
 * unsupported runtimes see a clean actionable error instead of ERR_UNKNOWN_BUILTIN_MODULE (§8.1).
 * `new DatabaseSync(dbPath)` runs OUTSIDE the catch block so filesystem/permission/corrupt-DB
 * errors propagate as standard runtime errors rather than being misclassified as Node version errors.
 */
export function openSqliteDatabase(dbPath: string): DatabaseSync {
  assertSupportedNodeVersion();
  const require = createRequire(import.meta.url);
  let DatabaseSyncCtor: new (path: string) => DatabaseSync;
  try {
    const sqlite = require('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSync };
    DatabaseSyncCtor = sqlite.DatabaseSync;
  } catch (err) {
    throw new UnsupportedNodeRuntimeError(
      `Failed to load built-in node:sqlite on Node v${process.versions.node} (requires Node >=22.13.0 <23.0.0): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return new DatabaseSyncCtor(dbPath);
}

// ============================================================================
// Schema Migrations (Forward + Rollback + Idempotent — §4.1)
// ============================================================================

export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
  down: (db: DatabaseSync) => void;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: '001_step3a_foundation_and_security_boundaries',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE initiators (
          id TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          role_context TEXT NOT NULL DEFAULT 'general'
            CHECK (role_context IN ('general', 'counselor', 'coach', 'workplace_manager', 'workplace_hr')),
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'disabled')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE initiator_credentials (
          id TEXT PRIMARY KEY,
          initiator_id TEXT NOT NULL REFERENCES initiators(id) ON DELETE RESTRICT,
          key_prefix TEXT NOT NULL,
          key_hash TEXT NOT NULL UNIQUE,
          label TEXT NOT NULL DEFAULT 'default',
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'revoked')),
          expires_at TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );
        CREATE INDEX idx_initiator_credentials_initiator ON initiator_credentials(initiator_id);

        CREATE TABLE probes (
          id TEXT PRIMARY KEY,
          initiator_id TEXT NOT NULL REFERENCES initiators(id) ON DELETE RESTRICT,
          topic TEXT NOT NULL,
          opening_prompt TEXT NOT NULL DEFAULT '',
          flow_mode TEXT NOT NULL DEFAULT 'delegated'
            CHECK (flow_mode IN ('solo', 'delegated')),
          workplace_delegated INTEGER NOT NULL DEFAULT 0
            CHECK (workplace_delegated IN (0, 1)),
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'revoked', 'completed', 'expired')),
          max_turns INTEGER NOT NULL DEFAULT 8
            CHECK (max_turns >= 1 AND max_turns <= 30),
          max_tokens INTEGER NOT NULL DEFAULT 20000
            CHECK (max_tokens >= 1000),
          expires_at TEXT NOT NULL,
          purge_after TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revoked_at TEXT,
          UNIQUE (id, initiator_id)
        );
        CREATE INDEX idx_probes_initiator ON probes(initiator_id, created_at DESC);

        CREATE TABLE short_links (
          id TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'redeemed', 'revoked', 'expired')),
          expires_at TEXT NOT NULL,
          redeemed_at TEXT,
          redeemed_session_id TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (probe_id, initiator_id) REFERENCES probes(id, initiator_id) ON DELETE RESTRICT
        );
        CREATE INDEX idx_short_links_probe_tenant ON short_links(probe_id, initiator_id);

        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          short_link_id TEXT NOT NULL REFERENCES short_links(id) ON DELETE RESTRICT,
          session_token_hash TEXT NOT NULL UNIQUE,
          subject_id TEXT,
          is_anonymous INTEGER NOT NULL DEFAULT 1
            CHECK (is_anonymous IN (0, 1)),
          phase TEXT NOT NULL DEFAULT 'exploring'
            CHECK (phase IN ('exploring', 'converging', 'completed', 'crisis_halted')),
          crisis_halted INTEGER NOT NULL DEFAULT 0
            CHECK (crisis_halted IN (0, 1)),
          turn_count INTEGER NOT NULL DEFAULT 0
            CHECK (turn_count >= 0),
          tokens_used INTEGER NOT NULL DEFAULT 0
            CHECK (tokens_used >= 0),
          approval_status TEXT NOT NULL DEFAULT 'unapproved'
            CHECK (approval_status IN ('unapproved', 'pending_pii_review', 'approved', 'withheld_crisis')),
          convergence_status TEXT
            CHECK (convergence_status IS NULL OR convergence_status IN ('converged', 'escape_requested', 'unconverged_budget_exhausted')),
          approved_brief_json TEXT,
          approved_at TEXT,
          expires_at TEXT NOT NULL,
          purge_after TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (probe_id, initiator_id) REFERENCES probes(id, initiator_id) ON DELETE RESTRICT
        );
        CREATE INDEX idx_sessions_probe_tenant ON sessions(probe_id, initiator_id);

        CREATE TABLE iceberg_nodes (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          node_key TEXT NOT NULL,
          node_type TEXT NOT NULL
            CHECK (node_type IN ('surface_A', 'defense_shell', 'assumption', 'tension', 'core_B')),
          label TEXT NOT NULL,
          confidence INTEGER NOT NULL DEFAULT 50
            CHECK (confidence >= 0 AND confidence <= 100),
          status TEXT NOT NULL DEFAULT 'draft'
            CHECK (status IN ('draft', 'confirmed', 'edited', 'rejected')),
          source TEXT NOT NULL DEFAULT 'auto_inferred'
            CHECK (source IN ('auto_inferred', 'history_judgment', 'user_edit')),
          version INTEGER NOT NULL DEFAULT 1
            CHECK (version >= 1),
          share_approved INTEGER NOT NULL DEFAULT 0
            CHECK (share_approved IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (session_id, node_key),
          FOREIGN KEY (probe_id, initiator_id) REFERENCES probes(id, initiator_id) ON DELETE RESTRICT
        );
        CREATE INDEX idx_iceberg_nodes_session ON iceberg_nodes(session_id);

        CREATE TABLE audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          occurred_at TEXT NOT NULL,
          event_type TEXT NOT NULL
            CHECK (event_type IN (
              'probe_created',
              'probe_read',
              'probe_revoked',
              'short_link_issued',
              'short_link_redeemed',
              'short_link_access_denied',
              'short_link_revoked',
              'session_access',
              'session_access_denied',
              'unauthorized_access_attempt',
              'auth_failed',
              'credential_issued',
              'credential_revoked'
            )),
          outcome TEXT NOT NULL
            CHECK (outcome IN ('success', 'denied')),
          initiator_id TEXT,
          probe_id TEXT,
          short_link_id TEXT,
          session_id TEXT,
          source_ip TEXT NOT NULL DEFAULT 'unknown',
          user_agent TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX idx_audit_logs_occurred ON audit_logs(occurred_at DESC);
        CREATE INDEX idx_audit_logs_event ON audit_logs(event_type, outcome);

        CREATE TRIGGER audit_logs_no_update
        BEFORE UPDATE ON audit_logs
        BEGIN
          SELECT RAISE(ABORT, 'audit_logs is append-only: UPDATE forbidden');
        END;

        CREATE TRIGGER audit_logs_no_delete
        BEFORE DELETE ON audit_logs
        BEGIN
          SELECT RAISE(ABORT, 'audit_logs is append-only: DELETE forbidden');
        END;
      `);
    },
    down(db: DatabaseSync): void {
      db.exec(`
        DROP TRIGGER IF EXISTS audit_logs_no_delete;
        DROP TRIGGER IF EXISTS audit_logs_no_update;
        DROP TABLE IF EXISTS audit_logs;
        DROP TABLE IF EXISTS iceberg_nodes;
        DROP TABLE IF EXISTS sessions;
        DROP TABLE IF EXISTS short_links;
        DROP TABLE IF EXISTS probes;
        DROP TABLE IF EXISTS initiator_credentials;
        DROP TABLE IF EXISTS initiators;
      `);
    },
  },
  {
    version: 2,
    name: '002_hardened_tenant_fks_and_retention_check',
    up(db: DatabaseSync): void {
      // Topological table rebuild under PRAGMA foreign_keys = ON:
      // Any existing row violating the new ternary tenant FKs or CHECK (purge_after > expires_at)
      // fails INSERT immediately and rolls back the entire transaction (zero silent drops/rewrites).
      db.exec(`
        CREATE TABLE probes_v2 (
          id TEXT PRIMARY KEY,
          initiator_id TEXT NOT NULL REFERENCES initiators(id) ON DELETE RESTRICT,
          topic TEXT NOT NULL,
          opening_prompt TEXT NOT NULL DEFAULT '',
          flow_mode TEXT NOT NULL DEFAULT 'delegated'
            CHECK (flow_mode IN ('solo', 'delegated')),
          workplace_delegated INTEGER NOT NULL DEFAULT 0
            CHECK (workplace_delegated IN (0, 1)),
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'revoked', 'completed', 'expired')),
          max_turns INTEGER NOT NULL DEFAULT 8
            CHECK (max_turns >= 1 AND max_turns <= 30),
          max_tokens INTEGER NOT NULL DEFAULT 20000
            CHECK (max_tokens >= 1000),
          expires_at TEXT NOT NULL,
          purge_after TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revoked_at TEXT,
          CHECK (purge_after > expires_at),
          UNIQUE (id, initiator_id)
        );
        INSERT INTO probes_v2 (
          id, initiator_id, topic, opening_prompt, flow_mode, workplace_delegated,
          status, max_turns, max_tokens, expires_at, purge_after, created_at, updated_at, revoked_at
        )
        SELECT
          id, initiator_id, topic, opening_prompt, flow_mode, workplace_delegated,
          status, max_turns, max_tokens, expires_at, purge_after, created_at, updated_at, revoked_at
        FROM probes;

        CREATE TABLE short_links_v2 (
          id TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'redeemed', 'revoked', 'expired')),
          expires_at TEXT NOT NULL,
          redeemed_at TEXT,
          redeemed_session_id TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (id, probe_id, initiator_id),
          FOREIGN KEY (probe_id, initiator_id) REFERENCES probes_v2(id, initiator_id) ON DELETE RESTRICT
        );
        INSERT INTO short_links_v2 (
          id, probe_id, initiator_id, token_hash, status, expires_at,
          redeemed_at, redeemed_session_id, revoked_at, created_at
        )
        SELECT
          id, probe_id, initiator_id, token_hash, status, expires_at,
          redeemed_at, redeemed_session_id, revoked_at, created_at
        FROM short_links;

        CREATE TABLE sessions_v2 (
          id TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          short_link_id TEXT NOT NULL,
          session_token_hash TEXT NOT NULL UNIQUE,
          subject_id TEXT,
          is_anonymous INTEGER NOT NULL DEFAULT 1
            CHECK (is_anonymous IN (0, 1)),
          phase TEXT NOT NULL DEFAULT 'exploring'
            CHECK (phase IN ('exploring', 'converging', 'completed', 'crisis_halted')),
          crisis_halted INTEGER NOT NULL DEFAULT 0
            CHECK (crisis_halted IN (0, 1)),
          turn_count INTEGER NOT NULL DEFAULT 0
            CHECK (turn_count >= 0),
          tokens_used INTEGER NOT NULL DEFAULT 0
            CHECK (tokens_used >= 0),
          approval_status TEXT NOT NULL DEFAULT 'unapproved'
            CHECK (approval_status IN ('unapproved', 'pending_pii_review', 'approved', 'withheld_crisis')),
          convergence_status TEXT
            CHECK (convergence_status IS NULL OR convergence_status IN ('converged', 'escape_requested', 'unconverged_budget_exhausted')),
          approved_brief_json TEXT,
          approved_at TEXT,
          expires_at TEXT NOT NULL,
          purge_after TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (purge_after > expires_at),
          UNIQUE (id, probe_id, initiator_id),
          FOREIGN KEY (probe_id, initiator_id) REFERENCES probes_v2(id, initiator_id) ON DELETE RESTRICT,
          FOREIGN KEY (short_link_id, probe_id, initiator_id) REFERENCES short_links_v2(id, probe_id, initiator_id) ON DELETE RESTRICT
        );
        INSERT INTO sessions_v2 (
          id, probe_id, initiator_id, short_link_id, session_token_hash, subject_id,
          is_anonymous, phase, crisis_halted, turn_count, tokens_used, approval_status,
          convergence_status, approved_brief_json, approved_at, expires_at, purge_after, created_at, updated_at
        )
        SELECT
          id, probe_id, initiator_id, short_link_id, session_token_hash, subject_id,
          is_anonymous, phase, crisis_halted, turn_count, tokens_used, approval_status,
          convergence_status, approved_brief_json, approved_at, expires_at, purge_after, created_at, updated_at
        FROM sessions;

        CREATE TABLE iceberg_nodes_v2 (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          node_key TEXT NOT NULL,
          node_type TEXT NOT NULL
            CHECK (node_type IN ('surface_A', 'defense_shell', 'assumption', 'tension', 'core_B')),
          label TEXT NOT NULL,
          confidence INTEGER NOT NULL DEFAULT 50
            CHECK (confidence >= 0 AND confidence <= 100),
          status TEXT NOT NULL DEFAULT 'draft'
            CHECK (status IN ('draft', 'confirmed', 'edited', 'rejected')),
          source TEXT NOT NULL DEFAULT 'auto_inferred'
            CHECK (source IN ('auto_inferred', 'history_judgment', 'user_edit')),
          version INTEGER NOT NULL DEFAULT 1
            CHECK (version >= 1),
          share_approved INTEGER NOT NULL DEFAULT 0
            CHECK (share_approved IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (session_id, node_key),
          FOREIGN KEY (session_id, probe_id, initiator_id) REFERENCES sessions_v2(id, probe_id, initiator_id) ON DELETE CASCADE,
          FOREIGN KEY (probe_id, initiator_id) REFERENCES probes_v2(id, initiator_id) ON DELETE RESTRICT
        );
        INSERT INTO iceberg_nodes_v2 (
          id, session_id, probe_id, initiator_id, node_key, node_type, label,
          confidence, status, source, version, share_approved, created_at, updated_at
        )
        SELECT
          id, session_id, probe_id, initiator_id, node_key, node_type, label,
          confidence, status, source, version, share_approved, created_at, updated_at
        FROM iceberg_nodes;

        DROP TABLE iceberg_nodes;
        DROP TABLE sessions;
        DROP TABLE short_links;
        DROP TABLE probes;

        ALTER TABLE probes_v2 RENAME TO probes;
        ALTER TABLE short_links_v2 RENAME TO short_links;
        ALTER TABLE sessions_v2 RENAME TO sessions;
        ALTER TABLE iceberg_nodes_v2 RENAME TO iceberg_nodes;

        CREATE INDEX idx_probes_initiator ON probes(initiator_id, created_at DESC);
        CREATE INDEX idx_short_links_probe_tenant ON short_links(probe_id, initiator_id);
        CREATE INDEX idx_sessions_probe_tenant ON sessions(probe_id, initiator_id);
        CREATE INDEX idx_iceberg_nodes_session ON iceberg_nodes(session_id);
      `);
    },
    down(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE probes_v1 (
          id TEXT PRIMARY KEY,
          initiator_id TEXT NOT NULL REFERENCES initiators(id) ON DELETE RESTRICT,
          topic TEXT NOT NULL,
          opening_prompt TEXT NOT NULL DEFAULT '',
          flow_mode TEXT NOT NULL DEFAULT 'delegated'
            CHECK (flow_mode IN ('solo', 'delegated')),
          workplace_delegated INTEGER NOT NULL DEFAULT 0
            CHECK (workplace_delegated IN (0, 1)),
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'revoked', 'completed', 'expired')),
          max_turns INTEGER NOT NULL DEFAULT 8
            CHECK (max_turns >= 1 AND max_turns <= 30),
          max_tokens INTEGER NOT NULL DEFAULT 20000
            CHECK (max_tokens >= 1000),
          expires_at TEXT NOT NULL,
          purge_after TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revoked_at TEXT,
          UNIQUE (id, initiator_id)
        );
        INSERT INTO probes_v1 (
          id, initiator_id, topic, opening_prompt, flow_mode, workplace_delegated,
          status, max_turns, max_tokens, expires_at, purge_after, created_at, updated_at, revoked_at
        )
        SELECT
          id, initiator_id, topic, opening_prompt, flow_mode, workplace_delegated,
          status, max_turns, max_tokens, expires_at, purge_after, created_at, updated_at, revoked_at
        FROM probes;

        CREATE TABLE short_links_v1 (
          id TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'redeemed', 'revoked', 'expired')),
          expires_at TEXT NOT NULL,
          redeemed_at TEXT,
          redeemed_session_id TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (probe_id, initiator_id) REFERENCES probes_v1(id, initiator_id) ON DELETE RESTRICT
        );
        INSERT INTO short_links_v1 (
          id, probe_id, initiator_id, token_hash, status, expires_at,
          redeemed_at, redeemed_session_id, revoked_at, created_at
        )
        SELECT
          id, probe_id, initiator_id, token_hash, status, expires_at,
          redeemed_at, redeemed_session_id, revoked_at, created_at
        FROM short_links;

        CREATE TABLE sessions_v1 (
          id TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          short_link_id TEXT NOT NULL REFERENCES short_links_v1(id) ON DELETE RESTRICT,
          session_token_hash TEXT NOT NULL UNIQUE,
          subject_id TEXT,
          is_anonymous INTEGER NOT NULL DEFAULT 1
            CHECK (is_anonymous IN (0, 1)),
          phase TEXT NOT NULL DEFAULT 'exploring'
            CHECK (phase IN ('exploring', 'converging', 'completed', 'crisis_halted')),
          crisis_halted INTEGER NOT NULL DEFAULT 0
            CHECK (crisis_halted IN (0, 1)),
          turn_count INTEGER NOT NULL DEFAULT 0
            CHECK (turn_count >= 0),
          tokens_used INTEGER NOT NULL DEFAULT 0
            CHECK (tokens_used >= 0),
          approval_status TEXT NOT NULL DEFAULT 'unapproved'
            CHECK (approval_status IN ('unapproved', 'pending_pii_review', 'approved', 'withheld_crisis')),
          convergence_status TEXT
            CHECK (convergence_status IS NULL OR convergence_status IN ('converged', 'escape_requested', 'unconverged_budget_exhausted')),
          approved_brief_json TEXT,
          approved_at TEXT,
          expires_at TEXT NOT NULL,
          purge_after TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (probe_id, initiator_id) REFERENCES probes_v1(id, initiator_id) ON DELETE RESTRICT
        );
        INSERT INTO sessions_v1 (
          id, probe_id, initiator_id, short_link_id, session_token_hash, subject_id,
          is_anonymous, phase, crisis_halted, turn_count, tokens_used, approval_status,
          convergence_status, approved_brief_json, approved_at, expires_at, purge_after, created_at, updated_at
        )
        SELECT
          id, probe_id, initiator_id, short_link_id, session_token_hash, subject_id,
          is_anonymous, phase, crisis_halted, turn_count, tokens_used, approval_status,
          convergence_status, approved_brief_json, approved_at, expires_at, purge_after, created_at, updated_at
        FROM sessions;

        CREATE TABLE iceberg_nodes_v1 (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions_v1(id) ON DELETE CASCADE,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          node_key TEXT NOT NULL,
          node_type TEXT NOT NULL
            CHECK (node_type IN ('surface_A', 'defense_shell', 'assumption', 'tension', 'core_B')),
          label TEXT NOT NULL,
          confidence INTEGER NOT NULL DEFAULT 50
            CHECK (confidence >= 0 AND confidence <= 100),
          status TEXT NOT NULL DEFAULT 'draft'
            CHECK (status IN ('draft', 'confirmed', 'edited', 'rejected')),
          source TEXT NOT NULL DEFAULT 'auto_inferred'
            CHECK (source IN ('auto_inferred', 'history_judgment', 'user_edit')),
          version INTEGER NOT NULL DEFAULT 1
            CHECK (version >= 1),
          share_approved INTEGER NOT NULL DEFAULT 0
            CHECK (share_approved IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (session_id, node_key),
          FOREIGN KEY (probe_id, initiator_id) REFERENCES probes_v1(id, initiator_id) ON DELETE RESTRICT
        );
        INSERT INTO iceberg_nodes_v1 (
          id, session_id, probe_id, initiator_id, node_key, node_type, label,
          confidence, status, source, version, share_approved, created_at, updated_at
        )
        SELECT
          id, session_id, probe_id, initiator_id, node_key, node_type, label,
          confidence, status, source, version, share_approved, created_at, updated_at
        FROM iceberg_nodes;

        DROP TABLE iceberg_nodes;
        DROP TABLE sessions;
        DROP TABLE short_links;
        DROP TABLE probes;

        ALTER TABLE probes_v1 RENAME TO probes;
        ALTER TABLE short_links_v1 RENAME TO short_links;
        ALTER TABLE sessions_v1 RENAME TO sessions;
        ALTER TABLE iceberg_nodes_v1 RENAME TO iceberg_nodes;

        CREATE INDEX idx_probes_initiator ON probes(initiator_id, created_at DESC);
        CREATE INDEX idx_short_links_probe_tenant ON short_links(probe_id, initiator_id);
        CREATE INDEX idx_sessions_probe_tenant ON sessions(probe_id, initiator_id);
        CREATE INDEX idx_iceberg_nodes_session ON iceberg_nodes(session_id);
      `);
    },
  },
  {
    version: 3,
    name: '003_step3b_dialogue_state_and_usage',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE session_runtime_states (
          session_id TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          reflection_count INTEGER NOT NULL DEFAULT 0 CHECK (reflection_count >= 0),
          question_count INTEGER NOT NULL DEFAULT 0 CHECK (question_count >= 0),
          consecutive_questions INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_questions >= 0),
          consecutive_de_armor INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_de_armor >= 0),
          de_armor_latched INTEGER NOT NULL DEFAULT 0 CHECK (de_armor_latched IN (0, 1)),
          rolling_window_json TEXT NOT NULL DEFAULT '[]',
          escape_requested INTEGER NOT NULL DEFAULT 0 CHECK (escape_requested IN (0, 1)),
          derived_depth INTEGER NOT NULL DEFAULT 1 CHECK (derived_depth >= 1 AND derived_depth <= 6),
          core_b_stable_turns INTEGER NOT NULL DEFAULT 0 CHECK (core_b_stable_turns >= 0),
          graph_version INTEGER NOT NULL DEFAULT 0 CHECK (graph_version >= 0),
          last_diagnosis_json TEXT,
          encrypted_history_ciphertext TEXT,
          history_expires_at TEXT NOT NULL,
          history_purge_after TEXT NOT NULL,
          history_purged_at TEXT,
          respondent_deliverables_json TEXT,
          state_version INTEGER NOT NULL DEFAULT 1 CHECK (state_version >= 1),
          last_active_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (history_purge_after > history_expires_at),
          FOREIGN KEY (session_id, probe_id, initiator_id)
            REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_session_runtime_history_purge ON session_runtime_states(history_purge_after);

        CREATE TABLE llm_usage_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          recorded_at TEXT NOT NULL,
          usage_day TEXT NOT NULL,
          session_id TEXT NOT NULL,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          turn_number INTEGER NOT NULL CHECK (turn_number >= 0),
          model_fast TEXT,
          model_deep TEXT,
          llm_call_count INTEGER NOT NULL CHECK (llm_call_count >= 0),
          prompt_tokens INTEGER NOT NULL CHECK (prompt_tokens >= 0),
          completion_tokens INTEGER NOT NULL CHECK (completion_tokens >= 0),
          total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
          latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
          estimated_cost_usd REAL NOT NULL CHECK (estimated_cost_usd >= 0),
          degraded_to_template INTEGER NOT NULL DEFAULT 0 CHECK (degraded_to_template IN (0, 1)),
          is_crisis_session INTEGER NOT NULL DEFAULT 0 CHECK (is_crisis_session IN (0, 1)),
          FOREIGN KEY (session_id, probe_id, initiator_id)
            REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_llm_usage_day ON llm_usage_logs(usage_day);
        CREATE INDEX idx_llm_usage_tenant ON llm_usage_logs(initiator_id, probe_id);

        -- Backfill runtime state rows for all pre-existing Step 3a (v1/v2) sessions (#1).
        -- Timestamps strictly satisfy CHECK (history_purge_after > history_expires_at).
        INSERT INTO session_runtime_states (
          session_id, probe_id, initiator_id,
          history_expires_at, history_purge_after, history_purged_at,
          state_version, last_active_at, updated_at
        )
        SELECT s.id,
               s.probe_id,
               s.initiator_id,
               strftime('%Y-%m-%dT%H:%M:%fZ', s.updated_at, '+24 hours'),
               strftime('%Y-%m-%dT%H:%M:%fZ', s.updated_at, '+25 hours'),
               CASE WHEN s.crisis_halted = 1 THEN s.updated_at ELSE NULL END,
               1,
               s.updated_at,
               s.updated_at
          FROM sessions s
         WHERE NOT EXISTS (
           SELECT 1 FROM session_runtime_states r WHERE r.session_id = s.id
         );

        -- Atomic cross-session / cross-instance global daily budget reservations (#3).
        CREATE TABLE global_budget_reservations (
          id TEXT PRIMARY KEY,
          usage_day TEXT NOT NULL,
          session_id TEXT NOT NULL,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          reserved_tokens INTEGER NOT NULL CHECK (reserved_tokens >= 0),
          reserved_cost_usd REAL NOT NULL CHECK (reserved_cost_usd >= 0),
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'settled', 'released')),
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (expires_at > created_at),
          FOREIGN KEY (session_id, probe_id, initiator_id)
            REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_global_budget_res_day_status
          ON global_budget_reservations(usage_day, status, expires_at);

        -- Shared multi-instance per-session turn lease (#4).
        CREATE TABLE session_turn_leases (
          session_id TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          lease_owner TEXT NOT NULL,
          acquired_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          CHECK (expires_at > acquired_at),
          FOREIGN KEY (session_id, probe_id, initiator_id)
            REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE
        );
      `);
    },
    down(db: DatabaseSync): void {
      db.exec(`
        DROP TABLE IF EXISTS session_turn_leases;
        DROP TABLE IF EXISTS global_budget_reservations;
        DROP TABLE IF EXISTS llm_usage_logs;
        DROP TABLE IF EXISTS session_runtime_states;
      `);
    },
  },
  {
    version: 4,
    name: '004_step3c_approval_and_delivery',
    up(db: DatabaseSync): void {
      db.exec(`
        -- R16: Versioned manual node edit history with ternary composite FK.
        CREATE TABLE node_edit_revisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          node_key TEXT NOT NULL,
          version INTEGER NOT NULL CHECK (version >= 1),
          previous_label TEXT NOT NULL,
          new_label TEXT NOT NULL,
          source TEXT NOT NULL
            CHECK (source IN ('auto_inferred', 'history_judgment', 'user_edit')),
          edited_at TEXT NOT NULL,
          FOREIGN KEY (session_id, probe_id, initiator_id)
            REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_node_edit_revisions_session
          ON node_edit_revisions(session_id, node_key, version);

        -- Step 3c: Approved brief delivery lifecycle, consent record & retention window.
        CREATE TABLE approved_brief_deliveries (
          session_id TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          initiator_id TEXT NOT NULL,
          status TEXT NOT NULL
            CHECK (status IN ('active', 'withdrawn', 'purged')),
          consent_version TEXT NOT NULL,
          workplace_double_confirmed INTEGER NOT NULL DEFAULT 0
            CHECK (workplace_double_confirmed IN (0, 1)),
          approved_at TEXT NOT NULL,
          withdrawn_at TEXT,
          expires_at TEXT NOT NULL,
          purge_after TEXT NOT NULL,
          purged_at TEXT,
          updated_at TEXT NOT NULL,
          CHECK (purge_after > expires_at),
          FOREIGN KEY (session_id, probe_id, initiator_id)
            REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE
        );
        CREATE INDEX idx_approved_deliveries_tenant
          ON approved_brief_deliveries(initiator_id, probe_id, status);
        CREATE INDEX idx_approved_deliveries_purge
          ON approved_brief_deliveries(purge_after);
      `);
    },
    down(db: DatabaseSync): void {
      db.exec(`
        DROP TABLE IF EXISTS approved_brief_deliveries;
        DROP TABLE IF EXISTS node_edit_revisions;
      `);
    },
  },
];

function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
}

export function getSchemaVersion(db: DatabaseSync): number {
  ensureMigrationsTable(db);
  const row = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
    .get() as { version: number } | undefined;
  return row?.version ?? 0;
}

/**
 * Run pending forward migrations transactionally and idempotently.
 * Any error rolls back the failing migration completely so no partial schema remains.
 */
export function runMigrations(
  db: DatabaseSync,
  migrations: readonly Migration[] = MIGRATIONS,
  nowIso: () => string = () => new Date().toISOString(),
): { applied: number[]; current_version: number } {
  ensureMigrationsTable(db);
  const rows = db.prepare('SELECT version FROM schema_migrations').all() as Array<{
    version: number;
  }>;
  const appliedSet = new Set(rows.map((r) => r.version));

  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  const newlyApplied: number[] = [];

  for (const m of sorted) {
    if (appliedSet.has(m.version)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      m.up(db);
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(m.version, m.name, nowIso());
      db.exec('COMMIT');
      newlyApplied.push(m.version);
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore if SQLite already auto-rolled back
      }
      throw new MigrationError(
        `Migration v${m.version} (${m.name}) failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`,
        m.version,
        'up',
      );
    }
  }

  return {
    applied: newlyApplied,
    current_version: getSchemaVersion(db),
  };
}

/**
 * Roll back applied migrations down to `targetVersion` (default 0 = clean empty schema).
 * Each rollback step runs atomically in a transaction.
 */
export function rollbackMigrations(
  db: DatabaseSync,
  targetVersion = 0,
  migrations: readonly Migration[] = MIGRATIONS,
): { rolled_back: number[]; current_version: number } {
  ensureMigrationsTable(db);
  const rows = db
    .prepare('SELECT version FROM schema_migrations WHERE version > ? ORDER BY version DESC')
    .all(targetVersion) as Array<{ version: number }>;

  const byVersion = new Map(migrations.map((m) => [m.version, m]));
  const rolledBack: number[] = [];

  for (const { version } of rows) {
    const m = byVersion.get(version);
    if (!m) {
      throw new MigrationError(
        `Cannot roll back unknown migration version ${version}`,
        version,
        'down',
      );
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      m.down(db);
      db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(version);
      db.exec('COMMIT');
      rolledBack.push(version);
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore if already rolled back
      }
      throw new MigrationError(
        `Rollback of migration v${version} (${m.name}) failed: ${err instanceof Error ? err.message : String(err)}`,
        version,
        'down',
      );
    }
  }

  return {
    rolled_back: rolledBack,
    current_version: getSchemaVersion(db),
  };
}

// ============================================================================
// Helpers
// ============================================================================

function addSecondsIso(baseIso: string, seconds: number): string {
  const ms = Date.parse(baseIso);
  return new Date(ms + seconds * 1_000).toISOString();
}

function addHoursIso(baseIso: string, hours: number): string {
  const ms = Date.parse(baseIso);
  return new Date(ms + hours * 3_600_000).toISOString();
}

function addDaysIso(baseIso: string, days: number): string {
  const ms = Date.parse(baseIso);
  return new Date(ms + days * 86_400_000).toISOString();
}

function mapProbeRow(row: Record<string, unknown>): ProbeRecord {
  return {
    id: String(row.id),
    initiator_id: String(row.initiator_id),
    topic: String(row.topic),
    opening_prompt: String(row.opening_prompt ?? ''),
    flow_mode: row.flow_mode as FlowMode,
    workplace_delegated: Number(row.workplace_delegated) === 1,
    status: row.status as ProbeRecord['status'],
    max_turns: Number(row.max_turns),
    max_tokens: Number(row.max_tokens),
    expires_at: String(row.expires_at),
    purge_after: String(row.purge_after),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    revoked_at: row.revoked_at === null ? null : String(row.revoked_at),
  };
}

function mapShortLinkOwnerView(row: Record<string, unknown>): ShortLinkOwnerView {
  return {
    id: String(row.id),
    probe_id: String(row.probe_id),
    status: row.status as ShortLinkOwnerView['status'],
    expires_at: String(row.expires_at),
    redeemed_at: row.redeemed_at === null ? null : String(row.redeemed_at),
    revoked_at: row.revoked_at === null ? null : String(row.revoked_at),
    created_at: String(row.created_at),
  };
}

function buildRespondentProbeView(probe: {
  topic: string;
  opening_prompt: string;
  flow_mode: FlowMode;
  workplace_delegated: boolean;
  max_turns: number;
  expires_at: string;
}): RespondentProbeView {
  return {
    topic: probe.topic,
    opening_prompt: probe.opening_prompt,
    flow_mode: probe.flow_mode,
    workplace_delegated: probe.workplace_delegated,
    workplace_notice: probe.workplace_delegated ? WORKPLACE_DELEGATION_NOTICE : null,
    max_turns: probe.max_turns,
    expires_at: probe.expires_at,
    disclaimer: NON_MEDICAL_DISCLAIMER,
  };
}

// ============================================================================
// Tenant-Scoped Repository (§5.3 — hard-binds initiator_id on every query)
// ============================================================================

export interface CreateProbeInput {
  topic: string;
  opening_prompt?: string;
  flow_mode?: FlowMode;
  workplace_delegated?: boolean;
  max_turns?: number;
  max_tokens?: number;
  expires_in_hours?: number;
  retention_days?: number;
}

export class ScopedInitiatorRepo {
  constructor(
    private readonly db: DatabaseSync,
    public readonly initiatorId: string,
    private readonly nowIso: () => string,
  ) {}

  createProbe(input: CreateProbeInput): {
    probe: ProbeRecord;
    short_link: ShortLinkOwnerView & { token: string };
  } {
    const now = this.nowIso();
    const probeId = generateResourceId('prb');
    const linkId = generateResourceId('lnk');
    const plaintextToken = generateShortLinkToken();
    const tokenHash = sha256Hex(plaintextToken);

    const flowMode: FlowMode = input.flow_mode ?? 'delegated';
    const maxTurns = input.max_turns ?? DEFAULT_MAX_TURNS;
    const maxTokens = input.max_tokens ?? DEFAULT_MAX_TOKENS;
    const expiresInHours = input.expires_in_hours ?? DEFAULT_PROBE_TTL_HOURS;
    const retentionDays = input.retention_days ?? DEFAULT_RETENTION_DAYS;
    const expiresAt = addHoursIso(now, expiresInHours);
    const purgeAfter = addDaysIso(now, retentionDays);

    if (!(purgeAfter > expiresAt)) {
      throw new DomainStateError(
        'invalid_retention_window',
        'purge_after must be strictly later than expires_at',
      );
    }

    // Derive workplace_delegated automatically if initiator's role_context is workplace_manager/workplace_hr
    const initRow = this.db
      .prepare('SELECT role_context FROM initiators WHERE id = ?')
      .get(this.initiatorId) as { role_context: InitiatorRoleContext } | undefined;
    const isWorkplaceRole =
      initRow?.role_context === 'workplace_manager' || initRow?.role_context === 'workplace_hr';
    const workplaceDelegated = Boolean(input.workplace_delegated) || isWorkplaceRole;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO probes (
            id, initiator_id, topic, opening_prompt, flow_mode, workplace_delegated,
            status, max_turns, max_tokens, expires_at, purge_after, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          probeId,
          this.initiatorId,
          input.topic.trim(),
          (input.opening_prompt ?? '').trim(),
          flowMode,
          workplaceDelegated ? 1 : 0,
          maxTurns,
          maxTokens,
          expiresAt,
          purgeAfter,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO short_links (
            id, probe_id, initiator_id, token_hash, status, expires_at, created_at
          ) VALUES (?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(linkId, probeId, this.initiatorId, tokenHash, expiresAt, now);

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    const probeRow = this.db
      .prepare('SELECT * FROM probes WHERE id = ? AND initiator_id = ?')
      .get(probeId, this.initiatorId) as Record<string, unknown>;
    const linkRow = this.db
      .prepare('SELECT * FROM short_links WHERE id = ? AND initiator_id = ?')
      .get(linkId, this.initiatorId) as Record<string, unknown>;

    return {
      probe: mapProbeRow(probeRow),
      short_link: {
        ...mapShortLinkOwnerView(linkRow),
        token: plaintextToken,
      },
    };
  }

  listProbes(): ProbeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM probes WHERE initiator_id = ? ORDER BY created_at DESC')
      .all(this.initiatorId) as Array<Record<string, unknown>>;
    return rows.map(mapProbeRow);
  }

  getProbeWithLinks(probeId: string): {
    probe: ProbeRecord;
    short_links: ShortLinkOwnerView[];
  } | null {
    const probeRow = this.db
      .prepare('SELECT * FROM probes WHERE id = ? AND initiator_id = ?')
      .get(probeId, this.initiatorId) as Record<string, unknown> | undefined;
    if (!probeRow) return null;

    const linkRows = this.db
      .prepare(
        'SELECT * FROM short_links WHERE probe_id = ? AND initiator_id = ? ORDER BY created_at DESC',
      )
      .all(probeId, this.initiatorId) as Array<Record<string, unknown>>;

    return {
      probe: mapProbeRow(probeRow),
      short_links: linkRows.map(mapShortLinkOwnerView),
    };
  }

  revokeProbe(probeId: string): { revoked: boolean; revoked_links: number } {
    const now = this.nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const probeRes = this.db
        .prepare(
          `UPDATE probes
              SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?), updated_at = ?
            WHERE id = ? AND initiator_id = ?`,
        )
        .run(now, now, probeId, this.initiatorId);

      if (probeRes.changes === 0) {
        this.db.exec('ROLLBACK');
        return { revoked: false, revoked_links: 0 };
      }

      const linksRes = this.db
        .prepare(
          `UPDATE short_links
              SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?)
            WHERE probe_id = ? AND initiator_id = ? AND status = 'active'`,
        )
        .run(now, probeId, this.initiatorId);

      this.db.exec('COMMIT');
      return { revoked: true, revoked_links: Number(linksRes.changes) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  issueShortLink(
    probeId: string,
    expiresInHours?: number,
  ): (ShortLinkOwnerView & { token: string }) | null {
    const now = this.nowIso();
    const probeRow = this.db
      .prepare('SELECT * FROM probes WHERE id = ? AND initiator_id = ?')
      .get(probeId, this.initiatorId) as Record<string, unknown> | undefined;
    if (!probeRow) return null;

    const probe = mapProbeRow(probeRow);
    if (probe.status !== 'active' || probe.expires_at <= now) {
      throw new DomainStateError(
        'probe_not_active',
        'Cannot issue short link for a revoked, completed, or expired probe',
      );
    }

    const linkId = generateResourceId('lnk');
    const plaintextToken = generateShortLinkToken();
    const tokenHash = sha256Hex(plaintextToken);
    const requestedExpiry = expiresInHours ? addHoursIso(now, expiresInHours) : probe.expires_at;
    // Short link must never outlive its parent probe
    const effectiveExpiry = requestedExpiry < probe.expires_at ? requestedExpiry : probe.expires_at;

    this.db
      .prepare(
        `INSERT INTO short_links (
          id, probe_id, initiator_id, token_hash, status, expires_at, created_at
        ) VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(linkId, probeId, this.initiatorId, tokenHash, effectiveExpiry, now);

    const row = this.db
      .prepare('SELECT * FROM short_links WHERE id = ? AND initiator_id = ?')
      .get(linkId, this.initiatorId) as Record<string, unknown>;

    return {
      ...mapShortLinkOwnerView(row),
      token: plaintextToken,
    };
  }

  revokeShortLink(probeId: string, linkId: string): boolean {
    const now = this.nowIso();
    const res = this.db
      .prepare(
        `UPDATE short_links
            SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?)
          WHERE id = ? AND probe_id = ? AND initiator_id = ?`,
      )
      .run(now, linkId, probeId, this.initiatorId);
    return res.changes > 0;
  }

  rotateCredential(options: {
    label?: string;
    expires_in_days?: number;
    revoke_previous_credential_id?: string;
  }): {
    credential: Omit<InitiatorCredentialRecord, 'key_hash'>;
    api_key: string;
    revoked_previous: boolean;
  } {
    const now = this.nowIso();
    const credId = generateResourceId('cred');
    const generated = generateInitiatorApiKey();
    const expiresAt =
      options.expires_in_days !== undefined ? addDaysIso(now, options.expires_in_days) : null;

    let revokedPrevious = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO initiator_credentials (
            id, initiator_id, key_prefix, key_hash, label, status, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          credId,
          this.initiatorId,
          generated.prefix,
          generated.hash,
          (options.label ?? 'rotated').trim() || 'rotated',
          expiresAt,
          now,
        );

      if (options.revoke_previous_credential_id) {
        const rev = this.db
          .prepare(
            `UPDATE initiator_credentials
                SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?)
              WHERE id = ? AND initiator_id = ?`,
          )
          .run(now, options.revoke_previous_credential_id, this.initiatorId);
        revokedPrevious = rev.changes > 0;
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    return {
      credential: {
        id: credId,
        initiator_id: this.initiatorId,
        key_prefix: generated.prefix,
        label: (options.label ?? 'rotated').trim() || 'rotated',
        status: 'active',
        expires_at: expiresAt,
        revoked_at: null,
        created_at: now,
        last_used_at: null,
      },
      api_key: generated.plaintext,
      revoked_previous: revokedPrevious,
    };
  }

  revokeCredential(credentialId: string): boolean {
    const now = this.nowIso();
    const res = this.db
      .prepare(
        `UPDATE initiator_credentials
            SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?)
          WHERE id = ? AND initiator_id = ?`,
      )
      .run(now, credentialId, this.initiatorId);
    return res.changes > 0;
  }

  // --------------------------------------------------------------------------
  // Step 3c: Tenant-Scoped Initiator Dashboard & Approved-Brief Search (R13)
  // --------------------------------------------------------------------------

  /**
   * List initiator's probes with high-level progress (`pending` / `in_progress` / `delivered` / `expired`).
   *
   * Security & Retention invariants:
   *  - Strictly scoped to `WHERE p.initiator_id = ?`.
   *  - Visibility is governed strictly by `d.expires_at > ?` (NEVER `d.purge_after`, which is
   *    reserved exclusively for hard-deletion cleanup).
   *  - Expired deliveries or expired probes without an active delivery show `expired` ("已过期")
   *    with `has_approved_brief: false` and `approved_at: null` (zero content exposed).
   *  - NEVER exposes draft content, node counts, hidden-node existence, or crisis status:
   *    unapproved, withdrawn, pending_pii_review, and withheld_crisis sessions during probe validity
   *    ALL appear identically as `in_progress` ("梳理中") with `has_approved_brief: false`.
   */
  listDashboardProbes(): DashboardProbeItem[] {
    const now = this.nowIso();
    const rows = this.db
      .prepare(
        `SELECT p.id AS probe_id,
                p.topic,
                p.status AS probe_status,
                p.workplace_delegated,
                p.created_at,
                p.expires_at,
                (SELECT COUNT(*)
                   FROM sessions s
                  WHERE s.probe_id = p.id AND s.initiator_id = p.initiator_id) AS session_count,
                (SELECT MAX(d.approved_at)
                   FROM sessions s
                   JOIN approved_brief_deliveries d
                     ON d.session_id = s.id AND d.probe_id = s.probe_id AND d.initiator_id = s.initiator_id
                  WHERE s.probe_id = p.id
                    AND s.initiator_id = p.initiator_id
                    AND s.crisis_halted = 0
                    AND s.approval_status = 'approved'
                    AND s.approved_brief_json IS NOT NULL
                    AND d.status = 'active'
                    AND d.expires_at > ?) AS latest_approved_at,
                (SELECT COUNT(*)
                   FROM sessions s
                   JOIN approved_brief_deliveries d
                     ON d.session_id = s.id AND d.probe_id = s.probe_id AND d.initiator_id = s.initiator_id
                  WHERE s.probe_id = p.id
                    AND s.initiator_id = p.initiator_id
                    AND s.crisis_halted = 0
                    AND ((d.status = 'active' AND d.expires_at <= ?) OR d.status = 'purged')) AS expired_delivery_count
           FROM probes p
          WHERE p.initiator_id = ?
          ORDER BY p.created_at DESC`,
      )
      .all(now, now, this.initiatorId) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const approvedAt = r.latest_approved_at === null ? null : String(r.latest_approved_at);
      const sessionCount = Number(r.session_count ?? 0);
      const expiredDeliveryCount = Number(r.expired_delivery_count ?? 0);
      const probeExpiresAt = String(r.expires_at);
      const isExpired = approvedAt === null && (expiredDeliveryCount > 0 || probeExpiresAt <= now);

      const progressStatus: DashboardProbeItem['progress_status'] = approvedAt
        ? 'delivered'
        : isExpired
          ? 'expired'
          : sessionCount > 0
            ? 'in_progress'
            : 'pending';
      const progressLabel: DashboardProbeItem['progress_label'] =
        progressStatus === 'delivered'
          ? '已回传'
          : progressStatus === 'expired'
            ? '已过期'
            : progressStatus === 'in_progress'
              ? '梳理中'
              : '待填写';
      return {
        probe_id: String(r.probe_id),
        topic: String(r.topic),
        probe_status: r.probe_status as ProbeRecord['status'],
        workplace_delegated: Number(r.workplace_delegated) === 1,
        progress_status: progressStatus,
        progress_label: progressLabel,
        has_approved_brief: approvedAt !== null,
        approved_at: approvedAt,
        created_at: String(r.created_at),
        expires_at: probeExpiresAt,
      };
    });
  }

  /**
   * Read the active unexpired approved brief for a single owned probe.
   * Returns `null` (which routes map to uniform 404) if probe does not exist, belongs to another
   * initiator, has no approved brief, was withdrawn, expired past `expires_at`, or was crisis-halted!
   */
  getApprovedBriefForProbe(probeId: string): InitiatorBriefResponse | null {
    const now = this.nowIso();
    const row = this.db
      .prepare(
        `SELECT p.id AS probe_id,
                p.topic,
                p.workplace_delegated,
                s.approved_brief_json,
                d.approved_at
           FROM probes p
           JOIN sessions s
             ON s.probe_id = p.id AND s.initiator_id = p.initiator_id
           JOIN approved_brief_deliveries d
             ON d.session_id = s.id AND d.probe_id = s.probe_id AND d.initiator_id = s.initiator_id
          WHERE p.id = ?
            AND p.initiator_id = ?
            AND s.crisis_halted = 0
            AND s.approval_status = 'approved'
            AND s.approved_brief_json IS NOT NULL
            AND d.status = 'active'
            AND d.expires_at > ?
          ORDER BY d.approved_at DESC
          LIMIT 1`,
      )
      .get(probeId, this.initiatorId, now) as
      | {
          probe_id: string;
          topic: string;
          workplace_delegated: number;
          approved_brief_json: string;
          approved_at: string;
        }
      | undefined;

    if (!row) return null;

    try {
      const brief = JSON.parse(row.approved_brief_json) as ApprovedBriefPayload;
      return {
        probe_id: row.probe_id,
        topic: brief.topic,
        workplace_delegated: Number(row.workplace_delegated) === 1,
        approved_at: row.approved_at,
        brief,
      };
    } catch {
      return null;
    }
  }

  /**
   * Tenant-isolated, SQL-pushed-down, cursor-paginated search across ONLY the authenticated
   * initiator's active unexpired approved briefs (§2.7, PR #7 #2/#3).
   *
   * All filters (`initiator_id`, `expires_at > now`, `probe_id`, `from`/`to` time bounds,
   * keyset `cursor`, and keyword matching via SQLite `json_extract` + `instr`) execute in SQLite
   * with a hard `LIMIT (limit + 1)` cap (default 20, max 50).
   */
  searchApprovedBriefs(params: {
    q?: string;
    probe_id?: string;
    from?: string;
    to?: string;
    limit?: number;
    cursor?: { approved_at: string; session_id: string };
  }): DashboardSearchPage {
    const now = this.nowIso();
    const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 20)));

    const whereClauses: string[] = [
      'p.initiator_id = ?',
      's.crisis_halted = 0',
      "s.approval_status = 'approved'",
      's.approved_brief_json IS NOT NULL',
      "d.status = 'active'",
      'd.expires_at > ?',
    ];
    const sqlParams: Array<string | number> = [this.initiatorId, now];

    const probeFilter = params.probe_id?.trim() ?? '';
    if (probeFilter.length > 0) {
      whereClauses.push('p.id = ?');
      sqlParams.push(probeFilter);
    }

    const fromIso = params.from?.trim() ?? '';
    if (fromIso.length > 0) {
      whereClauses.push('d.approved_at >= ?');
      sqlParams.push(fromIso);
    }

    const toIso = params.to?.trim() ?? '';
    if (toIso.length > 0) {
      whereClauses.push('d.approved_at <= ?');
      sqlParams.push(toIso);
    }

    if (params.cursor) {
      whereClauses.push('(d.approved_at < ? OR (d.approved_at = ? AND s.id < ?))');
      sqlParams.push(
        params.cursor.approved_at,
        params.cursor.approved_at,
        params.cursor.session_id,
      );
    }

    const queryLower = params.q?.trim().toLowerCase() ?? '';
    if (queryLower.length > 0) {
      whereClauses.push(
        `(instr(lower(COALESCE(json_extract(s.approved_brief_json, '$.topic'), '')), ?) > 0
          OR instr(lower(COALESCE(json_extract(s.approved_brief_json, '$.markdown'), '')), ?) > 0)`,
      );
      sqlParams.push(queryLower, queryLower);
    }

    sqlParams.push(limit + 1);

    const rows = this.db
      .prepare(
        `SELECT s.id AS session_id,
                p.id AS probe_id,
                p.workplace_delegated,
                s.approved_brief_json,
                d.approved_at
           FROM probes p
           JOIN sessions s
             ON s.probe_id = p.id AND s.initiator_id = p.initiator_id
           JOIN approved_brief_deliveries d
             ON d.session_id = s.id AND d.probe_id = s.probe_id AND d.initiator_id = s.initiator_id
          WHERE ${whereClauses.join('\n            AND ')}
          ORDER BY d.approved_at DESC, s.id DESC
          LIMIT ?`,
      )
      .all(...sqlParams) as Array<{
      session_id: string;
      probe_id: string;
      workplace_delegated: number;
      approved_brief_json: string;
      approved_at: string;
    }>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;

    const results: DashboardSearchResultItem[] = [];
    for (const row of pageRows) {
      let brief: ApprovedBriefPayload;
      try {
        brief = JSON.parse(row.approved_brief_json) as ApprovedBriefPayload;
      } catch {
        continue;
      }
      results.push({
        probe_id: row.probe_id,
        topic: brief.topic,
        workplace_delegated: Number(row.workplace_delegated) === 1,
        approved_at: row.approved_at,
        brief,
      });
    }

    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow
        ? Buffer.from(
            JSON.stringify({ approved_at: lastRow.approved_at, session_id: lastRow.session_id }),
            'utf8',
          ).toString('base64url')
        : null;

    return {
      results,
      limit,
      has_more: hasMore,
      next_cursor: nextCursor,
    };
  }
}

// ============================================================================
// Main Server Database Facade
// ============================================================================

export interface AuthSuccess {
  ok: true;
  initiator_id: string;
  credential_id: string;
  role_context: InitiatorRoleContext;
}

export interface AuthFailure {
  ok: false;
  reason: 'missing_header' | 'invalid_format' | 'invalid_key' | 'revoked' | 'expired' | 'initiator_disabled';
  initiator_id?: string;
}

export interface CreateSoloSessionInput {
  topic: string;
  opening_prompt?: string;
  max_turns?: number;
}

export interface CreateSoloSessionResult {
  probe_id: string;
  initiator_id: string;
  short_link_id: string;
  response: RedeemShortLinkResponse;
}

export type RedeemShortLinkResult =
  | {
      ok: true;
      probe_id: string;
      initiator_id: string;
      short_link_id: string;
      response: RedeemShortLinkResponse;
    }
  | {
      ok: false;
      reason: 'invalid_token' | 'already_redeemed' | 'revoked' | 'expired' | 'probe_not_active';
      probe_id?: string;
      initiator_id?: string;
      short_link_id?: string;
    };

export type RespondentSessionLookupResult =
  | {
      ok: true;
      probe_id: string;
      initiator_id: string;
      response: RespondentSessionResponse;
    }
  | {
      ok: false;
      reason:
        | 'missing_token'
        | 'session_not_found'
        | 'token_mismatch'
        | 'session_expired'
        | 'probe_not_active'
        | 'crisis_halted';
      probe_id?: string;
      initiator_id?: string;
    };

export interface StoredIcebergNodeRow {
  node_key: string;
  node_type: 'surface_A' | 'defense_shell' | 'assumption' | 'tension' | 'core_B';
  label: string;
  confidence: number;
  status: 'draft' | 'confirmed' | 'edited' | 'rejected';
  source: 'auto_inferred' | 'history_judgment' | 'user_edit';
  version: number;
  share_approved: boolean;
  created_at: string;
  updated_at: string;
}

export interface LoadedSessionContext {
  session_id: string;
  probe_id: string;
  initiator_id: string;
  topic: string;
  opening_prompt: string;
  flow_mode: FlowMode;
  workplace_delegated: boolean;
  probe_status: string;
  probe_expires_at: string;
  probe_created_at: string;
  probe_purge_after: string;
  max_turns: number;
  max_tokens: number;
  phase: 'exploring' | 'converging' | 'completed' | 'crisis_halted';
  crisis_halted: boolean;
  turn_count: number;
  tokens_used: number;
  approval_status: 'unapproved' | 'pending_pii_review' | 'approved' | 'withheld_crisis';
  approved_brief_json: string | null;
  convergence_status: 'converged' | 'escape_requested' | 'unconverged_budget_exhausted' | null;
  session_expires_at: string;
  runtime: {
    reflection_count: number;
    question_count: number;
    consecutive_questions: number;
    consecutive_de_armor: number;
    de_armor_latched: boolean;
    rolling_window_json: string;
    escape_requested: boolean;
    derived_depth: number;
    core_b_stable_turns: number;
    graph_version: number;
    last_diagnosis_json: string | null;
    encrypted_history_ciphertext: string | null;
    respondent_deliverables_json: string | null;
    state_version: number;
    last_active_at: string;
  };
  nodes: StoredIcebergNodeRow[];
}

export type LoadSessionContextResult =
  | { ok: true; context: LoadedSessionContext }
  | {
      ok: false;
      reason: 'missing_token' | 'session_not_found' | 'token_mismatch';
      probe_id?: string;
      initiator_id?: string;
    };

export interface UsagePayload {
  model_fast?: string;
  model_deep?: string;
  llm_call_count: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  latency_ms: number;
  estimated_cost_usd: number;
  degraded_to_template: boolean;
}

export interface RecordLlmUsageInput {
  session_id: string;
  probe_id: string;
  initiator_id: string;
  turn_number: number;
  usage: UsagePayload;
  is_crisis_session?: boolean;
  reservation_id?: string;
}

export interface CrisisScrubInput {
  session_id: string;
  probe_id: string;
  initiator_id: string;
  turn_count: number;
  history_retention_hours?: number;
}

export interface ReserveGlobalBudgetInput {
  session_id: string;
  probe_id: string;
  initiator_id: string;
  cost_cap_usd: number;
  token_cap: number;
  max_turn_cost_usd: number;
  max_turn_tokens: number;
  ttl_seconds?: number;
}

export type ReserveGlobalBudgetResult =
  | {
      reserved: true;
      reservation_id: string;
      reserved_cost_usd: number;
      reserved_tokens: number;
    }
  | {
      reserved: false;
      reason: 'global_daily_cost_cap' | 'global_daily_token_cap';
    };

export type CommitSessionTurnResult =
  | { committed: true; new_tokens_used: number }
  | {
      committed: false;
      reason: 'version_conflict' | 'probe_not_active' | 'probe_expired' | 'crisis_halted';
    };

export interface CommitTurnStateInput {
  session_id: string;
  probe_id: string;
  initiator_id: string;
  expected_state_version: number;
  phase: 'exploring' | 'converging' | 'completed' | 'crisis_halted';
  crisis_halted: boolean;
  turn_count: number;
  tokens_added: number;
  approval_status: 'unapproved' | 'pending_pii_review' | 'approved' | 'withheld_crisis';
  convergence_status: 'converged' | 'escape_requested' | 'unconverged_budget_exhausted' | null;
  reflection_count: number;
  question_count: number;
  consecutive_questions: number;
  consecutive_de_armor: number;
  de_armor_latched: boolean;
  rolling_window_json: string;
  escape_requested: boolean;
  derived_depth: number;
  core_b_stable_turns: number;
  graph_version: number;
  last_diagnosis_json: string | null;
  encrypted_history_ciphertext: string | null;
  history_retention_hours: number;
  respondent_deliverables_json: string | null;
  nodes: StoredIcebergNodeRow[];
  /** Set true ONLY for graceful expired-session compilation (probe_status must still be active). */
  allow_expired_closure?: boolean;
  /** Optional usage payload for direct callers; booked independently BEFORE guarded state commit. */
  usage?: UsagePayload;
  reservation_id?: string;
}

export class ServerDatabase {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly nowIso: () => string;

  constructor(dbPath: string = ':memory:', options: { nowIso?: () => string; autoMigrate?: boolean } = {}) {
    assertSupportedNodeVersion();
    this.dbPath = dbPath;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.db = openSqliteDatabase(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA secure_delete = ON;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (options.autoMigrate !== false) {
      runMigrations(this.db, MIGRATIONS, this.nowIso);
    }
  }

  /**
   * @internal 仅供测试验证数据库层约束（外键、CHECK、触发器）使用，业务代码禁止调用。
   */
  getTestOnlyRawHandle(): DatabaseSync {
    return this.db;
  }

  close(): void {
    this.db.close();
  }

  schemaVersion(): number {
    return getSchemaVersion(this.db);
  }

  /**
   * Construct a tenant-scoped repository bound to an authenticated initiator.
   * Every query on the returned repository hard-enforces `WHERE initiator_id = ?`.
   */
  forInitiator(initiatorId: string): ScopedInitiatorRepo {
    return new ScopedInitiatorRepo(this.db, initiatorId, this.nowIso);
  }

  /**
   * Provision an initiator account with an initial Bearer API key (CLI / admin bootstrap / tests).
   * Plaintext key is returned once and NEVER persisted.
   */
  createInitiatorWithKey(params: {
    display_name: string;
    role_context?: InitiatorRoleContext;
    credential_label?: string;
    expires_in_days?: number;
  }): {
    initiator: InitiatorRecord;
    credential_id: string;
    key_prefix: string;
    api_key: string;
  } {
    const now = this.nowIso();
    const initiatorId = generateResourceId('init');
    const credId = generateResourceId('cred');
    const roleContext: InitiatorRoleContext = params.role_context ?? 'general';
    const generated = generateInitiatorApiKey();
    const expiresAt =
      params.expires_in_days !== undefined ? addDaysIso(now, params.expires_in_days) : null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO initiators (id, display_name, role_context, status, created_at, updated_at)
           VALUES (?, ?, ?, 'active', ?, ?)`,
        )
        .run(initiatorId, params.display_name.trim(), roleContext, now, now);

      this.db
        .prepare(
          `INSERT INTO initiator_credentials (
            id, initiator_id, key_prefix, key_hash, label, status, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          credId,
          initiatorId,
          generated.prefix,
          generated.hash,
          (params.credential_label ?? 'initial').trim() || 'initial',
          expiresAt,
          now,
        );

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    return {
      initiator: {
        id: initiatorId,
        display_name: params.display_name.trim(),
        role_context: roleContext,
        status: 'active',
        created_at: now,
        updated_at: now,
      },
      credential_id: credId,
      key_prefix: generated.prefix,
      api_key: generated.plaintext,
    };
  }

  /**
   * Verify an initiator Bearer API key using SHA-256 hash lookup + timingSafeEqual.
   */
  authenticateInitiatorBearer(authHeader: string | undefined): AuthSuccess | AuthFailure {
    if (!authHeader) return { ok: false, reason: 'missing_header' };
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (!match || !match[1]) return { ok: false, reason: 'invalid_format' };

    const token = match[1].trim();
    if (!token.startsWith('icb_') || token.length < 24) {
      return { ok: false, reason: 'invalid_key' };
    }

    const digest = sha256Hex(token);
    const row = this.db
      .prepare(
        `SELECT c.id AS cred_id, c.initiator_id, c.key_hash, c.status AS cred_status, c.expires_at,
                i.status AS init_status, i.role_context
           FROM initiator_credentials c
           JOIN initiators i ON i.id = c.initiator_id
          WHERE c.key_hash = ?`,
      )
      .get(digest) as
      | {
          cred_id: string;
          initiator_id: string;
          key_hash: string;
          cred_status: string;
          expires_at: string | null;
          init_status: string;
          role_context: InitiatorRoleContext;
        }
      | undefined;

    if (!row || !safeEqualHex(digest, row.key_hash)) {
      return { ok: false, reason: 'invalid_key' };
    }
    if (row.cred_status !== 'active') {
      return { ok: false, reason: 'revoked', initiator_id: row.initiator_id };
    }
    if (row.init_status !== 'active') {
      return { ok: false, reason: 'initiator_disabled', initiator_id: row.initiator_id };
    }
    const now = this.nowIso();
    if (row.expires_at !== null && row.expires_at <= now) {
      return { ok: false, reason: 'expired', initiator_id: row.initiator_id };
    }

    this.db
      .prepare('UPDATE initiator_credentials SET last_used_at = ? WHERE id = ?')
      .run(now, row.cred_id);

    return {
      ok: true,
      initiator_id: row.initiator_id,
      credential_id: row.cred_id,
      role_context: row.role_context,
    };
  }

  /**
   * Internal-only helper used SOLELY for audit classification (detecting cross-tenant intrusion
   * attempts). Results MUST NEVER change the HTTP status or body returned to the caller!
   */
  probeExistsUnderAnotherInitiator(probeId: string, callerInitiatorId: string): boolean {
    const row = this.db
      .prepare('SELECT initiator_id FROM probes WHERE id = ?')
      .get(probeId) as { initiator_id: string } | undefined;
    return row !== undefined && row.initiator_id !== callerInitiatorId;
  }

  shortLinkExistsUnderAnotherInitiator(linkId: string, callerInitiatorId: string): boolean {
    const row = this.db
      .prepare('SELECT initiator_id FROM short_links WHERE id = ?')
      .get(linkId) as { initiator_id: string } | undefined;
    return row !== undefined && row.initiator_id !== callerInitiatorId;
  }

  /**
   * Create a direct self-exploration (`flow_mode = 'solo'`) session without requiring an
   * initiator API key or one-time short link.
   *
   * Security invariants:
   *  - Owned by `SOLO_SYSTEM_INITIATOR_ID` (which has zero rows in `initiator_credentials`),
   *    so no initiator account can ever read or enumerate solo probes/sessions.
   *  - Short link is persisted immediately as `redeemed` with a discarded CSPRNG token hash
   *    and is never redeemable externally.
   *  - Bound session is anonymous (`subject_id = NULL`, `is_anonymous = 1`, R12) and inherits
   *    standard `expires_at` / `purge_after` retention sweep guarantees.
   */
  createSoloSession(input: CreateSoloSessionInput): CreateSoloSessionResult {
    const now = this.nowIso();
    const probeId = generateResourceId('prb');
    const linkId = generateResourceId('lnk');
    const sessionId = generateResourceId('ses');
    const discardedLinkTokenHash = sha256Hex(generateShortLinkToken());
    const sessionTok = generateSessionToken();

    const topic = input.topic.trim();
    const openingPrompt = (input.opening_prompt ?? '').trim();
    const maxTurns = input.max_turns ?? DEFAULT_MAX_TURNS;
    const probeExpiresAt = addHoursIso(now, DEFAULT_PROBE_TTL_HOURS);
    const purgeAfter = addDaysIso(now, DEFAULT_RETENTION_DAYS);
    const rawSessionExpiresAt = addHoursIso(now, DEFAULT_SESSION_TTL_HOURS);
    const sessionExpiresAt =
      rawSessionExpiresAt < purgeAfter ? rawSessionExpiresAt : probeExpiresAt;
    const historyExpiresAt = addHoursIso(now, DEFAULT_SESSION_TTL_HOURS);
    const historyPurgeAfter = addHoursIso(now, DEFAULT_SESSION_TTL_HOURS + 1);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO initiators (id, display_name, role_context, status, created_at, updated_at)
           VALUES (?, 'Solo Self-Exploration (System)', 'general', 'active', ?, ?)`,
        )
        .run(SOLO_SYSTEM_INITIATOR_ID, now, now);

      this.db
        .prepare(
          `INSERT INTO probes (
            id, initiator_id, topic, opening_prompt, flow_mode, workplace_delegated,
            status, max_turns, max_tokens, expires_at, purge_after, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'solo', 0, 'active', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          probeId,
          SOLO_SYSTEM_INITIATOR_ID,
          topic,
          openingPrompt,
          maxTurns,
          DEFAULT_MAX_TOKENS,
          probeExpiresAt,
          purgeAfter,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO short_links (
            id, probe_id, initiator_id, token_hash, status, expires_at,
            redeemed_at, redeemed_session_id, created_at
          ) VALUES (?, ?, ?, ?, 'redeemed', ?, ?, ?, ?)`,
        )
        .run(
          linkId,
          probeId,
          SOLO_SYSTEM_INITIATOR_ID,
          discardedLinkTokenHash,
          probeExpiresAt,
          now,
          sessionId,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO sessions (
            id, probe_id, initiator_id, short_link_id, session_token_hash,
            subject_id, is_anonymous, phase, crisis_halted, turn_count, tokens_used,
            approval_status, expires_at, purge_after, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 1, 'exploring', 0, 0, 0, 'unapproved', ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          probeId,
          SOLO_SYSTEM_INITIATOR_ID,
          linkId,
          sessionTok.hash,
          sessionExpiresAt,
          purgeAfter,
          now,
          now,
        );

      if (getSchemaVersion(this.db) >= 3) {
        this.db
          .prepare(
            `INSERT INTO session_runtime_states (
              session_id, probe_id, initiator_id, history_expires_at, history_purge_after,
              last_active_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            sessionId,
            probeId,
            SOLO_SYSTEM_INITIATOR_ID,
            historyExpiresAt,
            historyPurgeAfter,
            now,
            now,
          );
      }

      this.db.exec('COMMIT');

      return {
        probe_id: probeId,
        initiator_id: SOLO_SYSTEM_INITIATOR_ID,
        short_link_id: linkId,
        response: {
          session_id: sessionId,
          session_token: sessionTok.plaintext,
          phase: 'exploring',
          approval_status: 'unapproved',
          session_expires_at: sessionExpiresAt,
          probe: buildRespondentProbeView({
            topic,
            opening_prompt: openingPrompt,
            flow_mode: 'solo',
            workplace_delegated: false,
            max_turns: maxTurns,
            expires_at: probeExpiresAt,
          }),
        },
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Atomically redeem a one-time short link on first access (R8 — First-Access Binding).
   *
   * Concurrency safety: executes inside `BEGIN IMMEDIATE` with a conditional
   * `UPDATE short_links ... WHERE status = 'active' AND expires_at > ?`.
   * Under concurrent first-access requests, at most ONE succeeds and receives the bound session token.
   */
  redeemShortLink(plaintextToken: string): RedeemShortLinkResult {
    const trimmed = plaintextToken.trim();
    if (!trimmed || trimmed.length < 16) {
      return { ok: false, reason: 'invalid_token' };
    }

    const tokenHash = sha256Hex(trimmed);
    const now = this.nowIso();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          `SELECT l.id AS link_id, l.probe_id, l.initiator_id, l.token_hash,
                  l.status AS link_status, l.expires_at AS link_expires_at,
                  p.topic, p.opening_prompt, p.flow_mode, p.workplace_delegated,
                  p.status AS probe_status, p.max_turns, p.expires_at AS probe_expires_at,
                  p.purge_after AS probe_purge_after
             FROM short_links l
             JOIN probes p ON p.id = l.probe_id AND p.initiator_id = l.initiator_id
            WHERE l.token_hash = ?`,
        )
        .get(tokenHash) as
        | {
            link_id: string;
            probe_id: string;
            initiator_id: string;
            token_hash: string;
            link_status: string;
            link_expires_at: string;
            topic: string;
            opening_prompt: string;
            flow_mode: FlowMode;
            workplace_delegated: number;
            probe_status: string;
            max_turns: number;
            probe_expires_at: string;
            probe_purge_after: string;
          }
        | undefined;

      if (!row || !safeEqualHex(tokenHash, row.token_hash)) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'invalid_token' };
      }

      if (row.link_status === 'revoked') {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          reason: 'revoked',
          probe_id: row.probe_id,
          initiator_id: row.initiator_id,
          short_link_id: row.link_id,
        };
      }
      if (row.link_status === 'redeemed') {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          reason: 'already_redeemed',
          probe_id: row.probe_id,
          initiator_id: row.initiator_id,
          short_link_id: row.link_id,
        };
      }
      if (row.link_status !== 'active' || row.link_expires_at <= now) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          reason: 'expired',
          probe_id: row.probe_id,
          initiator_id: row.initiator_id,
          short_link_id: row.link_id,
        };
      }
      if (row.probe_status !== 'active' || row.probe_expires_at <= now) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          reason: 'probe_not_active',
          probe_id: row.probe_id,
          initiator_id: row.initiator_id,
          short_link_id: row.link_id,
        };
      }

      const sessionId = generateResourceId('ses');
      const sessionTok = generateSessionToken();
      const rawSessionExpiresAt = addHoursIso(now, DEFAULT_SESSION_TTL_HOURS);
      // Guarantee session.expires_at < session.purge_after (B-1 invariant)
      const sessionExpiresAt =
        rawSessionExpiresAt < row.probe_purge_after ? rawSessionExpiresAt : row.probe_expires_at;

      const upd = this.db
        .prepare(
          `UPDATE short_links
              SET status = 'redeemed', redeemed_at = ?, redeemed_session_id = ?
            WHERE id = ? AND status = 'active' AND expires_at > ?`,
        )
        .run(now, sessionId, row.link_id, now);

      if (upd.changes !== 1) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          reason: 'already_redeemed',
          probe_id: row.probe_id,
          initiator_id: row.initiator_id,
          short_link_id: row.link_id,
        };
      }

      // Create bound anonymous session (subject_id = NULL, is_anonymous = 1 -> cross-session memory disabled per R12)
      this.db
        .prepare(
          `INSERT INTO sessions (
            id, probe_id, initiator_id, short_link_id, session_token_hash,
            subject_id, is_anonymous, phase, crisis_halted, turn_count, tokens_used,
            approval_status, expires_at, purge_after, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 1, 'exploring', 0, 0, 0, 'unapproved', ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          row.probe_id,
          row.initiator_id,
          row.link_id,
          sessionTok.hash,
          sessionExpiresAt,
          row.probe_purge_after,
          now,
          now,
        );

      // Initialize Step 3b runtime state snapshot row (if v3 schema is applied)
      const historyExpiresAt = addHoursIso(now, DEFAULT_SESSION_TTL_HOURS);
      const historyPurgeAfter = addHoursIso(now, DEFAULT_SESSION_TTL_HOURS + 1);
      if (getSchemaVersion(this.db) >= 3) {
        this.db
          .prepare(
            `INSERT INTO session_runtime_states (
              session_id, probe_id, initiator_id, history_expires_at, history_purge_after,
              last_active_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            sessionId,
            row.probe_id,
            row.initiator_id,
            historyExpiresAt,
            historyPurgeAfter,
            now,
            now,
          );
      }

      this.db.exec('COMMIT');

      return {
        ok: true,
        probe_id: row.probe_id,
        initiator_id: row.initiator_id,
        short_link_id: row.link_id,
        response: {
          session_id: sessionId,
          session_token: sessionTok.plaintext,
          phase: 'exploring',
          approval_status: 'unapproved',
          session_expires_at: sessionExpiresAt,
          probe: buildRespondentProbeView({
            topic: row.topic,
            opening_prompt: row.opening_prompt,
            flow_mode: row.flow_mode,
            workplace_delegated: row.workplace_delegated === 1,
            max_turns: row.max_turns,
            expires_at: row.probe_expires_at,
          }),
        },
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Verify a bound respondent session using Bearer session token.
   * Rejects cross-session tokens, revoked parent probes, expired sessions, or crisis-halted sessions.
   */
  getRespondentSession(
    sessionId: string,
    authHeader: string | undefined,
  ): RespondentSessionLookupResult {
    if (!authHeader) return { ok: false, reason: 'missing_token' };
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (!match || !match[1]) return { ok: false, reason: 'missing_token' };
    const token = match[1].trim();
    if (!token.startsWith('ics_') || token.length < 24) {
      return { ok: false, reason: 'token_mismatch' };
    }

    const digest = sha256Hex(token);
    const now = this.nowIso();

    const row = this.db
      .prepare(
        `SELECT s.id AS session_id, s.probe_id, s.initiator_id, s.session_token_hash,
                s.phase, s.crisis_halted, s.turn_count, s.approval_status, s.convergence_status,
                s.expires_at AS session_expires_at,
                p.topic, p.opening_prompt, p.flow_mode, p.workplace_delegated,
                p.status AS probe_status, p.max_turns, p.expires_at AS probe_expires_at
           FROM sessions s
           JOIN probes p ON p.id = s.probe_id AND p.initiator_id = s.initiator_id
          WHERE s.id = ?`,
      )
      .get(sessionId) as
      | {
          session_id: string;
          probe_id: string;
          initiator_id: string;
          session_token_hash: string;
          phase: RespondentSessionResponse['phase'];
          crisis_halted: number;
          turn_count: number;
          approval_status: RespondentSessionResponse['approval_status'];
          convergence_status: RespondentSessionResponse['convergence_status'];
          session_expires_at: string;
          topic: string;
          opening_prompt: string;
          flow_mode: FlowMode;
          workplace_delegated: number;
          probe_status: string;
          max_turns: number;
          probe_expires_at: string;
        }
      | undefined;

    if (!row) {
      return { ok: false, reason: 'session_not_found' };
    }
    if (!safeEqualHex(digest, row.session_token_hash)) {
      return {
        ok: false,
        reason: 'token_mismatch',
        probe_id: row.probe_id,
        initiator_id: row.initiator_id,
      };
    }
    if (row.probe_status !== 'active' || row.probe_expires_at <= now) {
      return {
        ok: false,
        reason: 'probe_not_active',
        probe_id: row.probe_id,
        initiator_id: row.initiator_id,
      };
    }
    if (row.session_expires_at <= now) {
      return {
        ok: false,
        reason: 'session_expired',
        probe_id: row.probe_id,
        initiator_id: row.initiator_id,
      };
    }
    if (row.crisis_halted === 1) {
      return {
        ok: false,
        reason: 'crisis_halted',
        probe_id: row.probe_id,
        initiator_id: row.initiator_id,
      };
    }

    return {
      ok: true,
      probe_id: row.probe_id,
      initiator_id: row.initiator_id,
      response: {
        session_id: row.session_id,
        phase: row.phase,
        approval_status: row.approval_status,
        turn_count: row.turn_count,
        max_turns: row.max_turns,
        convergence_status: row.convergence_status,
        session_expires_at: row.session_expires_at,
        probe: buildRespondentProbeView({
          topic: row.topic,
          opening_prompt: row.opening_prompt,
          flow_mode: row.flow_mode,
          workplace_delegated: row.workplace_delegated === 1,
          max_turns: row.max_turns,
          expires_at: row.probe_expires_at,
        }),
      },
    };
  }

  /**
   * Append an immutable audit log entry (NEVER records plaintext tokens or dialogue text).
   */
  appendAuditLog(input: AuditLogInput): number {
    const now = this.nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO audit_logs (
          occurred_at, event_type, outcome, initiator_id, probe_id,
          short_link_id, session_id, source_ip, user_agent, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        now,
        input.event_type,
        input.outcome,
        input.initiator_id ?? null,
        input.probe_id ?? null,
        input.short_link_id ?? null,
        input.session_id ?? null,
        (input.source_ip ?? 'unknown').slice(0, 64),
        (input.user_agent ?? '').slice(0, 128),
        (input.reason ?? '').slice(0, 64),
      );
    return Number(res.lastInsertRowid);
  }

  /** Read audit log entries (primarily for tests / admin inspection). */
  listAuditLogs(limit = 200): AuditLogRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_logs ORDER BY id ASC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      occurred_at: String(r.occurred_at),
      event_type: r.event_type as AuditLogRecord['event_type'],
      outcome: r.outcome as AuditLogRecord['outcome'],
      initiator_id: r.initiator_id === null ? null : String(r.initiator_id),
      probe_id: r.probe_id === null ? null : String(r.probe_id),
      short_link_id: r.short_link_id === null ? null : String(r.short_link_id),
      session_id: r.session_id === null ? null : String(r.session_id),
      source_ip: String(r.source_ip),
      user_agent: String(r.user_agent),
      reason: String(r.reason),
    }));
  }

  // ==========================================================================
  // Step 3b: Session Dialogue Persistence, Cost Accounting & Retention Cleanup
  // ==========================================================================

  /**
   * Authenticate respondent Bearer session token (`ics_...`) and load full reconstructable
   * session state (including expired/completed/crisis_halted sessions so quota/closure handlers
   * can return respectful graceful responses rather than opaque errors).
   */
  loadAuthenticatedSessionContext(
    sessionId: string,
    authHeader: string | undefined,
  ): LoadSessionContextResult {
    if (!authHeader) return { ok: false, reason: 'missing_token' };
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (!match || !match[1]) return { ok: false, reason: 'missing_token' };
    const token = match[1].trim();
    if (!token.startsWith('ics_') || token.length < 24) {
      return { ok: false, reason: 'token_mismatch' };
    }

    const digest = sha256Hex(token);
    const row = this.db
      .prepare(
        `SELECT s.id AS session_id, s.probe_id, s.initiator_id, s.session_token_hash,
                s.phase, s.crisis_halted, s.turn_count, s.tokens_used,
                s.approval_status, s.approved_brief_json, s.convergence_status, s.expires_at AS session_expires_at,
                s.updated_at AS session_updated_at,
                p.topic, p.opening_prompt, p.flow_mode, p.workplace_delegated,
                p.status AS probe_status, p.max_turns, p.max_tokens, p.expires_at AS probe_expires_at,
                p.created_at AS probe_created_at, p.purge_after AS probe_purge_after,
                r.reflection_count, r.question_count, r.consecutive_questions, r.consecutive_de_armor,
                r.de_armor_latched, r.rolling_window_json, r.escape_requested, r.derived_depth,
                r.core_b_stable_turns, r.graph_version, r.last_diagnosis_json,
                r.encrypted_history_ciphertext, r.respondent_deliverables_json,
                r.state_version, r.last_active_at
           FROM sessions s
           JOIN probes p ON p.id = s.probe_id AND p.initiator_id = s.initiator_id
           LEFT JOIN session_runtime_states r
                  ON r.session_id = s.id AND r.probe_id = s.probe_id AND r.initiator_id = s.initiator_id
          WHERE s.id = ?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;

    if (!row) {
      return { ok: false, reason: 'session_not_found' };
    }
    if (!safeEqualHex(digest, String(row.session_token_hash))) {
      return {
        ok: false,
        reason: 'token_mismatch',
        probe_id: String(row.probe_id),
        initiator_id: String(row.initiator_id),
      };
    }

    const nodeRows = this.db
      .prepare(
        `SELECT node_key, node_type, label, confidence, status, source, version,
                share_approved, created_at, updated_at
           FROM iceberg_nodes
          WHERE session_id = ? AND probe_id = ? AND initiator_id = ?
          ORDER BY created_at ASC, node_key ASC`,
      )
      .all(
        String(row.session_id),
        String(row.probe_id),
        String(row.initiator_id),
      ) as Array<Record<string, unknown>>;

    return {
      ok: true,
      context: {
        session_id: String(row.session_id),
        probe_id: String(row.probe_id),
        initiator_id: String(row.initiator_id),
        topic: String(row.topic),
        opening_prompt: String(row.opening_prompt ?? ''),
        flow_mode: row.flow_mode as FlowMode,
        workplace_delegated: Number(row.workplace_delegated) === 1,
        probe_status: String(row.probe_status),
        probe_expires_at: String(row.probe_expires_at),
        probe_created_at: String(row.probe_created_at),
        probe_purge_after: String(row.probe_purge_after),
        max_turns: Number(row.max_turns),
        max_tokens: Number(row.max_tokens),
        phase: row.phase as LoadedSessionContext['phase'],
        crisis_halted: Number(row.crisis_halted) === 1,
        turn_count: Number(row.turn_count),
        tokens_used: Number(row.tokens_used),
        approval_status: row.approval_status as LoadedSessionContext['approval_status'],
        approved_brief_json:
          row.approved_brief_json === null || row.approved_brief_json === undefined
            ? null
            : String(row.approved_brief_json),
        convergence_status:
          row.convergence_status === null
            ? null
            : (row.convergence_status as LoadedSessionContext['convergence_status']),
        session_expires_at: String(row.session_expires_at),
        runtime: {
          reflection_count: Number(row.reflection_count ?? 0),
          question_count: Number(row.question_count ?? 0),
          consecutive_questions: Number(row.consecutive_questions ?? 0),
          consecutive_de_armor: Number(row.consecutive_de_armor ?? 0),
          de_armor_latched: Number(row.de_armor_latched ?? 0) === 1,
          rolling_window_json: String(row.rolling_window_json ?? '[]'),
          escape_requested: Number(row.escape_requested ?? 0) === 1,
          derived_depth: Number(row.derived_depth ?? 1),
          core_b_stable_turns: Number(row.core_b_stable_turns ?? 0),
          graph_version: Number(row.graph_version ?? 0),
          last_diagnosis_json:
            row.last_diagnosis_json === null || row.last_diagnosis_json === undefined
              ? null
              : String(row.last_diagnosis_json),
          encrypted_history_ciphertext:
            row.encrypted_history_ciphertext === null ||
            row.encrypted_history_ciphertext === undefined
              ? null
              : String(row.encrypted_history_ciphertext),
          respondent_deliverables_json:
            row.respondent_deliverables_json === null ||
            row.respondent_deliverables_json === undefined
              ? null
              : String(row.respondent_deliverables_json),
          state_version: Number(row.state_version ?? 1),
          last_active_at: String(row.last_active_at ?? row.session_updated_at),
        },
        nodes: nodeRows.map((n) => ({
          node_key: String(n.node_key),
          node_type: n.node_type as StoredIcebergNodeRow['node_type'],
          label: String(n.label),
          confidence: Number(n.confidence),
          status: n.status as StoredIcebergNodeRow['status'],
          source: n.source as StoredIcebergNodeRow['source'],
          version: Number(n.version),
          share_approved: Number(n.share_approved) === 1,
          created_at: String(n.created_at),
          updated_at: String(n.updated_at),
        })),
      },
    };
  }

  /**
   * Acquire a shared multi-instance DB lease for a single session turn (#4).
   * Evicts any expired lease atomically inside BEGIN IMMEDIATE before inserting.
   */
  acquireSessionLease(input: {
    session_id: string;
    probe_id: string;
    initiator_id: string;
    lease_owner: string;
    ttl_seconds: number;
  }): boolean {
    const now = this.nowIso();
    const expiresAt = addSecondsIso(now, Math.max(5, input.ttl_seconds));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('DELETE FROM session_turn_leases WHERE session_id = ? AND expires_at <= ?')
        .run(input.session_id, now);

      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO session_turn_leases (
            session_id, probe_id, initiator_id, lease_owner, acquired_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.session_id,
          input.probe_id,
          input.initiator_id,
          input.lease_owner,
          now,
          expiresAt,
        );

      this.db.exec('COMMIT');
      return Number(res.changes) === 1;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /** Release a previously acquired multi-instance session turn lease. */
  releaseSessionLease(sessionId: string, leaseOwner: string): void {
    this.db
      .prepare('DELETE FROM session_turn_leases WHERE session_id = ? AND lease_owner = ?')
      .run(sessionId, leaseOwner);
  }

  /**
   * Heartbeat-renew an active multi-instance session turn lease (PR-D #10).
   * Returns true if the lease is still owned by `leaseOwner` and was extended.
   */
  renewSessionLease(sessionId: string, leaseOwner: string, ttlSeconds: number): boolean {
    const now = this.nowIso();
    const nextExpiresAt = addSecondsIso(now, Math.max(5, ttlSeconds));
    const res = this.db
      .prepare(
        `UPDATE session_turn_leases
            SET expires_at = ?
          WHERE session_id = ? AND lease_owner = ?`,
      )
      .run(nextExpiresAt, sessionId, leaseOwner);
    return Number(res.changes) === 1;
  }

  /**
   * Atomically reserve global daily cost & token budget BEFORE calling the LLM provider (#3).
   * Prevents cross-session & cross-instance concurrent bursts from exceeding the daily cap.
   */
  reserveGlobalBudget(input: ReserveGlobalBudgetInput): ReserveGlobalBudgetResult {
    // §2.4 #1: Fail-closed validation BEFORE starting BEGIN IMMEDIATE transaction.
    assertValidReservationBounds(
      input.cost_cap_usd,
      input.token_cap,
      input.max_turn_cost_usd,
      input.max_turn_tokens,
    );

    const now = this.nowIso();
    const usageDay = now.slice(0, 10);
    const expiresAt = addSecondsIso(now, Math.max(5, input.ttl_seconds ?? 120));
    const reservationId = generateResourceId('res');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Release stale expired reservations first so crashed turns never starve budget.
      this.db
        .prepare(
          `UPDATE global_budget_reservations
              SET status = 'released', updated_at = ?
            WHERE status = 'active' AND expires_at <= ?`,
        )
        .run(now, now);

      const actualRow = this.db
        .prepare(
          `SELECT COALESCE(SUM(total_tokens), 0) AS total_tokens,
                  COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
             FROM llm_usage_logs
            WHERE usage_day = ?`,
        )
        .get(usageDay) as {
        total_tokens: number;
        estimated_cost_usd: number;
      };

      // Include ALL unexpired active reservations (no `usage_day = ?` filter) so a turn
      // admitted at 23:59 UTC on day D that settles at 00:01 UTC onto day D+1's ledger
      // cannot be missed by D+1's admission check and breach D+1's cap.
      const reservedRow = this.db
        .prepare(
          `SELECT COALESCE(SUM(reserved_tokens), 0) AS reserved_tokens,
                  COALESCE(SUM(reserved_cost_usd), 0) AS reserved_cost_usd
             FROM global_budget_reservations
            WHERE status = 'active' AND expires_at > ?`,
        )
        .get(now) as {
        reserved_tokens: number;
        reserved_cost_usd: number;
      };

      const actualCost = Number(actualRow.estimated_cost_usd);
      const actualTokens = Number(actualRow.total_tokens);
      const activeReservedCost = Number(reservedRow.reserved_cost_usd);
      const activeReservedTokens = Number(reservedRow.reserved_tokens);

      // §2.4 #2: Strictly reserve the explicit per-turn worst-case upper bound (never MAX(observed)).
      const reserveCost = input.max_turn_cost_usd;
      const reserveTokens = input.max_turn_tokens;

      const EPS = 1e-12;
      if (
        actualCost >= input.cost_cap_usd - EPS ||
        actualCost + activeReservedCost + reserveCost > input.cost_cap_usd + EPS
      ) {
        this.db.exec('ROLLBACK');
        return { reserved: false, reason: 'global_daily_cost_cap' };
      }

      if (
        actualTokens >= input.token_cap ||
        actualTokens + activeReservedTokens + reserveTokens > input.token_cap
      ) {
        this.db.exec('ROLLBACK');
        return { reserved: false, reason: 'global_daily_token_cap' };
      }

      this.db
        .prepare(
          `INSERT INTO global_budget_reservations (
            id, usage_day, session_id, probe_id, initiator_id,
            reserved_tokens, reserved_cost_usd, status, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          reservationId,
          usageDay,
          input.session_id,
          input.probe_id,
          input.initiator_id,
          reserveTokens,
          reserveCost,
          expiresAt,
          now,
          now,
        );

      this.db.exec('COMMIT');
      return {
        reserved: true,
        reservation_id: reservationId,
        reserved_cost_usd: reserveCost,
        reserved_tokens: reserveTokens,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /** Release an active global budget reservation if an LLM call fails before usage recording. */
  releaseGlobalBudgetReservation(reservationId: string): void {
    const now = this.nowIso();
    this.db
      .prepare(
        `UPDATE global_budget_reservations
            SET status = 'released', updated_at = ?
          WHERE id = ? AND status = 'active'`,
      )
      .run(now, reservationId);
  }

  /**
   * Heartbeat-extend an active in-flight global budget reservation alongside lease renewal (PR-D #10).
   */
  renewGlobalBudgetReservation(reservationId: string, ttlSeconds: number): boolean {
    const now = this.nowIso();
    const nextExpiresAt = addSecondsIso(now, Math.max(5, ttlSeconds));
    const res = this.db
      .prepare(
        `UPDATE global_budget_reservations
            SET expires_at = ?, updated_at = ?
          WHERE id = ? AND status = 'active'`,
      )
      .run(nextExpiresAt, now, reservationId);
    return Number(res.changes) === 1;
  }

  /**
   * Unconditionally persist real LLM usage in its OWN independent transaction (#4).
   *
   * NEVER gated by `state_version` or `probe.status`: once tokens have been spent at the LLM
   * provider, they MUST be recorded in `llm_usage_logs` and settled against any active global
   * reservation even if the subsequent state commit hits a version conflict or concurrent revocation.
   */
  recordLlmUsage(input: RecordLlmUsageInput): { usage_log_id: number; new_tokens_used: number } {
    const now = this.nowIso();
    const usageDay = now.slice(0, 10);
    const actualTokens = Math.max(0, input.usage.total_tokens);
    const actualCostUsd = Math.max(0, input.usage.estimated_cost_usd);

    let reservationSnapshot:
      | { usage_day: string; reserved_tokens: number; reserved_cost_usd: number }
      | undefined;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ins = this.db
        .prepare(
          `INSERT INTO llm_usage_logs (
            recorded_at, usage_day, session_id, probe_id, initiator_id, turn_number,
            model_fast, model_deep, llm_call_count, prompt_tokens, completion_tokens,
            total_tokens, latency_ms, estimated_cost_usd, degraded_to_template, is_crisis_session
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          now,
          usageDay,
          input.session_id,
          input.probe_id,
          input.initiator_id,
          Math.max(0, input.turn_number),
          input.usage.model_fast ?? null,
          input.usage.model_deep ?? null,
          Math.max(0, input.usage.llm_call_count),
          Math.max(0, input.usage.prompt_tokens),
          Math.max(0, input.usage.completion_tokens),
          actualTokens,
          Math.max(0, input.usage.latency_ms),
          actualCostUsd,
          input.usage.degraded_to_template ? 1 : 0,
          input.is_crisis_session ? 1 : 0,
        );

      this.db
        .prepare(
          `UPDATE sessions
              SET tokens_used = tokens_used + ?, updated_at = ?
            WHERE id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(
          actualTokens,
          now,
          input.session_id,
          input.probe_id,
          input.initiator_id,
        );

      if (input.reservation_id) {
        reservationSnapshot = this.db
          .prepare(
            `SELECT usage_day, reserved_tokens, reserved_cost_usd
               FROM global_budget_reservations
              WHERE id = ?`,
          )
          .get(input.reservation_id) as
          | { usage_day: string; reserved_tokens: number; reserved_cost_usd: number }
          | undefined;

        this.db
          .prepare(
            `UPDATE global_budget_reservations
                SET status = 'settled', updated_at = ?
              WHERE id = ? AND status = 'active'`,
          )
          .run(now, input.reservation_id);
      }

      const sesRow = this.db
        .prepare('SELECT tokens_used FROM sessions WHERE id = ?')
        .get(input.session_id) as { tokens_used: number } | undefined;

      this.db.exec('COMMIT');

      // §2.8: Post-turn overrun observability check (AFTER unconditional COMMIT; never throws or rolls back).
      if (input.reservation_id && reservationSnapshot) {
        const reservedCostUsd = Number(reservationSnapshot.reserved_cost_usd);
        const reservedTokens = Number(reservationSnapshot.reserved_tokens);
        const EPS = 1e-12;
        if (actualCostUsd > reservedCostUsd + EPS || actualTokens > reservedTokens) {
          try {
            console.error(
              `[BUDGET_RESERVATION_OVERRUN] ${JSON.stringify({
                event: 'budget_reservation_overrun',
                usage_day: reservationSnapshot.usage_day || usageDay,
                session_id: input.session_id,
                reservation_id: input.reservation_id,
                reserved_cost_usd: reservedCostUsd,
                actual_cost_usd: actualCostUsd,
                reserved_tokens: reservedTokens,
                actual_tokens: actualTokens,
              })}`,
            );
          } catch {
            // Never disrupt return path on logging errors (#4).
          }
        }
      }

      return {
        usage_log_id: Number(ins.lastInsertRowid),
        new_tokens_used: Number(sesRow?.tokens_used ?? 0),
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Unconditional R8 Crisis Non-Disclosure scrub (#5, #2).
   *
   * Intentionally does NOT guard on `state_version` or `probe.status === 'active'`:
   * R8 deletion follows "better to over-delete than ever under-delete" — once crisis triggers,
   * all nodes, encrypted dialogue history, diagnosis, deliverables, approved brief, and initiator
   * usage statistics for this session MUST be scrubbed unconditionally regardless of concurrent
   * version races or probe revocation.
   */
  scrubSessionForCrisis(input: CrisisScrubInput): { scrubbed: true; new_tokens_used: number } {
    const now = this.nowIso();
    const retentionHours = input.history_retention_hours ?? 24;
    const historyExpiresAt = addHoursIso(now, retentionHours);
    const historyPurgeAfter = addHoursIso(now, retentionHours + 1);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Delete all structural iceberg nodes at the source.
      this.db
        .prepare(
          'DELETE FROM iceberg_nodes WHERE session_id = ? AND probe_id = ? AND initiator_id = ?',
        )
        .run(input.session_id, input.probe_id, input.initiator_id);

      // 2. Unconditionally wipe runtime secrets/deliverables (NO state_version filter!).
      const updRuntime = this.db
        .prepare(
          `UPDATE session_runtime_states
              SET last_diagnosis_json = NULL,
                  encrypted_history_ciphertext = NULL,
                  history_expires_at = ?,
                  history_purge_after = ?,
                  history_purged_at = COALESCE(history_purged_at, ?),
                  respondent_deliverables_json = NULL,
                  escape_requested = 0,
                  derived_depth = 1,
                  core_b_stable_turns = 0,
                  graph_version = 0,
                  state_version = state_version + 1,
                  last_active_at = ?,
                  updated_at = ?
            WHERE session_id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(
          historyExpiresAt,
          historyPurgeAfter,
          now,
          now,
          now,
          input.session_id,
          input.probe_id,
          input.initiator_id,
        );

      // Defensive: if a legacy row somehow lacked runtime state, insert a clean scrubbed row.
      if (Number(updRuntime.changes) === 0) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO session_runtime_states (
              session_id, probe_id, initiator_id,
              history_expires_at, history_purge_after, history_purged_at,
              state_version, last_active_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          )
          .run(
            input.session_id,
            input.probe_id,
            input.initiator_id,
            historyExpiresAt,
            historyPurgeAfter,
            now,
            now,
            now,
          );
      }

      // 3. Unconditionally mark session crisis_halted + withheld_crisis + wipe approved brief.
      this.db
        .prepare(
          `UPDATE sessions
              SET phase = 'crisis_halted',
                  crisis_halted = 1,
                  turn_count = MAX(turn_count, ?),
                  approval_status = 'withheld_crisis',
                  convergence_status = NULL,
                  approved_brief_json = NULL,
                  updated_at = ?
            WHERE id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(
          Math.max(0, input.turn_count),
          now,
          input.session_id,
          input.probe_id,
          input.initiator_id,
        );

      // 4. Retroactively mark ALL usage logs for this session as crisis so initiator GET /api/usage
      // has zero side-channel visibility while operator getGlobalDailyUsage() still counts real spend.
      this.db
        .prepare(
          `UPDATE llm_usage_logs
              SET is_crisis_session = 1
            WHERE session_id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(input.session_id, input.probe_id, input.initiator_id);

      // 5. Step 3c tables (schema >= v4): unconditionally wipe manual edit history & delivery rows!
      if (getSchemaVersion(this.db) >= 4) {
        this.db
          .prepare(
            'DELETE FROM node_edit_revisions WHERE session_id = ? AND probe_id = ? AND initiator_id = ?',
          )
          .run(input.session_id, input.probe_id, input.initiator_id);
        this.db
          .prepare(
            'DELETE FROM approved_brief_deliveries WHERE session_id = ? AND probe_id = ? AND initiator_id = ?',
          )
          .run(input.session_id, input.probe_id, input.initiator_id);
      }

      const sesRow = this.db
        .prepare('SELECT tokens_used FROM sessions WHERE id = ?')
        .get(input.session_id) as { tokens_used: number } | undefined;

      this.db.exec('COMMIT');
      this.checkpointTruncateIfPersistent();
      return { scrubbed: true, new_tokens_used: Number(sesRow?.tokens_used ?? 0) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Atomically persist normal/closure turn state and structural iceberg nodes.
   *
   * Security & consistency invariants:
   *  - If `input.usage` is provided directly, books it FIRST in an independent transaction (#4)
   *    so real spend is NEVER lost if state commit subsequently rolls back.
   *  - If `input.crisis_halted` is true, delegates immediately to unconditional `scrubSessionForCrisis`
   *    (#5) so R8 deletion can NEVER be bypassed by a `state_version` mismatch or probe revocation.
   *  - For normal/closure commits, inside `BEGIN IMMEDIATE` re-verifies:
   *      1) `probes.status === 'active'` (and `expires_at > now` unless `allow_expired_closure`) (#2),
   *      2) `sessions.crisis_halted === 0` (never overwrite a crisis-halted session),
   *      3) `session_runtime_states.state_version === expected_state_version` (#7).
   */
  commitSessionTurn(input: CommitTurnStateInput): CommitSessionTurnResult {
    // 1. Independent usage booking BEFORE guarded state commit (#4).
    let bookedUsage = false;
    if (input.usage) {
      this.recordLlmUsage({
        session_id: input.session_id,
        probe_id: input.probe_id,
        initiator_id: input.initiator_id,
        turn_number: input.turn_count,
        usage: input.usage,
        is_crisis_session: input.crisis_halted,
        reservation_id: input.reservation_id,
      });
      bookedUsage = true;
    }

    // 2. Unconditional R8 crisis scrub (#5) — ignores state_version & probe revocation!
    if (input.crisis_halted) {
      const scrubbed = this.scrubSessionForCrisis({
        session_id: input.session_id,
        probe_id: input.probe_id,
        initiator_id: input.initiator_id,
        turn_count: input.turn_count,
        history_retention_hours: input.history_retention_hours,
      });
      return { committed: true, new_tokens_used: scrubbed.new_tokens_used };
    }

    const now = this.nowIso();
    const historyExpiresAt = addHoursIso(now, input.history_retention_hours);
    const historyPurgeAfter = addHoursIso(now, input.history_retention_hours + 1);
    const extraTokensToAdd = bookedUsage ? 0 : Math.max(0, input.tokens_added);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Guard 1 (#2): Re-verify probe is still active (and unexpired unless explicit expired-closure).
      const probeRow = this.db
        .prepare('SELECT status, expires_at FROM probes WHERE id = ? AND initiator_id = ?')
        .get(input.probe_id, input.initiator_id) as
        | { status: string; expires_at: string }
        | undefined;

      if (!probeRow || probeRow.status !== 'active') {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_not_active' };
      }
      if (!input.allow_expired_closure && probeRow.expires_at <= now) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_expired' };
      }

      // Guard 2 (R8): Never allow a stale normal/closure write to overwrite a crisis-halted session.
      const sesGuard = this.db
        .prepare('SELECT crisis_halted FROM sessions WHERE id = ? AND probe_id = ? AND initiator_id = ?')
        .get(input.session_id, input.probe_id, input.initiator_id) as
        | { crisis_halted: number }
        | undefined;

      if (!sesGuard) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_not_active' };
      }
      if (Number(sesGuard.crisis_halted) === 1) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'crisis_halted' };
      }

      // Guard 3 (#7): Optimistic lock on state_version.
      const updRuntime = this.db
        .prepare(
          `UPDATE session_runtime_states
              SET reflection_count = ?,
                  question_count = ?,
                  consecutive_questions = ?,
                  consecutive_de_armor = ?,
                  de_armor_latched = ?,
                  rolling_window_json = ?,
                  escape_requested = ?,
                  derived_depth = ?,
                  core_b_stable_turns = ?,
                  graph_version = ?,
                  last_diagnosis_json = ?,
                  encrypted_history_ciphertext = ?,
                  history_expires_at = ?,
                  history_purge_after = ?,
                  history_purged_at = NULL,
                  respondent_deliverables_json = ?,
                  state_version = state_version + 1,
                  last_active_at = ?,
                  updated_at = ?
            WHERE session_id = ? AND probe_id = ? AND initiator_id = ? AND state_version = ?`,
        )
        .run(
          input.reflection_count,
          input.question_count,
          input.consecutive_questions,
          input.consecutive_de_armor,
          input.de_armor_latched ? 1 : 0,
          input.rolling_window_json,
          input.escape_requested ? 1 : 0,
          input.derived_depth,
          input.core_b_stable_turns,
          input.graph_version,
          input.last_diagnosis_json,
          input.encrypted_history_ciphertext,
          historyExpiresAt,
          historyPurgeAfter,
          input.respondent_deliverables_json,
          now,
          now,
          input.session_id,
          input.probe_id,
          input.initiator_id,
          input.expected_state_version,
        );

      if (Number(updRuntime.changes) !== 1) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'version_conflict' };
      }

      this.db
        .prepare(
          `UPDATE sessions
              SET phase = ?,
                  crisis_halted = 0,
                  turn_count = ?,
                  tokens_used = tokens_used + ?,
                  approval_status = ?,
                  convergence_status = ?,
                  updated_at = ?
            WHERE id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(
          input.phase,
          input.turn_count,
          extraTokensToAdd,
          input.approval_status,
          input.convergence_status,
          now,
          input.session_id,
          input.probe_id,
          input.initiator_id,
        );

      // Sync structural iceberg nodes.
      this.db
        .prepare(
          'DELETE FROM iceberg_nodes WHERE session_id = ? AND probe_id = ? AND initiator_id = ?',
        )
        .run(input.session_id, input.probe_id, input.initiator_id);

      const insertNode = this.db.prepare(
        `INSERT INTO iceberg_nodes (
          id, session_id, probe_id, initiator_id, node_key, node_type, label,
          confidence, status, source, version, share_approved, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const n of input.nodes) {
        insertNode.run(
          generateResourceId('nod'),
          input.session_id,
          input.probe_id,
          input.initiator_id,
          n.node_key,
          n.node_type,
          n.label,
          n.confidence,
          n.status,
          n.source,
          n.version,
          n.share_approved ? 1 : 0,
          n.created_at,
          n.updated_at,
        );
      }

      const sesRow = this.db
        .prepare('SELECT tokens_used FROM sessions WHERE id = ?')
        .get(input.session_id) as { tokens_used: number };

      this.db.exec('COMMIT');
      return { committed: true, new_tokens_used: Number(sesRow.tokens_used) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Operator-level global daily usage (UTC day) for the global cost/token circuit breaker.
   * Includes all real LLM spend so even crisis-spam attacks cannot bypass the global cap.
   */
  getGlobalDailyUsage(usageDay: string = this.nowIso().slice(0, 10)): {
    total_tokens: number;
    estimated_cost_usd: number;
    total_llm_calls: number;
  } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
                COALESCE(SUM(llm_call_count), 0) AS total_llm_calls
           FROM llm_usage_logs
          WHERE usage_day = ?`,
      )
      .get(usageDay) as
      | { total_tokens: number; estimated_cost_usd: number; total_llm_calls: number }
      | undefined;
    return {
      total_tokens: Number(row?.total_tokens ?? 0),
      estimated_cost_usd: Number((row?.estimated_cost_usd ?? 0).toFixed(6)),
      total_llm_calls: Number(row?.total_llm_calls ?? 0),
    };
  }

  /**
   * Initiator-scoped usage aggregate — strictly excludes crisis sessions (`is_crisis_session = 0`)
   * so crisis events NEVER leak even via token/cost statistics (R8).
   */
  getInitiatorUsageSummary(initiatorId: string): UsageAggregateSummary {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS turns,
                COALESCE(SUM(llm_call_count), 0) AS calls,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
           FROM llm_usage_logs
          WHERE initiator_id = ? AND is_crisis_session = 0`,
      )
      .get(initiatorId) as
      | {
          turns: number;
          calls: number;
          prompt_tokens: number;
          completion_tokens: number;
          total_tokens: number;
          estimated_cost_usd: number;
        }
      | undefined;

    return {
      total_turns_recorded: Number(row?.turns ?? 0),
      total_llm_calls: Number(row?.calls ?? 0),
      prompt_tokens: Number(row?.prompt_tokens ?? 0),
      completion_tokens: Number(row?.completion_tokens ?? 0),
      total_tokens: Number(row?.total_tokens ?? 0),
      estimated_cost_usd: Number((row?.estimated_cost_usd ?? 0).toFixed(6)),
    };
  }

  /**
   * Scrub expired encrypted raw dialogue history (§3.1 retention cleanup).
   * Strictly wipes only `encrypted_history_ciphertext` + `last_diagnosis_json` past `history_purge_after`;
   * never touches append-only `audit_logs`.
   */
  purgeExpiredDialogueHistory(nowOverride?: string): number {
    const now = nowOverride ?? this.nowIso();
    const res = this.db
      .prepare(
        `UPDATE session_runtime_states
            SET encrypted_history_ciphertext = NULL,
                last_diagnosis_json = NULL,
                history_purged_at = ?,
                updated_at = ?
          WHERE history_purge_after <= ?
            AND encrypted_history_ciphertext IS NOT NULL`,
      )
      .run(now, now, now);
    return Number(res.changes);
  }

  // ==========================================================================
  // Step 3c: Atomic Per-Node Approval, Withdrawal & Delivery Retention Purge
  // ==========================================================================

  /**
   * Mark a session as `pending_pii_review` when automated PII detection or guardrails require
   * explicit respondent inspection/confirmation. Keeps `approved_brief_json = NULL`.
   */
  savePendingPiiReview(input: {
    session_id: string;
    probe_id: string;
    initiator_id: string;
    expected_state_version: number;
  }): CommitSessionTurnResult {
    const now = this.nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const probeRow = this.db
        .prepare('SELECT status, expires_at FROM probes WHERE id = ? AND initiator_id = ?')
        .get(input.probe_id, input.initiator_id) as
        | { status: string; expires_at: string }
        | undefined;
      if (!probeRow || probeRow.status !== 'active') {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_not_active' };
      }
      if (probeRow.expires_at <= now) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_expired' };
      }

      const sesRow = this.db
        .prepare(
          'SELECT crisis_halted, approval_status, tokens_used FROM sessions WHERE id = ? AND probe_id = ? AND initiator_id = ?',
        )
        .get(input.session_id, input.probe_id, input.initiator_id) as
        | { crisis_halted: number; approval_status: string; tokens_used: number }
        | undefined;
      if (!sesRow) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_not_active' };
      }
      if (Number(sesRow.crisis_halted) === 1 || sesRow.approval_status === 'withheld_crisis') {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'crisis_halted' };
      }

      const updRt = this.db
        .prepare(
          `UPDATE session_runtime_states
              SET state_version = state_version + 1,
                  last_active_at = ?,
                  updated_at = ?
            WHERE session_id = ? AND probe_id = ? AND initiator_id = ? AND state_version = ?`,
        )
        .run(now, now, input.session_id, input.probe_id, input.initiator_id, input.expected_state_version);
      if (Number(updRt.changes) !== 1) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'version_conflict' };
      }

      this.db
        .prepare(
          `UPDATE sessions
              SET approval_status = 'pending_pii_review',
                  approved_brief_json = NULL,
                  updated_at = ?
            WHERE id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(now, input.session_id, input.probe_id, input.initiator_id);

      this.db.exec('COMMIT');
      return { committed: true, new_tokens_used: Number(sesRow.tokens_used) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Atomically commit all per-node edit/hide/approve decisions, R16 revision records,
   * `sessions.approved_brief_json`, and `approved_brief_deliveries` in a single transaction (§3.1).
   *
   * Zero partial-visibility window: concurrent readers see either pre-approval or complete approval.
   * Hard-blocks crisis-halted (`withheld_crisis`) sessions, revoked/expired probes, and stale versions.
   */
  commitAtomicApproval(input: {
    session_id: string;
    probe_id: string;
    initiator_id: string;
    expected_state_version: number;
    updated_nodes: Array<{
      node_key: string;
      label: string;
      status: 'draft' | 'confirmed' | 'edited' | 'rejected';
      source: 'auto_inferred' | 'history_judgment' | 'user_edit';
      version: number;
      share_approved: boolean;
      previous_label?: string;
    }>;
    approved_brief_json: string;
    consent_version: string;
    workplace_double_confirmed: boolean;
    delivery_retention_days: number;
  }):
    | { committed: true; approved_at: string; state_version: number }
    | {
        committed: false;
        reason: 'version_conflict' | 'probe_not_active' | 'probe_expired' | 'crisis_halted';
      } {
    const now = this.nowIso();
    const deliveryExpiresAt = addDaysIso(now, Math.max(1, input.delivery_retention_days));
    const deliveryPurgeAfter = addHoursIso(deliveryExpiresAt, 24);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const probeRow = this.db
        .prepare('SELECT status, expires_at FROM probes WHERE id = ? AND initiator_id = ?')
        .get(input.probe_id, input.initiator_id) as
        | { status: string; expires_at: string }
        | undefined;
      if (!probeRow || probeRow.status !== 'active') {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_not_active' };
      }
      if (probeRow.expires_at <= now) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_expired' };
      }

      const sesRow = this.db
        .prepare(
          'SELECT crisis_halted, approval_status, expires_at FROM sessions WHERE id = ? AND probe_id = ? AND initiator_id = ?',
        )
        .get(input.session_id, input.probe_id, input.initiator_id) as
        | { crisis_halted: number; approval_status: string; expires_at: string }
        | undefined;
      if (!sesRow) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_not_active' };
      }
      if (Number(sesRow.crisis_halted) === 1 || sesRow.approval_status === 'withheld_crisis') {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'crisis_halted' };
      }
      if (sesRow.expires_at <= now) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_expired' };
      }

      const updRt = this.db
        .prepare(
          `UPDATE session_runtime_states
              SET state_version = state_version + 1,
                  last_active_at = ?,
                  updated_at = ?
            WHERE session_id = ? AND probe_id = ? AND initiator_id = ? AND state_version = ?`,
        )
        .run(
          now,
          now,
          input.session_id,
          input.probe_id,
          input.initiator_id,
          input.expected_state_version,
        );
      if (Number(updRt.changes) !== 1) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'version_conflict' };
      }

      // First reset all nodes' share_approved to 0 (strict opt-in; never leave stale approvals).
      this.db
        .prepare(
          `UPDATE iceberg_nodes
              SET share_approved = 0, updated_at = ?
            WHERE session_id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(now, input.session_id, input.probe_id, input.initiator_id);

      const updNode = this.db.prepare(
        `UPDATE iceberg_nodes
            SET label = ?,
                status = ?,
                source = ?,
                version = ?,
                share_approved = ?,
                updated_at = ?
          WHERE session_id = ? AND probe_id = ? AND initiator_id = ? AND node_key = ?`,
      );
      const insRev = this.db.prepare(
        `INSERT INTO node_edit_revisions (
          session_id, probe_id, initiator_id, node_key, version,
          previous_label, new_label, source, edited_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const n of input.updated_nodes) {
        updNode.run(
          n.label,
          n.status,
          n.source,
          n.version,
          n.share_approved ? 1 : 0,
          now,
          input.session_id,
          input.probe_id,
          input.initiator_id,
          n.node_key,
        );
        if (n.previous_label !== undefined) {
          insRev.run(
            input.session_id,
            input.probe_id,
            input.initiator_id,
            n.node_key,
            n.version,
            n.previous_label,
            n.label,
            n.source,
            now,
          );
        }
      }

      this.db
        .prepare(
          `UPDATE sessions
              SET approval_status = 'approved',
                  approved_brief_json = ?,
                  updated_at = ?
            WHERE id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(
          input.approved_brief_json,
          now,
          input.session_id,
          input.probe_id,
          input.initiator_id,
        );

      this.db
        .prepare(
          `INSERT INTO approved_brief_deliveries (
            session_id, probe_id, initiator_id, status, consent_version,
            workplace_double_confirmed, approved_at, withdrawn_at,
            expires_at, purge_after, purged_at, updated_at
          ) VALUES (?, ?, ?, 'active', ?, ?, ?, NULL, ?, ?, NULL, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            status = 'active',
            consent_version = excluded.consent_version,
            workplace_double_confirmed = excluded.workplace_double_confirmed,
            approved_at = excluded.approved_at,
            withdrawn_at = NULL,
            expires_at = excluded.expires_at,
            purge_after = excluded.purge_after,
            purged_at = NULL,
            updated_at = excluded.updated_at`,
        )
        .run(
          input.session_id,
          input.probe_id,
          input.initiator_id,
          input.consent_version,
          input.workplace_double_confirmed ? 1 : 0,
          now,
          deliveryExpiresAt,
          deliveryPurgeAfter,
          now,
        );

      const rtRow = this.db
        .prepare('SELECT state_version FROM session_runtime_states WHERE session_id = ?')
        .get(input.session_id) as { state_version: number };

      this.db.exec('COMMIT');
      return {
        committed: true,
        approved_at: now,
        state_version: Number(rtRow.state_version),
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Immediately withdraw respondent approval (§2.1 #3, §3.4, §5 #9).
   * Atomically clears `approved_brief_json`, resets `share_approved = 0`, and marks delivery withdrawn.
   */
  withdrawSessionApproval(input: {
    session_id: string;
    probe_id: string;
    initiator_id: string;
    expected_state_version: number;
  }):
    | { committed: true; withdrawn_at: string; state_version: number }
    | {
        committed: false;
        reason: 'version_conflict' | 'probe_not_active' | 'probe_expired' | 'crisis_halted';
      } {
    const now = this.nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const probeRow = this.db
        .prepare('SELECT status, expires_at FROM probes WHERE id = ? AND initiator_id = ?')
        .get(input.probe_id, input.initiator_id) as
        | { status: string; expires_at: string }
        | undefined;
      if (!probeRow) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_not_active' };
      }

      const sesRow = this.db
        .prepare(
          'SELECT crisis_halted, approval_status, expires_at FROM sessions WHERE id = ? AND probe_id = ? AND initiator_id = ?',
        )
        .get(input.session_id, input.probe_id, input.initiator_id) as
        | { crisis_halted: number; approval_status: string; expires_at: string }
        | undefined;
      if (!sesRow) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_not_active' };
      }
      if (Number(sesRow.crisis_halted) === 1 || sesRow.approval_status === 'withheld_crisis') {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'crisis_halted' };
      }
      // Note: Intentionally allow respondent withdrawal even if initiator revoked the probe
      // so probe revocation can NEVER trap an already-approved brief against respondent withdrawal.
      if (sesRow.expires_at <= now || probeRow.expires_at <= now) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'probe_expired' };
      }

      const updRt = this.db
        .prepare(
          `UPDATE session_runtime_states
              SET state_version = state_version + 1,
                  last_active_at = ?,
                  updated_at = ?
            WHERE session_id = ? AND probe_id = ? AND initiator_id = ? AND state_version = ?`,
        )
        .run(
          now,
          now,
          input.session_id,
          input.probe_id,
          input.initiator_id,
          input.expected_state_version,
        );
      if (Number(updRt.changes) !== 1) {
        this.db.exec('ROLLBACK');
        return { committed: false, reason: 'version_conflict' };
      }

      this.db
        .prepare(
          `UPDATE sessions
              SET approval_status = 'unapproved',
                  approved_brief_json = NULL,
                  updated_at = ?
            WHERE id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(now, input.session_id, input.probe_id, input.initiator_id);

      this.db
        .prepare(
          `UPDATE iceberg_nodes
              SET share_approved = 0, updated_at = ?
            WHERE session_id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(now, input.session_id, input.probe_id, input.initiator_id);

      this.db
        .prepare(
          `UPDATE approved_brief_deliveries
              SET status = 'withdrawn',
                  withdrawn_at = ?,
                  updated_at = ?
            WHERE session_id = ? AND probe_id = ? AND initiator_id = ?`,
        )
        .run(now, now, input.session_id, input.probe_id, input.initiator_id);

      const rtRow = this.db
        .prepare('SELECT state_version FROM session_runtime_states WHERE session_id = ?')
        .get(input.session_id) as { state_version: number };

      this.db.exec('COMMIT');
      return {
        committed: true,
        withdrawn_at: now,
        state_version: Number(rtRow.state_version),
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Purge expired approved brief deliveries past `purge_after` (§2.8).
   * Wipes `sessions.approved_brief_json = NULL`, resets non-crisis `approval_status`,
   * marks deliveries as `purged`, and NEVER touches append-only `audit_logs`.
   */
  purgeExpiredApprovedDeliveries(nowOverride?: string): number {
    const now = nowOverride ?? this.nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const expiredRows = this.db
        .prepare(
          `SELECT session_id, probe_id, initiator_id
             FROM approved_brief_deliveries
            WHERE purge_after <= ? AND status != 'purged'`,
        )
        .all(now) as Array<{ session_id: string; probe_id: string; initiator_id: string }>;

      for (const row of expiredRows) {
        this.db
          .prepare(
            `UPDATE sessions
                SET approved_brief_json = NULL,
                    approval_status = CASE WHEN approval_status = 'withheld_crisis' THEN 'withheld_crisis' ELSE 'unapproved' END,
                    updated_at = ?
              WHERE id = ? AND probe_id = ? AND initiator_id = ?`,
          )
          .run(now, row.session_id, row.probe_id, row.initiator_id);

        this.db
          .prepare(
            `UPDATE iceberg_nodes
                SET share_approved = 0, updated_at = ?
              WHERE session_id = ? AND probe_id = ? AND initiator_id = ?`,
          )
          .run(now, row.session_id, row.probe_id, row.initiator_id);

        this.db
          .prepare(
            `UPDATE approved_brief_deliveries
                SET status = 'purged', purged_at = ?, updated_at = ?
              WHERE session_id = ? AND probe_id = ? AND initiator_id = ?`,
          )
          .run(now, now, row.session_id, row.probe_id, row.initiator_id);
      }

      this.db.exec('COMMIT');
      return expiredRows.length;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Physically delete expired sessions and probes past `purge_after` (PR-C #2).
   * Cascades child session tables (nodes, runtime_states, leases, deliveries, usage_logs)
   * and removes short_links for expired probes; NEVER touches append-only `audit_logs`.
   */
  purgeExpiredRecords(nowOverride?: string): { purged_sessions: number; purged_probes: number } {
    const now = nowOverride ?? this.nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delSessions = this.db
        .prepare('DELETE FROM sessions WHERE purge_after <= ?')
        .run(now);

      const expiredProbes = this.db
        .prepare(
          `SELECT p.id, p.initiator_id
             FROM probes p
            WHERE p.purge_after <= ?
              AND NOT EXISTS (
                SELECT 1 FROM sessions s
                 WHERE s.probe_id = p.id AND s.initiator_id = p.initiator_id
              )`,
        )
        .all(now) as Array<{ id: string; initiator_id: string }>;

      for (const probe of expiredProbes) {
        this.db
          .prepare('DELETE FROM short_links WHERE probe_id = ? AND initiator_id = ?')
          .run(probe.id, probe.initiator_id);
        this.db
          .prepare('DELETE FROM probes WHERE id = ? AND initiator_id = ?')
          .run(probe.id, probe.initiator_id);
      }

      this.db.exec('COMMIT');
      return {
        purged_sessions: Number(delSessions.changes),
        purged_probes: expiredProbes.length,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Run a complete retention sweep across raw dialogue histories, approved deliveries,
   * and expired sessions/probes (PR-C #2).
   */
  runRetentionSweep(nowOverride?: string): {
    ran_at: string;
    purged_histories: number;
    purged_deliveries: number;
    purged_sessions: number;
    purged_probes: number;
  } {
    const now = nowOverride ?? this.nowIso();
    const purged_histories = this.purgeExpiredDialogueHistory(now);
    const purged_deliveries = this.purgeExpiredApprovedDeliveries(now);
    const { purged_sessions, purged_probes } = this.purgeExpiredRecords(now);
    if (purged_histories + purged_deliveries + purged_sessions + purged_probes > 0) {
      this.checkpointTruncateIfPersistent();
    }
    return {
      ran_at: now,
      purged_histories,
      purged_deliveries,
      purged_sessions,
      purged_probes,
    };
  }

  /**
   * Truncate WAL frames on persistent databases after sensitive deletions so
   * zeroed pages from `PRAGMA secure_delete = ON` are flushed and old WAL bytes
   * do not linger on disk (PR-E H2).
   */
  private checkpointTruncateIfPersistent(): void {
    if (this.dbPath === ':memory:') return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Best-effort under concurrent readers; next sweep or close will checkpoint.
    }
  }
}
