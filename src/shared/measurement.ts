export const MAX_PHASE_SAMPLES = 20;

export function parsePhaseRunIds(text: string, spacing: "strict" | "trim"): number[] | null {
  const fields = text.split(",", MAX_PHASE_SAMPLES + 1);
  if (fields.length > MAX_PHASE_SAMPLES) return null;
  const ids: number[] = [];
  for (const field of fields) {
    const id = spacing === "trim" ? field.trim() : field;
    if (!/^[1-9]\d*$/.test(id)) return null;
    ids.push(Number(id));
  }
  return ids;
}
