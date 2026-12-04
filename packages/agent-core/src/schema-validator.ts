/**
 * Unified strict JSON Schema validator for all inbound LLM responses.
 *
 * Symmetrical counterpart to prompt-data.ts (outbound untrusted-data serialization):
 *  - Every required field must exist and match its exact type/enum.
 *  - Every array element is strictly validated (malformed items are rejected, never silently dropped).
 *  - Missing/wrong-typed required fields return `{ ok: false, error }` so callers fail closed.
 *  - Zero external runtime dependencies.
 */

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export type SchemaValidator<T> = (raw: unknown, path: string) => ValidationResult<T>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function vString(options: { nonEmpty?: boolean } = {}): SchemaValidator<string> {
  return (raw, path) => {
    if (typeof raw !== 'string') {
      return { ok: false, error: `${path}: expected string` };
    }
    if (options.nonEmpty && raw.trim().length === 0) {
      return { ok: false, error: `${path}: expected non-empty string` };
    }
    return { ok: true, value: raw };
  };
}

export function vBoolean(): SchemaValidator<boolean> {
  return (raw, path) => {
    if (typeof raw !== 'boolean') {
      return { ok: false, error: `${path}: expected boolean` };
    }
    return { ok: true, value: raw };
  };
}

export function vNumber(
  options: { min?: number; max?: number; integer?: boolean } = {},
): SchemaValidator<number> {
  return (raw, path) => {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      return { ok: false, error: `${path}: expected finite number` };
    }
    if (options.integer && !Number.isInteger(raw)) {
      return { ok: false, error: `${path}: expected integer` };
    }
    if (options.min !== undefined && raw < options.min) {
      return { ok: false, error: `${path}: number ${raw} < min ${options.min}` };
    }
    if (options.max !== undefined && raw > options.max) {
      return { ok: false, error: `${path}: number ${raw} > max ${options.max}` };
    }
    return { ok: true, value: raw };
  };
}

export function vEnum<const T extends readonly string[]>(
  allowed: T,
): SchemaValidator<T[number]> {
  const allowedSet: ReadonlySet<string> = new Set(allowed);
  return (raw, path) => {
    if (typeof raw !== 'string' || !allowedSet.has(raw)) {
      return { ok: false, error: `${path}: expected one of [${allowed.join(', ')}]` };
    }
    return { ok: true, value: raw as T[number] };
  };
}

export function vNullable<T>(inner: SchemaValidator<T>): SchemaValidator<T | null> {
  return (raw, path) => {
    if (raw === null) {
      return { ok: true, value: null };
    }
    return inner(raw, path);
  };
}

export function vOptional<T>(inner: SchemaValidator<T>): SchemaValidator<T | undefined> {
  return (raw, path) => {
    if (raw === undefined) {
      return { ok: true, value: undefined };
    }
    return inner(raw, path);
  };
}

export function vArray<T>(item: SchemaValidator<T>): SchemaValidator<T[]> {
  return (raw, path) => {
    if (!Array.isArray(raw)) {
      return { ok: false, error: `${path}: expected array` };
    }
    const out: T[] = [];
    for (let i = 0; i < raw.length; i++) {
      const res = item(raw[i], `${path}[${i}]`);
      if (!res.ok) {
        return res;
      }
      out.push(res.value);
    }
    return { ok: true, value: out };
  };
}

export function vObject<Shape extends Record<string, unknown>>(shape: {
  [K in keyof Shape]: SchemaValidator<Shape[K]>;
}): SchemaValidator<Shape> {
  const keys = Object.keys(shape) as Array<keyof Shape>;
  return (raw, path) => {
    if (!isPlainObject(raw)) {
      return { ok: false, error: `${path}: expected object` };
    }
    const out = {} as Shape;
    for (const key of keys) {
      const validator = shape[key];
      const fieldPath = `${path}.${String(key)}`;
      const res = validator(raw[key as string], fieldPath);
      if (!res.ok) {
        return res;
      }
      out[key] = res.value;
    }
    return { ok: true, value: out };
  };
}

export function parseAndValidateJson<T>(
  rawText: string,
  validator: SchemaValidator<T>,
): ValidationResult<T> {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced?.[1] ?? trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    return {
      ok: false,
      error: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return validator(parsed, '$');
}
