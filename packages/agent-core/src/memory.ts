/**
 * Layer 2: Longitudinal Memory Interface & Tenant-Isolated In-Memory Store (R12).
 *
 * Security & privacy invariants:
 *  - Only nodes with status 'confirmed' or 'edited' of type 'core_B' or 'assumption'
 *    are eligible for longitudinal persistence.
 *  - Cross-session memory is strictly isolated by (tenant_id, probe_id, subject_id).
 *  - Anonymous / unauthenticated respondents (is_anonymous === true or subject_id === null)
 *    are hard-disabled from reading or writing cross-session memory to prevent cross-profile leakage.
 *  - SQLite-backed implementation lives in server/src/db.ts (Step 3) so agent-core stays
 *    browser/Android-compatible with zero experimental node:sqlite dependency.
 */

import { IcebergGraph, MemoryFact, TenantScope } from './types.js';

export interface MemoryStore {
  canUseLongitudinalMemory(tenant: TenantScope): boolean;
  saveConfirmedFacts(
    tenant: TenantScope,
    sessionId: string,
    graph: IcebergGraph,
    nowIso?: string,
  ): Promise<MemoryFact[]>;
  queryFacts(tenant: TenantScope, limit?: number): Promise<MemoryFact[]>;
  deleteSubjectMemory(tenant: TenantScope): Promise<number>;
}

export function isLongitudinalMemoryAllowed(tenant: TenantScope): boolean {
  if (tenant.is_anonymous) return false;
  if (!tenant.subject_id || tenant.subject_id.trim().length === 0) return false;
  if (!tenant.tenant_id || tenant.tenant_id.trim().length === 0) return false;
  if (!tenant.probe_id || tenant.probe_id.trim().length === 0) return false;
  return true;
}

function scopeKey(tenant: TenantScope): string {
  return `${tenant.tenant_id}::${tenant.probe_id}::${tenant.subject_id ?? ''}`;
}

export class InMemoryMemoryStore implements MemoryStore {
  private readonly store = new Map<string, MemoryFact[]>();

  canUseLongitudinalMemory(tenant: TenantScope): boolean {
    return isLongitudinalMemoryAllowed(tenant);
  }

  async saveConfirmedFacts(
    tenant: TenantScope,
    sessionId: string,
    graph: IcebergGraph,
    nowIso: string = new Date().toISOString(),
  ): Promise<MemoryFact[]> {
    if (!this.canUseLongitudinalMemory(tenant)) {
      return [];
    }

    const key = scopeKey(tenant);
    let existing = [...(this.store.get(key) ?? [])];
    const saved: MemoryFact[] = [];

    for (const node of graph.nodes) {
      if (node.type !== 'core_B' && node.type !== 'assumption') continue;

      const factId = `${sessionId}:${node.id}`;
      const knownLabels = new Set<string>([
        node.label,
        ...node.history.map((rev) => rev.label),
      ]);

      const matchesNodeFact = (f: MemoryFact): boolean =>
        f.id === factId ||
        (f.source_session_id === sessionId &&
          f.kind === node.type &&
          knownLabels.has(f.label));

      // Tombstone/delete strictly by stable factId so rejecting a node in this session
      // never deletes same-labeled confirmed facts from earlier sessions.
      if (node.status === 'rejected') {
        existing = existing.filter((f) => f.id !== factId);
        continue;
      }

      if (node.status !== 'confirmed' && node.status !== 'edited') continue;

      const fact: MemoryFact = {
        id: factId,
        tenant_id: tenant.tenant_id,
        probe_id: tenant.probe_id,
        subject_id: tenant.subject_id!,
        kind: node.type,
        label: node.label,
        confidence: node.confidence,
        source_session_id: sessionId,
        updated_at: nowIso,
      };

      // Replace prior fact(s) matched by stable factId or historical revision aliases
      existing = existing.filter((f) => !matchesNodeFact(f));
      existing.push(fact);
      saved.push(fact);
    }

    this.store.set(key, existing);
    return saved;
  }

  async queryFacts(tenant: TenantScope, limit = 10): Promise<MemoryFact[]> {
    if (!this.canUseLongitudinalMemory(tenant)) {
      return [];
    }
    const items = this.store.get(scopeKey(tenant)) ?? [];
    return items
      .slice()
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, Math.max(0, limit));
  }

  async deleteSubjectMemory(tenant: TenantScope): Promise<number> {
    if (!this.canUseLongitudinalMemory(tenant)) {
      return 0;
    }
    const key = scopeKey(tenant);
    const count = this.store.get(key)?.length ?? 0;
    this.store.delete(key);
    return count;
  }
}
