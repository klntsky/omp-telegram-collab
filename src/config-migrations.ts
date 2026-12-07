export const currentConfigVersion = 2;

/** Upgrade only the envelope; schema validation supplies new setting defaults. */
export function migrateConfig(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const document = value as Record<string, unknown>;
  if (document.version === undefined || document.version === 1)
    return { ...document, version: currentConfigVersion };
  return value;
}
