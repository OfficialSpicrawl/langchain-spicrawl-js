/**
 * JSON for the model, at most about `maxChars`. Long strings are shortened first, so lists keep
 * their items; `next_cursor` goes first, so a cut never loses it.
 */
export function jsonOutput(data: unknown, maxChars: number): string {
  let value = data;
  if (data && typeof data === "object" && "next_cursor" in data) {
    const { next_cursor, ...rest } = data as Record<string, unknown>;
    value = { next_cursor, ...rest };
  }
  let text = "";
  for (const cap of [maxChars, 4000, 1000, 200]) {
    text = JSON.stringify(value, (_key, v: unknown) =>
      typeof v === "string" && v.length > cap
        ? `${v.slice(0, cap)}[truncated]`
        : v,
    );
    if (text.length <= maxChars) return text;
  }
  return `${text.slice(0, maxChars)}\n[truncated]`;
}
