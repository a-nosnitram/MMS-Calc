// Pure St Andrews module assessment pattern parser & fetcher (no webextension-polyfill import).
export interface ModuleAssessmentQuery {
  moduleCode: string;
  academicYear?: string;
  semester?: string;
}

export type AssessmentPatternTuple = [exam: number, coursework: number];

export function getModulePatternKey(
  moduleCode: string,
  academicYear?: string,
  semester?: string,
): string {
  return `${moduleCode.trim().toUpperCase()}::${academicYear ?? ""}::${semester ?? ""}`;
}

function extractPercentageByLabel(
  text: string,
  labelPattern: string,
): number | null {
  const patterns = [
    new RegExp(
      `${labelPattern}\\s*[:=\\-]?\\s*\\(?\\s*(\\d{1,3})\\s*%\\s*\\)?`,
      "i",
    ),
    new RegExp(`\\(?\\s*(\\d{1,3})\\s*%\\s*\\)?\\s*${labelPattern}`, "i"),
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) {
      continue;
    }

    const percentage = Number.parseInt(match[1], 10);
    if (Number.isFinite(percentage) && percentage >= 0 && percentage <= 100) {
      return percentage;
    }
  }

  return null;
}

export function parseAssessmentPatternText(
  assessmentText: string,
): AssessmentPatternTuple | null {
  const normalized = assessmentText.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }

  // Handle "100% continuous: 40% mid-term..." before sub-component percentages.
  if (
    /\b100\s*%\s*(?:continuous(?:\s+assessment)?|coursework|dissertation)\b/i.test(
      normalized,
    ) ||
    /\b(?:continuous(?:\s+assessment)?|coursework|dissertation)\s*[:=\-]?\s*100\s*%/i.test(
      normalized,
    )
  ) {
    return [0, 100];
  }

  const examPercentage = extractPercentageByLabel(
    normalized,
    "exam(?:ination)?",
  );
  const courseworkPercentage = extractPercentageByLabel(
    normalized,
    "(?:coursework|continuous(?:\\s+assessment)?|dissertation)",
  );

  if (examPercentage !== null && courseworkPercentage !== null) {
    return [examPercentage, courseworkPercentage];
  }
  if (examPercentage !== null) {
    return [examPercentage, Math.max(0, 100 - examPercentage)];
  }
  if (courseworkPercentage !== null) {
    return [Math.max(0, 100 - courseworkPercentage), courseworkPercentage];
  }

  return null;
}

interface FunnelbackResult {
  listMetadata?: {
    modulecode?: string[];
    ayrs?: string[];
    semester?: string[];
    assessment?: string[];
  };
}

function pickBestFunnelbackMatch(
  results: FunnelbackResult[],
  query: ModuleAssessmentQuery,
): AssessmentPatternTuple | null {
  const targetCode = query.moduleCode.trim().toUpperCase();
  const candidates = results.filter((res) =>
    res.listMetadata?.modulecode?.some(
      (code) => code.trim().toUpperCase() === targetCode,
    ),
  );

  if (candidates.length === 0) {
    return null;
  }

  let bestScore = -1;
  let bestPattern: AssessmentPatternTuple | null = null;

  for (const candidate of candidates) {
    const md = candidate.listMetadata;
    const assessmentText = md?.assessment?.[0];
    if (!assessmentText) {
      continue;
    }

    const parsed = parseAssessmentPatternText(assessmentText);
    if (!parsed) {
      continue;
    }

    let score = 1;
    if (
      query.academicYear &&
      md?.ayrs?.some((yr) => yr.trim() === query.academicYear?.trim())
    ) {
      score += 4;
    }

    const semValues = md?.semester ?? [];
    if (
      query.semester &&
      semValues.some((s) =>
        new RegExp(`\\b${query.semester}\\b`, "i").test(s),
      )
    ) {
      score += 2;
    } else if (
      semValues.some((s) => /\bsemester\s*[12]\b/i.test(s))
    ) {
      score += 1;
    }

    if (score > bestScore) {
      bestScore = score;
      bestPattern = parsed;
    }
  }

  return bestPattern;
}

async function fetchFunnelbackResults(
  searchQuery: string,
  numRanks = 50,
): Promise<{ ok: boolean; status: number; results: FunnelbackResult[] }> {
  const params = new URLSearchParams({
    query: searchQuery,
    collection: "standrews~sp-module-catalogue",
    profile: "_default",
    num_ranks: String(numRanks),
  });
  const url = `https://standrews-search.funnelback.squiz.cloud/s/search.json?${params.toString()}`;
  const resp = await fetch(url);
  if (!resp.ok) {
    return { ok: false, status: resp.status, results: [] };
  }
  const data = (await resp.json()) as {
    response?: { resultPacket?: { results?: FunnelbackResult[] } };
  };
  return {
    ok: true,
    status: resp.status,
    results: data?.response?.resultPacket?.results ?? [],
  };
}

