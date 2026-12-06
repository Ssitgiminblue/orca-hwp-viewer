/** Canonical lookup key for a font family or alias. */
export function normalizeKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '');
}
