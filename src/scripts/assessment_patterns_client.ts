import {
  type AssessmentPatternTuple,
  type ModuleAssessmentQuery,
  getModulePatternKey,
} from "@src/scripts/scrape_percentages";
import { runtime, storage } from "webextension-polyfill";

const CACHE_STORAGE_KEY = "assessmentPatternCache";
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MISS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface CachedAssessmentEntry {
  pattern: AssessmentPatternTuple | null;
  fetchedAt: number;
}

function partitionPatternCache(
  queries: ModuleAssessmentQuery[],
  cache: Record<string, CachedAssessmentEntry>,
  now: number,
  forceRefresh?: boolean,
): {
  resolved: Record<string, AssessmentPatternTuple>;
  missing: ModuleAssessmentQuery[];
} {
  const resolved: Record<string, AssessmentPatternTuple> = {};
  const missing: ModuleAssessmentQuery[] = [];
  const seenKeys = new Set<string>();

  for (const q of queries) {
    const code = q.moduleCode.trim().toUpperCase();
    if (!code || code === "???") {
      continue;
    }
    const key = getModulePatternKey(code, q.academicYear, q.semester);
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);

    const cached = cache[key];
    if (!forceRefresh && cached) {
      if (
        Array.isArray(cached.pattern) &&
        cached.pattern.length === 2 &&
        now - cached.fetchedAt < CACHE_TTL_MS
      ) {
        resolved[key] = cached.pattern;
        continue;
      }
      if (cached.pattern === null && now - cached.fetchedAt < MISS_CACHE_TTL_MS) {
        continue;
      }
    }

    missing.push({
      moduleCode: code,
      academicYear: q.academicYear,
      semester: q.semester,
    });
  }

  return { resolved, missing };
}

export async function getCachedAssessmentPatterns(
  queries: ModuleAssessmentQuery[],
): Promise<{
  resolved: Record<string, AssessmentPatternTuple>;
  missing: ModuleAssessmentQuery[];
}> {
  const stored = await storage.local.get(CACHE_STORAGE_KEY);
  const cache: Record<string, CachedAssessmentEntry> =
    (stored[CACHE_STORAGE_KEY] as Record<string, CachedAssessmentEntry>) ?? {};
  return partitionPatternCache(queries, cache, Date.now(), false);
}

export async function scrapeModuleAssessmentPatternsBatch(
  queries: ModuleAssessmentQuery[],
  options?: { forceRefresh?: boolean },
): Promise<Record<string, AssessmentPatternTuple>> {
  const now = Date.now();
  const stored = await storage.local.get(CACHE_STORAGE_KEY);
  const cache: Record<string, CachedAssessmentEntry> =
    (stored[CACHE_STORAGE_KEY] as Record<string, CachedAssessmentEntry>) ?? {};

  const { resolved, missing } = partitionPatternCache(
    queries,
    cache,
    now,
    options?.forceRefresh,
  );

  if (missing.length > 0) {
    const resp = (await runtime.sendMessage({
      type: "SCRAPE_ASSESSMENT_PATTERNS",
      modules: missing,
    })) as
      | { patterns?: Record<string, AssessmentPatternTuple>; error?: string }
      | undefined;

    if (resp?.error) {
      console.warn("Background assessment pattern error:", resp.error);
    }

    if (resp && !resp.error) {
      const fetched = resp.patterns ?? {};
      for (const q of missing) {
        const key = getModulePatternKey(
          q.moduleCode,
          q.academicYear,
          q.semester,
        );
        const pattern = fetched[key] ?? null;
        if (pattern) {
          resolved[key] = pattern;
        }
        cache[key] = { pattern, fetchedAt: now };
      }
      await storage.local.set({ [CACHE_STORAGE_KEY]: cache });
    }
  }

  return resolved;
}
