import { createHash } from "crypto";

/**
 * Preview-then-confirm for writes, with no server-side state.
 *
 * A write tool called without `confirm_id` only previews. The preview's
 * confirm_id is a hash of the planned change AND the current values it starts
 * from. Applying recomputes the hash against a fresh export: if the arguments
 * differ, or ProjectionLab changed since the preview (an edit in the app, a
 * plan saved elsewhere), the hash no longer matches and nothing is written.
 * Because it is stateless it also works across separate CLI processes.
 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 16);
}

export function confirmIdFor(operation: string, planned: unknown): string {
  return `${operation.slice(0, 3)}-${fingerprint({ operation, planned })}`;
}

export const PREVIEW_NEXT_STEP =
  "Nothing was written. Show the user this preview. If they approve, call the same tool again " +
  "with the same arguments plus this confirm_id.";

export const STALE_CONFIRM =
  "This confirm_id no longer matches: either the arguments differ from the preview, or ProjectionLab " +
  "changed since it was taken. Nothing was written. Preview again.";
