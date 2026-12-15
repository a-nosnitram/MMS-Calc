console.log("background script loaded");
import {
  type CourseworkGrade,
  scrapeCourseworkGrade,
} from "@src/scripts/scrape_cw_grades";
import {
  type ModuleAssessmentQuery,
  fetchAssessmentPatternsFromCatalogue,
} from "@src/scripts/scrape_percentages";
import { runtime, storage } from "webextension-polyfill";

const DEFAULT_ICON_PATHS = {
  32: "icon-32.png",
  128: "icon-128.png",
};

const DARK_ICON_PATHS = {
  32: "icon-white-32.png",
  128: "icon-white-128.png",
};

function setActionIconByTheme(isDark: boolean) {
  chrome.action.setIcon({
    path: isDark ? DARK_ICON_PATHS : DEFAULT_ICON_PATHS,
  });
}

// listen for messages from content scripts
runtime.onMessage.addListener(async (request: any) => {
  if (request.type === "SET_ICON_THEME") {
    setActionIconByTheme(Boolean(request.isDark));
    return { status: "success" };
  }

  if (request.type === "SCRAPE_ASSESSMENT_PATTERNS") {
    const modules = Array.isArray(request.modules)
      ? (request.modules as ModuleAssessmentQuery[])
      : [];
    try {
      const patterns = await fetchAssessmentPatternsFromCatalogue(modules);
      return { status: "success", patterns };
    } catch (error) {
      console.error("Failed to fetch assessment patterns:", error);
      return {
        status: "error",
        patterns: {},
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (request.type === "SCRAPE_CW_GRADES") {
    const cwGrades: CourseworkGrade[] = [];

    if (!request.links || request.links.length === 0) {
      return { status: "success", skipped: true };
    }

    let authError = false;

    const results = await Promise.allSettled(
      (request.links as string[]).map((link) => scrapeCourseworkGrade(link)),
    );

    results.forEach((res, idx) => {
      if (res.status === "fulfilled") {
        cwGrades.push(res.value);
      } else {
        const link = request.links[idx];
        const error = res.reason;
        console.error(`Failed to scrape coursework grade from ${link}:`, error);
        if (
          error instanceof TypeError ||
          (error instanceof Error && error.message.includes("302"))
        ) {
          authError = true;
        }
      }
    });

    await storage.local.set({
      courseworkGrades: cwGrades,
      authError,
    });
    return { status: "success" };
  }
});
