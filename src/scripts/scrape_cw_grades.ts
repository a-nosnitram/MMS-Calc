/*
    scrape coursework grades from module page
    needs to fetch in the background while user is on
    user is on: https://mysaint.st-andrews.ac.uk/uPortal/f/my-courses/normal/render.uP (MySaint/My Courses page)
    then we fetch "https://mms.st-andrews.ac.uk/mms/module/{year}/{semester}/&{module}/&{module}+Coursework/"
    for each module, extract the coursework grade and store it in local storage
*/

export interface CourseworkItem {
  name: string;
  weight: number;
  grade: number | null;
}

export interface CourseworkGrade {
  module: string;
  grade: number | null;
  academicYear: string;
  semester?: string;
  bankedGrade?: number;
  gradedWeight?: number;
  totalWeight?: number;
  gradedRatio?: number;
  isPartial?: boolean;
  items?: CourseworkItem[];
}

export interface CourseworkParseResult {
  runningAverage: number | null;
  bankedGrade?: number;
  gradedWeight?: number;
  totalWeight?: number;
  gradedRatio?: number;
  isPartial?: boolean;
  items?: CourseworkItem[];
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

// content script for when user is on https://mysaint.st-andrews.ac.uk/uPortal/f/my-courses/normal/render.uP
export function scrapeCourseworkLinksFromMySaint(doc: Document): string[] {
  return Array.from(
    doc.querySelectorAll('a.list-group-item[data-type="coursework"]'),
  )
    .filter((anchor) => {
      if (!(anchor instanceof HTMLAnchorElement)) {
        return false;
      }

      const href = anchor.href;
      const decodedHref = decodeURIComponent(href).toLowerCase();
      const label = (anchor.textContent ?? "").toLowerCase();

      /*
        for some godforsaken reason MySaint classifies Quizzes
        and Stacs Checks as a 'coursework' data-type... those
        break the parsing, so we need to filter them out
      */
      const isModuleLink = href.includes("mms.st-andrews.ac.uk/mms/module/");
      const isQuizLink = /\bquiz(?:zes)?\b/i.test(decodedHref);
      const isQuizLabel = /\bquiz(?:zes)?\b/i.test(label);
      const isStacsCheckLink = /\bstacs\s*check\b/i.test(decodedHref);
      const isExercise = /\bexercises?\b/i.test(decodedHref);

      return (
        isModuleLink &&
        !isQuizLink &&
        !isQuizLabel &&
        !isStacsCheckLink &&
        !isExercise
      );
    })
    .map((anchor) => (anchor as HTMLAnchorElement).href);
}

// returns the text content of the coursework page given its URL
async function fetchCourseworkPage(url: string): Promise<string> {
  const resp = await fetch(url, { credentials: "include" });
  if (!resp.ok) {
    throw new Error(
      `Failed to fetch coursework page: ${resp.status} ${resp.statusText}`,
    );
  }
  if (
    resp.url &&
    (resp.url.includes("login.st-andrews.ac.uk") ||
      resp.url.includes("/idp/"))
  ) {
    throw new TypeError("Redirected to SSO login");
  }
  const html = await resp.text();
  if (
    /<input[^>]+name=["']j_username["']/i.test(html) ||
    /SAMLRequest/i.test(html)
  ) {
    throw new TypeError("Received SSO login page instead of MMS content");
  }
  return html;
}

function parseRunningAverageText(
  html: string,
): { value: number; isPercent: boolean } | null {
  const plainText = stripHtmlTags(html);
  const match = plainText.match(
    /running\s*average\s*[:=]?\s*(\d{1,3}(?:\.\d+)?)\s*(%?)/i,
  );
  if (!match) {
    return null;
  }
  return {
    value: Number.parseFloat(match[1]),
    isPercent: match[2] === "%",
  };
}

function parseMarkCell(cellText: string): number | null {
  const cleaned = cellText.trim();
  if (!cleaned) {
    return null;
  }
  // Exclude percentages and dates (e.g. 2026-11-15, 12/11/2026).
  if (
    cleaned.includes("%") ||
    /\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(cleaned) ||
    /\d{1,2}\/\d{1,2}\/\d{2,4}/.test(cleaned)
  ) {
    return null;
  }
  const match = cleaned.match(
    /^(?:(?:grade|mark)\s*[:=]?\s*)?(\d{1,2}(?:\.\d+)?)(?:\s*\/\s*20(?:\.0+)?)?(?:\s*(?:\*|\([^)]*\)))?$/i,
  );
  if (!match) {
    return null;
  }
  const num = Number.parseFloat(match[1]);
  if (!Number.isFinite(num) || num < 0 || num > 20) {
    return null;
  }
  return num;
}

function parseWeightCell(
  cellText: string,
): { value: number; hasPercent: boolean } | null {
  const cleaned = cellText.trim();
  if (!cleaned) {
    return null;
  }
  const percentMatch = cleaned.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
  const plainMatch = percentMatch ?? cleaned.match(/^(\d{1,3}(?:\.\d+)?)$/);
  if (!plainMatch) {
    return null;
  }
  const num = Number.parseFloat(plainMatch[1]);
  if (!Number.isFinite(num) || num <= 0 || num > 100) {
    return null;
  }
  return { value: num, hasPercent: Boolean(percentMatch) };
}

function parseCourseworkTable(html: string): CourseworkItem[] | null {
  const tableMatches = html.match(/<table\b[\s\S]*?<\/table>/gi);
  if (!tableMatches) {
    return null;
  }

  let bestItems: CourseworkItem[] | null = null;

  for (const tableHtml of tableMatches) {
    const rowMatches = tableHtml.match(/<tr\b[\s\S]*?<\/tr>/gi);
    if (!rowMatches || rowMatches.length < 2) {
      continue;
    }

    let weightCol = -1;
    let gradeCol = -1;
    let nameCol = -1;
    let headerRowIdx = -1;

    for (let rIdx = 0; rIdx < rowMatches.length; rIdx++) {
      const rowHtml = rowMatches[rIdx];
      const thMatches = rowHtml.match(/<th\b[\s\S]*?<\/th>/gi);
      if (!thMatches || thMatches.length < 2) {
        continue;
      }

      const headers = thMatches.map((cell) => stripHtmlTags(cell).toLowerCase());
      const wIdx = headers.findIndex(
        (h) => /\b(weight(?:ing)?|worth|share)\b/.test(h) || h === "%",
      );
      const gIdx = headers.findIndex((h) =>
        /\b(grade|mark|score|result)\b/.test(h),
      );
      if (wIdx !== -1 && gIdx !== -1) {
        weightCol = wIdx;
        gradeCol = gIdx;
        nameCol = headers.findIndex(
          (h, idx) =>
            idx !== wIdx &&
            idx !== gIdx &&
            /\b(name|title|assignment|assessment|component|coursework|item)\b/.test(
              h,
            ),
        );
        if (nameCol === -1) {
          nameCol = headers.findIndex((_, idx) => idx !== wIdx && idx !== gIdx);
        }
        headerRowIdx = rIdx;
        break;
      }
    }

    if (headerRowIdx === -1 || weightCol === -1 || gradeCol === -1) {
      continue;
    }

    const rawRows: {
      name: string;
      weight: number;
      hasPercent: boolean;
      grade: number | null;
    }[] = [];

    for (let rIdx = headerRowIdx + 1; rIdx < rowMatches.length; rIdx++) {
      const rowHtml = rowMatches[rIdx];
      if (/<th\b/i.test(rowHtml) && !/<td\b/i.test(rowHtml)) {
        continue;
      }
      const cellMatches = rowHtml.match(/<t[dh]\b[\s\S]*?<\/t[dh]>/gi);
      if (!cellMatches || cellMatches.length <= Math.max(weightCol, gradeCol)) {
        continue;
      }

      const cells = cellMatches.map((c) => stripHtmlTags(c));
      const nameText =
        nameCol >= 0 && nameCol < cells.length
          ? cells[nameCol]
          : `Item ${rawRows.length + 1}`;
      const rowSummaryCheck = `${nameText} ${cells[0] ?? ""}`.toLowerCase();
      if (
        /^(total|running\s*average|overall|coursework\s*total|weighted\s*average)\b/i.test(
          rowSummaryCheck.trim(),
        )
      ) {
        continue;
      }

      const parsedWeight = parseWeightCell(cells[weightCol]);
      if (!parsedWeight) {
        continue;
      }

      const parsedGrade = parseMarkCell(cells[gradeCol]);
      rawRows.push({
        name: nameText || `Item ${rawRows.length + 1}`,
        weight: parsedWeight.value,
        hasPercent: parsedWeight.hasPercent,
        grade: parsedGrade,
      });
    }

    if (rawRows.length === 0) {
      continue;
    }

    // Normalize fractional weights (e.g. 0.4, 0.6 -> 40, 60) if none used % and all <= 1.
    const anyPercent = rawRows.some((r) => r.hasPercent);
    const allFractional = rawRows.every((r) => r.weight <= 1);
    const items: CourseworkItem[] = rawRows.map((r) => ({
      name: r.name,
      weight: !anyPercent && allFractional ? Number((r.weight * 100).toFixed(2)) : r.weight,
      grade: r.grade,
    }));

    if (!bestItems || items.length > bestItems.length) {
      bestItems = items;
    }
  }

  return bestItems;
}

export function parseCourseworkDetails(html: string): CourseworkParseResult {
  const runningAvgMatch = parseRunningAverageText(html);
  const items = parseCourseworkTable(html);

  let totalWeight: number | undefined;
  let gradedWeight: number | undefined;
  let gradedRatio: number | undefined;
  let bankedGrade: number | undefined;
  let computedRunningAvg: number | null = null;
  let isPartial: boolean | undefined;

  if (items && items.length > 0) {
    totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
    const gradedItems = items.filter(
      (item): item is CourseworkItem & { grade: number } => item.grade !== null,
    );
    gradedWeight = gradedItems.reduce((sum, item) => sum + item.weight, 0);

    if (totalWeight > 0) {
      gradedRatio = Math.min(1, Math.max(0, gradedWeight / totalWeight));
      isPartial = gradedWeight < totalWeight - 0.5;
      const weightedPoints = gradedItems.reduce(
        (sum, item) => sum + item.grade * item.weight,
        0,
      );
      bankedGrade = Number((weightedPoints / totalWeight).toFixed(2));
      if (gradedWeight > 0) {
        computedRunningAvg = Number((weightedPoints / gradedWeight).toFixed(2));
      }
    }
  }

  let runningAverage: number | null = null;
  if (runningAvgMatch && !runningAvgMatch.isPercent) {
    runningAverage = runningAvgMatch.value;
  } else if (computedRunningAvg !== null) {
    runningAverage = computedRunningAvg;
  }

  // If MMS reports a running average but table mark cells didn't parse (gradedWeight === 0),
  // do not report a misleading 0% graded state.
  if (runningAverage !== null && (gradedWeight === undefined || gradedWeight === 0)) {
    return {
      runningAverage,
    };
  }

  return {
    runningAverage,
    bankedGrade,
    gradedWeight:
      gradedWeight !== undefined ? Number(gradedWeight.toFixed(2)) : undefined,
    totalWeight:
      totalWeight !== undefined ? Number(totalWeight.toFixed(2)) : undefined,
    gradedRatio,
    isPartial,
    items: items ?? undefined,
  };
}

export function parseCourseworkGradeFromText(html: string): number {
  const runningAvgMatch = parseRunningAverageText(html);
  if (!runningAvgMatch) {
    const details = parseCourseworkDetails(html);
    if (details.runningAverage !== null) {
      return details.runningAverage;
    }
    throw new Error("Failed to parse coursework grade from text", {
      cause: html,
    });
  }
  if (runningAvgMatch.isPercent) {
    throw new Error(
      "Failed to parse coursework grade from text because it's % and we don't calculate them yet",
    );
  }
  return runningAvgMatch.value;
}

export async function scrapeCourseworkGrade(
  url: string,
): Promise<CourseworkGrade> {
  const html = await fetchCourseworkPage(url);
  // https://mms.st-andrews.ac.uk/mms/module/2025_6/S2/CS3052/CS3052+Coursework/
  const moduleUrlMatch = url.match(
    /mms\.st-andrews\.ac\.uk\/mms\/module\/(\d{4})_(\d+)\/([^/]+)\/([^/]+)\//i,
  );
  if (!moduleUrlMatch) {
    throw new Error(`Failed to extract module code/year from URL: ${url}`);
  }
  const academicYear = `${moduleUrlMatch[1]}/${moduleUrlMatch[2]}`;
  const semRaw = decodeURIComponent(moduleUrlMatch[3]).toUpperCase();
  const semesterMatch = semRaw.match(/S(\d+)/i);
  const semester = semesterMatch ? semesterMatch[1] : undefined;
  const moduleCode = decodeURIComponent(moduleUrlMatch[4]).toUpperCase();

  const details = parseCourseworkDetails(html);
  return {
    module: moduleCode,
    grade: details.runningAverage,
    academicYear,
    semester,
    bankedGrade: details.bankedGrade,
    gradedWeight: details.gradedWeight,
    totalWeight: details.totalWeight,
    gradedRatio: details.gradedRatio,
    isPartial: details.isPartial,
    items: details.items,
  };
}
