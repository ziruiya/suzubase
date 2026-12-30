import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Perfection D8 (P-07): the product version has ONE source of truth --
// the root package.json "version" field. The API resolves it at boot:
// SUZUBASE_VERSION env wins (deployment pinning), otherwise the first
// ancestor package.json whose name is "suzubase" (the monorepo root,
// present in the production image per the Dockerfile COPY layout).
// 'unknown' is the honest fallback, never a fabricated number.
function resolveAppVersion(): string {
  const fromEnv = process.env.SUZUBASE_VERSION?.trim();
  if (fromEnv) return fromEnv;
  let dir = __dirname;
  for (let depth = 0; depth < 8; depth++) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as
        { name?: string; version?: string };
      if (parsed.name === 'suzubase' && parsed.version) return parsed.version;
    } catch { /* keep walking up */ }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'unknown';
}

export const APP_VERSION = resolveAppVersion();
