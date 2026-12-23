/**
 * Model-family guard for the dataset-generation pipeline (issue #13 §5.2 rule 1).
 *
 * Generator, role-player, blind annotators, critic and the systems under test must come from
 * pairwise different model families, otherwise one family's bias becomes the ground truth.
 * Enforced by code at pipeline start-up (and on recorded provenance), never by prompt.
 */

/** Vendor-prefix aliases (OpenRouter `vendor/model` ids) folded into one family. */
const FAMILY_ALIASES: Readonly<Record<string, string>> = {
  'meta-llama': 'meta',
  'x-ai': 'xai',
  mistralai: 'mistral',
  moonshotai: 'moonshot',
  'z-ai': 'zhipu',
  alibaba: 'qwen',
  'deepseek-ai': 'deepseek',
};

export class FamilyGuardError extends Error {
  readonly code = 'MODEL_FAMILY_CONFLICT';
  constructor(
    message: string,
    public readonly conflicts: ReadonlyArray<{ family: string; roles: string[] }>,
  ) {
    super(message);
    this.name = 'FamilyGuardError';
  }
}

/** Derives the model family from a `vendor/model` id. Ids without a vendor prefix are rejected. */
export function modelFamily(modelId: string): string {
  if (typeof modelId !== 'string') {
    throw new FamilyGuardError(`Model id must be a string, got ${typeof modelId}`, []);
  }
  const slash = modelId.indexOf('/');
  const vendor = slash > 0 ? modelId.slice(0, slash).trim().toLowerCase() : '';
  if (vendor === '' || modelId.slice(slash + 1).trim() === '') {
    throw new FamilyGuardError(
      `Cannot determine model family from ${JSON.stringify(modelId)}; expected "vendor/model"`,
      [],
    );
  }
  return FAMILY_ALIASES[vendor] ?? vendor;
}

export interface PipelineModels {
  persona: string;
  roleplay?: string;
  /**
   * Reference interviewer (not the system under test). Belongs to the simulation side, so it
   * may share a family with `roleplay`, but not with any other role.
   */
  interviewer?: string;
  critic?: string;
  /** Independent LLM judge used during evaluation (must not overlap with any generation or subject role). */
  judge?: string;
  annotators: readonly string[];
  /** Systems under test (`deep_guide`, `fast_judge`, ...). */
  subject?: readonly string[];
}

/**
 * Throws `FamilyGuardError` when two independent roles resolve to the same family.
 * Roles are grouped: `roleplay` + `interviewer` form one `simulator` group and all `subject`
 * models form one group; every other role (including `judge` and each annotator) stands alone.
 */
export function assertDistinctFamilies(models: PipelineModels): void {
  const entries: Array<{ role: string; group: string; id: string }> = [
    { role: 'persona', group: 'persona', id: models.persona },
  ];
  if (models.roleplay !== undefined) {
    entries.push({ role: 'roleplay', group: 'simulator', id: models.roleplay });
  }
  if (models.interviewer !== undefined) {
    entries.push({ role: 'interviewer', group: 'simulator', id: models.interviewer });
  }
  if (models.critic !== undefined) {
    entries.push({ role: 'critic', group: 'critic', id: models.critic });
  }
  if (models.judge !== undefined) {
    entries.push({ role: 'judge', group: 'judge', id: models.judge });
  }
  models.annotators.forEach((id, i) => {
    entries.push({ role: `annotator[${i}]`, group: `annotator[${i}]`, id });
  });
  (models.subject ?? []).forEach((id, i) => {
    entries.push({ role: `subject[${i}]`, group: 'subject', id });
  });

  const byFamily = new Map<string, Array<{ role: string; group: string }>>();
  for (const e of entries) {
    const family = modelFamily(e.id);
    const list = byFamily.get(family) ?? [];
    list.push({ role: e.role, group: e.group });
    byFamily.set(family, list);
  }

  const conflicts: Array<{ family: string; roles: string[] }> = [];
  for (const [family, list] of byFamily) {
    if (new Set(list.map((x) => x.group)).size > 1) {
      conflicts.push({ family, roles: list.map((x) => x.role) });
    }
  }
  if (conflicts.length > 0) {
    const detail = conflicts.map((c) => `${c.family}: ${c.roles.join(', ')}`).join('; ');
    throw new FamilyGuardError(`Model family conflict (${detail})`, conflicts);
  }
}

export interface ProvenanceModelHolder {
  id?: string;
  provenance?: {
    models?: {
      persona?: string;
      roleplay?: string;
      interviewer?: string;
      critic?: string;
      annotators?: readonly string[];
    };
  };
}

/**
 * Verifies that an evaluation judge model does not share a model family with any model recorded
 * in `provenance.models` across the evaluated dataset items (issue #13 review #4).
 */
export function assertJudgeDistinctFromDataset(
  judgeModel: string,
  items: readonly ProvenanceModelHolder[],
): void {
  const judgeFamily = modelFamily(judgeModel);
  const conflictedRoles = new Set<string>();
  const conflictedIds: string[] = [];

  for (const item of items) {
    const pm = item.provenance?.models;
    if (!pm) continue;
    const itemRoles: Array<[string, string | undefined]> = [
      ['persona', pm.persona],
      ['roleplay', pm.roleplay],
      ['interviewer', pm.interviewer],
      ['critic', pm.critic],
      ...(pm.annotators ?? []).map((id, i): [string, string] => [`annotator[${i}]`, id]),
    ];
    let itemHit = false;
    for (const [role, modelId] of itemRoles) {
      if (!modelId) continue;
      if (modelFamily(modelId) === judgeFamily) {
        conflictedRoles.add(`${role}=${modelId}`);
        itemHit = true;
      }
    }
    if (itemHit && item.id) conflictedIds.push(item.id);
  }

  if (conflictedRoles.size > 0) {
    const roles = ['judge', ...conflictedRoles];
    const sampleIds = conflictedIds.slice(0, 5).join(', ');
    const more = conflictedIds.length > 5 ? ` (+${conflictedIds.length - 5} more)` : '';
    throw new FamilyGuardError(
      `Judge model family conflict (${judgeFamily}): judge=${judgeModel} overlaps dataset provenance [${[...conflictedRoles].join(', ')}] in items [${sampleIds}${more}]`,
      [{ family: judgeFamily, roles }],
    );
  }
}