function extractAssessmentFromCatalogueHtml(html: string): string | null {
  const sectionMatch = html.match(
    /<h2[^>]*\bid=["']assessment["'][^>]*>[\s\S]*?<\/h2>([\s\S]{0,1200})/i,
  );
  if (!sectionMatch) {
    return null;
  }
  const pMatch = sectionMatch[1].match(/<p[^>]*>([\s\S]*?)<\/p>/i);
  if (!pMatch) {
    return null;
  }
  return pMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

async function fetchFromCatalogueHtmlFallback(
  query: ModuleAssessmentQuery,
): Promise<AssessmentPatternTuple | null> {
  const attempts: URLSearchParams[] = [];
  const semesters = query.semester ? [query.semester] : ["1", "2", ""];

  for (const sem of semesters) {
    const params = new URLSearchParams({
      meta_modulecode: query.moduleCode.trim().toUpperCase(),
    });
    if (query.academicYear) {
      params.set("meta_ayrs_sand", query.academicYear);
    }
    if (sem) {
      params.set("meta_semester_sand", sem);
    }
    attempts.push(params);
  }

  // Fallback without academic year in case catalogue only hosts the current year.
  if (query.academicYear) {
    for (const sem of semesters) {
      const params = new URLSearchParams({
        meta_modulecode: query.moduleCode.trim().toUpperCase(),
      });
      if (sem) {
        params.set("meta_semester_sand", sem);
      }
      attempts.push(params);
    }
  }

  for (const params of attempts) {
    try {
      const url = `https://www.st-andrews.ac.uk/subjects/modules/catalogue/?${params.toString()}`;
      const resp = await fetch(url);
      if (!resp.ok) {
        continue;
      }
      const html = await resp.text();
      const text = extractAssessmentFromCatalogueHtml(html);
      if (!text) {
        continue;
      }
      const parsed = parseAssessmentPatternText(text);
      if (parsed) {
        return parsed;
      }
    } catch {
      // Try next fallback attempt.
    }
  }

  return null;
}

/**
 * Executed in the extension background script (has host_permissions, no CORS proxy needed).
 * Batches module queries into one Funnelback search request, falling back only for misses.
 */
export async function fetchAssessmentPatternsFromCatalogue(
  queries: ModuleAssessmentQuery[],
): Promise<Record<string, AssessmentPatternTuple>> {
  const resultsMap: Record<string, AssessmentPatternTuple> = {};
  const validQueries = queries.filter(
    (q) => q.moduleCode && q.moduleCode.trim() && q.moduleCode.trim() !== "???",
  );
  if (validQueries.length === 0) {
    return resultsMap;
  }

  const uniqueCodes = Array.from(
    new Set(validQueries.map((q) => q.moduleCode.trim().toUpperCase())),
  );

  let funnelbackRateLimited = false;
  try {
    const batchQuery =
      uniqueCodes.length === 1
        ? uniqueCodes[0]
        : `[${uniqueCodes.join(" ")}]`;
    const batchResp = await fetchFunnelbackResults(batchQuery, 50);
    if (batchResp.status === 429) {
      funnelbackRateLimited = true;
    } else if (batchResp.ok) {
      for (const query of validQueries) {
        const key = getModulePatternKey(
          query.moduleCode,
          query.academicYear,
          query.semester,
        );
        const matched = pickBestFunnelbackMatch(batchResp.results, query);
        if (matched) {
          resultsMap[key] = matched;
        }
      }
    }
  } catch (err) {
    console.warn("Batch Funnelback assessment lookup failed:", err);
  }

  // Fallback for any queries not resolved by the batch call.
  const unresolved = validQueries.filter((q) => {
    const key = getModulePatternKey(q.moduleCode, q.academicYear, q.semester);
    return !resultsMap[key];
  });

  for (const query of unresolved) {
    const key = getModulePatternKey(
      query.moduleCode,
      query.academicYear,
      query.semester,
    );

    if (!funnelbackRateLimited && uniqueCodes.length > 1) {
      try {
        const singleResp = await fetchFunnelbackResults(
          query.moduleCode.trim().toUpperCase(),
          20,
        );
        if (singleResp.status === 429) {
          funnelbackRateLimited = true;
        } else if (singleResp.ok) {
          const matched = pickBestFunnelbackMatch(singleResp.results, query);
          if (matched) {
            resultsMap[key] = matched;
            continue;
          }
        }
      } catch {
        // Fall through to catalogue HTML fallback.
      }
    }

    const htmlPattern = await fetchFromCatalogueHtmlFallback(query);
    if (htmlPattern) {
      resultsMap[key] = htmlPattern;
    }
  }

  return resultsMap;
}
