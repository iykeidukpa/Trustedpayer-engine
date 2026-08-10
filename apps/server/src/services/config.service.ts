import {
  CONFIG_BY_KEY,
  CONFIG_REGISTRY,
  ConfigView,
  DEFAULT_CONFIG,
  validateConfigValue,
} from '@trustedpayer/shared';
import { prisma, type Db } from '../db.js';

/**
 * Config is read on nearly every request, so it is cached in-process and invalidated on write.
 * The TTL bounds staleness across multiple server instances without needing a pub/sub channel.
 */
const CACHE_TTL_MS = 15_000;

let cache: { values: Record<string, unknown>; at: number } | null = null;

export async function loadConfig(db: Db = prisma, force = false): Promise<ConfigView> {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return new ConfigView(cache.values);
  const rows = await db.config.findMany();
  const values: Record<string, unknown> = {};
  for (const row of rows) values[row.key] = row.value;
  cache = { values, at: Date.now() };
  return new ConfigView(values);
}

export function invalidateConfigCache(): void {
  cache = null;
}

export async function setConfigValues(
  updates: Record<string, unknown>,
  updatedById: string | null,
  db: Db = prisma,
): Promise<{ key: string; value: unknown }[]> {
  const applied: { key: string; value: unknown }[] = [];
  for (const [key, raw] of Object.entries(updates)) {
    if (!CONFIG_BY_KEY[key]) throw new Error(`Unknown config key: ${key}`);
    const value = validateConfigValue(key, raw);
    await db.config.upsert({
      where: { key },
      create: { key, value: value as never, updatedById },
      update: { value: value as never, updatedById },
    });
    applied.push({ key, value });
  }
  invalidateConfigCache();
  return applied;
}

/** Seeds every registry default that has no row yet. Idempotent. */
export async function ensureConfigDefaults(db: Db = prisma): Promise<void> {
  const existing = new Set((await db.config.findMany({ select: { key: true } })).map((r) => r.key));
  const missing = CONFIG_REGISTRY.filter((c) => !existing.has(c.key));
  if (missing.length === 0) return;
  await db.config.createMany({
    data: missing.map((c) => ({ key: c.key, value: c.default as never })),
    skipDuplicates: true,
  });
  invalidateConfigCache();
}

/** Registry + current values, the payload behind the admin settings screen and CONFIGURATION.md. */
export async function describeConfig(db: Db = prisma) {
  const view = await loadConfig(db, true);
  const all = view.all();
  return CONFIG_REGISTRY.map((c) => ({
    key: c.key,
    type: c.type,
    group: c.group,
    effect: c.effect,
    min: c.min ?? null,
    max: c.max ?? null,
    public: c.public,
    legacyInputId: c.legacyInputId ?? null,
    default: DEFAULT_CONFIG[c.key],
    value: all[c.key],
    overridden: JSON.stringify(all[c.key]) !== JSON.stringify(DEFAULT_CONFIG[c.key]),
  }));
}
