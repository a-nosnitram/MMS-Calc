import {
  type AssessmentPatternTuple,
  type ModuleAssessmentQuery,
  getModulePatternKey,
} from "@src/scripts/scrape_percentages";
import { runtime, storage } from "webextension-polyfill";

const CACHE_STORAGE_KEY = "assessmentPatternCache";
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface CachedAssessmentEntry {
  pattern: AssessmentPatternTuple;
  fetchedAt: number;
}

export async function scrapeModuleAssessmentPatternsBatch(
  queries: ModuleAssessmentQuery[],
  options?: { forceRefresh?: boolean },
): Promise<Record<string, AssessmentPatternTuple>> {
  const now = Date.now();
  const stored = await storage.local.get(CACHE_STORAGE_KEY);
  const cache: Record<string, CachedAssessmentEntry> =
    (stored[CACHE_STORAGE_KEY] as Record<string, CachedAssessmentEntry>) ?? {};

  const resolved: Record<string, AssessmentPatternTuple> = {};
  const missing: ModuleAssessmentQuery[] = [];

  for (const q of queries) {
    const code = q.moduleCode.trim().toUpperCase();
    if (!code || code === "???") {
      continue;
    }
    const key = getModulePatternKey(code, q.academicYear, q.semester);
    const cached = cache[key];
    if (
      !options?.forceRefresh &&
      cached &&
      Array.isArray(cached.pattern) &&
      cached.pattern.length === 2 &&
      now - cached.fetchedAt < CACHE_TTL_MS
    ) {
      resolved[key] = cached.pattern;
    } else {
      missing.push({
        moduleCode: code,
        academicYear: q.academicYear,
        semester: q.semester,
      });
    }
  }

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

    const fetched = resp?.patterns ?? {};
    let cacheUpdated = false;
    for (const [key, pattern] of Object.entries(fetched)) {
      resolved[key] = pattern;
      cache[key] = { pattern, fetchedAt: now };
      cacheUpdated = true;
    }
    if (cacheUpdated) {
      await storage.local.set({ [CACHE_STORAGE_KEY]: cache });
    }
  }

  return resolved;
}
