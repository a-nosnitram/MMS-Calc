// src/components/GradesTable.tsx

import { Input } from "@base-ui/react";
import { Button } from "@src/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@src/components/ui/table";
import {
  getCachedAssessmentPatterns,
  scrapeModuleAssessmentPatternsBatch,
} from "@src/scripts/assessment_patterns_client";
import type { CourseworkItem } from "@src/scripts/scrape_cw_grades";
import { getModulePatternKey } from "@src/scripts/scrape_percentages";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Info,
  Lock,
  Plus,
  RotateCw,
  Trash2,
  Unlock,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { permissions, storage } from "webextension-polyfill";

export const FIRST_CLASS_GRADE = 16.5;
export const TWO_ONE_GRADE = 13.5;

const CUSTOM_CW_WEIGHTS_KEY = "customCwWeights";

export type CwMode = "pace" | "banked";

interface StoredCwWeight {
  cwPercent: string;
  locked: boolean;
}

export interface GradeRow {
  id: number;
  module: string;
  academicYear?: string;
  semester?: string;
  cwAvg: string;
  cwAvgEdited?: boolean;
  runningCwAvg: number | null;
  bankedCwAvg?: number;
  gradedWeight?: number;
  totalWeight?: number;
  gradedRatio?: number;
  isPartial?: boolean;
  items?: CourseworkItem[];
  hypotheticalMarks?: Record<number, string>;
  totalGrade: string;
  cwPercent: string;
  cwPercentLocked?: boolean;
  isCustom?: boolean;
}

const getModuleYearKey = (module: string, academicYear?: string): string =>
  `${module.trim().toUpperCase()}::${academicYear ?? ""}`;

function parseNumber(val: string | number | undefined): number {
  if (typeof val === "number") {
    return val;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) {
      return Number.NaN;
    }
    return Number.parseFloat(trimmed);
  }
  return Number.NaN;
}

export function calculateNeededExam(
  targetModuleGrade: number,
  cwAvg: number,
  cwPercent: number,
): number | null {
  const cwWeight = cwPercent / 100;
  const exWeight = 1 - cwWeight;
  if (exWeight <= 0) {
    return null;
  }
  return (targetModuleGrade - cwAvg * cwWeight) / exWeight;
}

export function calculateActualExam(
  totalGrade: number,
  cwAvg: number,
  cwPercent: number,
): number | null {
  const cwWeight = cwPercent / 100;
  const exWeight = 1 - cwWeight;
  if (exWeight <= 0) {
    return null;
  }
  return (totalGrade - cwAvg * cwWeight) / exWeight;
}

function getBandLabel(grade: number): string {
  if (grade >= 16.5) return "1st";
  if (grade >= 13.5) return "2:1";
  if (grade >= 10.5) return "2:2";
  if (grade >= 7.0) return "3rd";
  return "Fail";
}

function TargetReadout({
  tier,
  needed,
}: {
  tier: "1st" | "2:1";
  needed: number;
}) {
  const rounded = Number(needed.toFixed(1));
  const isSecured = rounded <= 0;
  const isImpossible = rounded > 20;

  const displayValue = isSecured
    ? "Secured"
    : isImpossible
      ? ">20"
      : rounded.toFixed(1);

  const title = isSecured
    ? `Already secured ${tier} even with 0 on the exam (${rounded.toFixed(1)})`
    : isImpossible
      ? `Requires ${rounded.toFixed(1)} / 20 on the exam to reach ${tier}`
      : `Need ${rounded.toFixed(1)} / 20 on the exam for ${tier}`;

  return (
    <span
      title={title}
      className={`inline-flex items-baseline gap-1.5 rounded-md border border-black/12 bg-white/55 px-2.5 py-1 text-[14px] leading-tight tabular-nums ${
        isImpossible ? "text-foreground/45" : "text-foreground"
      }`}
    >
      <span className="text-[12px] font-medium text-foreground/55">{tier}</span>
      <span className="font-semibold">{displayValue}</span>
    </span>
  );
}

function getEffectiveScrapedCw(
  row: Pick<GradeRow, "runningCwAvg" | "bankedCwAvg">,
  mode: CwMode,
): string {
  if (mode === "banked" && row.bankedCwAvg !== undefined) {
    return String(row.bankedCwAvg);
  }
  if (row.runningCwAvg !== null && !Number.isNaN(row.runningCwAvg)) {
    return String(row.runningCwAvg);
  }
  return "";
}

async function saveWeightOverride(
  row: Pick<GradeRow, "module" | "academicYear" | "semester">,
  entry: StoredCwWeight | null,
) {
  const code = row.module.trim().toUpperCase();
  if (!code || code === "???") {
    return;
  }
  const key = getModulePatternKey(code, row.academicYear, row.semester);
  const stored = await storage.local.get(CUSTOM_CW_WEIGHTS_KEY);
  const map: Record<string, StoredCwWeight> =
    (stored[CUSTOM_CW_WEIGHTS_KEY] as Record<string, StoredCwWeight>) ?? {};

  if (entry === null) {
    delete map[key];
  } else {
    map[key] = entry;
  }
  await storage.local.set({ [CUSTOM_CW_WEIGHTS_KEY]: map });
}

export function GradesTable() {
  const [isLoading, setIsLoading] = useState(false);
  const [cwMode, setCwMode] = useState<CwMode>("pace");
  const [showEmptyModules, setShowEmptyModules] = useState(false);
  const [rows, setRows] = useState<GradeRow[]>([]);
  const [expandedRowIds, setExpandedRowIds] = useState<Record<number, boolean>>(
    {},
  );
  const nextIdRef = useRef(1);
  const loadSeqRef = useRef(0);

  const loadFromStorageAndPatterns = useCallback(
    async (options?: { forceRefreshPatterns?: boolean }) => {
      const seq = ++loadSeqRef.current;
      const result = await storage.local.get([
        "courseworkGrades",
        "overallModuleGrades",
        CUSTOM_CW_WEIGHTS_KEY,
      ]);
      if (seq !== loadSeqRef.current) {
        return;
      }

      const grades = Array.isArray(result.courseworkGrades)
        ? result.courseworkGrades
        : [];
      const overallGrades = Array.isArray(result.overallModuleGrades)
        ? result.overallModuleGrades
        : [];
      const customWeights =
        (result[CUSTOM_CW_WEIGHTS_KEY] as Record<string, StoredCwWeight>) ?? {};

      const overallGradeMap = new Map<string, number>();
      overallGrades.forEach((og: any) => {
        if (og.module && typeof og.grade === "number") {
          const academicYear =
            typeof og.academicYear === "string" ? og.academicYear : undefined;
          overallGradeMap.set(
            getModuleYearKey(og.module, academicYear),
            og.grade,
          );
          overallGradeMap.set(getModuleYearKey(og.module), og.grade);
        }
      });

      if (grades.length === 0) {
        setRows([]);
        return;
      }

      const queries = grades
        .map((g: any) => ({
          moduleCode: String(g.module || "???").toUpperCase(),
          academicYear:
            typeof g.academicYear === "string" ? g.academicYear : undefined,
          semester: typeof g.semester === "string" ? g.semester : undefined,
        }))
        .filter((q) => {
          if (!q.moduleCode || q.moduleCode === "???") {
            return false;
          }
          const key = getModulePatternKey(
            q.moduleCode,
            q.academicYear,
            q.semester,
          );
          return !customWeights[key]?.locked;
        });

      const buildRows = (
        patternsMap: Record<string, [number, number]>,
      ): GradeRow[] =>
        grades.map((g: any) => {
          const moduleCode = String(g.module || "???").toUpperCase();
          const academicYear =
            typeof g.academicYear === "string" ? g.academicYear : undefined;
          const semester =
            typeof g.semester === "string" ? g.semester : undefined;
          const patternKey = getModulePatternKey(
            moduleCode,
            academicYear,
            semester,
          );

          const savedOverride = customWeights[patternKey];
          const pattern = patternsMap[patternKey];
          const cwPercent = savedOverride
            ? savedOverride.cwPercent
            : pattern !== undefined
              ? String(pattern[1])
              : "";
          const cwPercentLocked = Boolean(savedOverride?.locked);

          const overallGrade =
            overallGradeMap.get(getModuleYearKey(moduleCode, academicYear)) ??
            overallGradeMap.get(getModuleYearKey(moduleCode));

          const runningCwAvg =
            typeof g.grade === "number" && !Number.isNaN(g.grade)
              ? g.grade
              : null;
          const bankedCwAvg =
            typeof g.bankedGrade === "number" && !Number.isNaN(g.bankedGrade)
              ? g.bankedGrade
              : undefined;

          const initialCw = getEffectiveScrapedCw(
            { runningCwAvg, bankedCwAvg },
            cwMode,
          );

          return {
            id: nextIdRef.current++,
            module: moduleCode,
            academicYear,
            semester,
            cwAvg: initialCw,
            cwAvgEdited: false,
            runningCwAvg,
            bankedCwAvg,
            gradedWeight:
              typeof g.gradedWeight === "number" ? g.gradedWeight : undefined,
            totalWeight:
              typeof g.totalWeight === "number" ? g.totalWeight : undefined,
            gradedRatio:
              typeof g.gradedRatio === "number" ? g.gradedRatio : undefined,
            isPartial:
              typeof g.isPartial === "boolean" ? g.isPartial : undefined,
            items: Array.isArray(g.items) ? g.items : undefined,
            totalGrade: overallGrade !== undefined ? String(overallGrade) : "",
            cwPercent,
            cwPercentLocked,
          };
        });

      if (!options?.forceRefreshPatterns) {
        const { resolved: cachedPatterns, missing } =
          await getCachedAssessmentPatterns(queries);
        if (seq !== loadSeqRef.current) {
          return;
        }

        setRows(buildRows(cachedPatterns));
        if (missing.length === 0) {
          return;
        }

        setIsLoading(true);
        try {
          const fetched = await scrapeModuleAssessmentPatternsBatch(missing);
          if (seq !== loadSeqRef.current) {
            return;
          }
          if (Object.keys(fetched).length > 0) {
            setRows((current) =>
              current.map((row) => {
                if (row.cwPercentLocked) {
                  return row;
                }
                const key = getModulePatternKey(
                  row.module,
                  row.academicYear,
                  row.semester,
                );
                const found = fetched[key];
                return found ? { ...row, cwPercent: String(found[1]) } : row;
              }),
            );
          }
        } catch (err) {
          console.warn("Failed to fetch assessment patterns:", err);
        } finally {
          if (seq === loadSeqRef.current) {
            setIsLoading(false);
          }
        }
        return;
      }

      setIsLoading(true);
      try {
        let patternsMap: Record<string, [number, number]> = {};
        if (queries.length > 0) {
          try {
            patternsMap = await scrapeModuleAssessmentPatternsBatch(queries, {
              forceRefresh: true,
            });
          } catch (err) {
            console.warn("Failed to fetch assessment patterns:", err);
          }
        }
        if (seq !== loadSeqRef.current) {
          return;
        }
        setRows(buildRows(patternsMap));
      } finally {
        if (seq === loadSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [cwMode],
  );

  useEffect(() => {
    loadFromStorageAndPatterns();

    const onStorageChanged = (changes: Record<string, unknown>) => {
      if (changes.courseworkGrades || changes.overallModuleGrades) {
        loadFromStorageAndPatterns();
      }
    };
    storage.onChanged.addListener(onStorageChanged);
    return () => storage.onChanged.removeListener(onStorageChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleModeChange = (nextMode: CwMode) => {
    setCwMode(nextMode);
    setRows((current) =>
      current.map((row) => {
        if (row.cwAvgEdited || row.hypotheticalMarks) {
          return row;
        }
        return {
          ...row,
          cwAvg: getEffectiveScrapedCw(row, nextMode),
        };
      }),
    );
  };

  const updateRow = (
    id: number,
    field: "module" | "cwPercent" | "cwAvg" | "totalGrade",
    value: string,
  ) => {
    setRows((currentRows) =>
      currentRows.map((row) => {
        if (row.id !== id) {
          return row;
        }
        if (field === "cwPercent") {
          const hasValue = value.trim() !== "";
          const nextLocked = hasValue;
          saveWeightOverride(
            row,
            hasValue ? { cwPercent: value, locked: true } : null,
          );
          return {
            ...row,
            cwPercent: value,
            cwPercentLocked: nextLocked,
          };
        }
        return {
          ...row,
          [field]: value,
          ...(field === "cwAvg" ? { cwAvgEdited: true } : {}),
        };
      }),
    );
  };

  const stepCwPercent = (id: number, delta: number) => {
    setRows((currentRows) =>
      currentRows.map((row) => {
        if (row.id !== id) {
          return row;
        }
        const parsed = parseNumber(row.cwPercent);
        const base = Number.isNaN(parsed) ? 0 : parsed;
        const next = Math.min(100, Math.max(0, Math.round((base + delta) * 100) / 100));
        const nextStr = String(next);
        saveWeightOverride(row, { cwPercent: nextStr, locked: true });
        return {
          ...row,
          cwPercent: nextStr,
          cwPercentLocked: true,
        };
      }),
    );
  };

  const toggleWeightLock = (id: number) => {
    setRows((currentRows) =>
      currentRows.map((row) => {
        if (row.id !== id) {
          return row;
        }
        const nextLocked = !row.cwPercentLocked;
        if (nextLocked) {
          saveWeightOverride(row, {
            cwPercent: row.cwPercent,
            locked: true,
          });
        } else {
          saveWeightOverride(row, null);
        }
        return {
          ...row,
          cwPercentLocked: nextLocked,
        };
      }),
    );
  };

  const updateHypotheticalItemMark = (
    rowId: number,
    itemIndex: number,
    value: string,
  ) => {
    setRows((currentRows) =>
      currentRows.map((row) => {
        if (row.id !== rowId || !row.items) {
          return row;
        }
        const nextMarks = {
          ...(row.hypotheticalMarks ?? {}),
          [itemIndex]: value,
        };
        let totalWeight = 0;
        let gradedWeight = 0;
        let weightedPoints = 0;

        row.items.forEach((item, idx) => {
          totalWeight += item.weight;
          const override = nextMarks[idx];
          const mark =
            item.grade !== null
              ? item.grade
              : override !== undefined && override.trim() !== ""
                ? Number.parseFloat(override)
                : Number.NaN;
          if (!Number.isNaN(mark) && mark >= 0 && mark <= 20) {
            gradedWeight += item.weight;
            weightedPoints += mark * item.weight;
          }
        });

        let computedCwAvg = row.cwAvg;
        if (totalWeight > 0 && gradedWeight > 0) {
          const avg =
            cwMode === "banked"
              ? weightedPoints / totalWeight
              : weightedPoints / gradedWeight;
          computedCwAvg = String(Number(avg.toFixed(2)));
        }

        return {
          ...row,
          hypotheticalMarks: nextMarks,
          cwAvg: computedCwAvg,
          cwAvgEdited: true,
        };
      }),
    );
  };

  const handleAddRow = () => {
    setRows((current) => [
      ...current,
      {
        id: nextIdRef.current++,
        module: "",
        cwAvg: "",
        runningCwAvg: null,
        totalGrade: "",
        cwPercent: "",
        cwPercentLocked: false,
        isCustom: true,
      },
    ]);
  };

  const handleRemoveRow = (id: number) => {
    setRows((current) => current.filter((row) => row.id !== id));
  };

  const handleRefreshPatterns = async () => {
    try {
      await permissions.request?.({
        origins: [
          "https://standrews-search.funnelback.squiz.cloud/*",
          "https://www.st-andrews.ac.uk/*",
        ],
      });
    } catch {
      // Optional in environments where host_permissions are already granted.
    }

    if (rows.length === 0) {
      await loadFromStorageAndPatterns({ forceRefreshPatterns: true });
      return;
    }

    setIsLoading(true);
    try {
      const queries = rows
        .filter(
          (r) =>
            !r.cwPercentLocked &&
            r.module.trim() !== "" &&
            r.module.trim() !== "???",
        )
        .map((r) => ({
          moduleCode: r.module.trim().toUpperCase(),
          academicYear: r.academicYear,
          semester: r.semester,
        }));

      if (queries.length === 0) {
        return;
      }

      const patterns = await scrapeModuleAssessmentPatternsBatch(queries, {
        forceRefresh: true,
      });
      setRows((current) =>
        current.map((row) => {
          if (row.cwPercentLocked) {
            return row;
          }
          const key = getModulePatternKey(
            row.module,
            row.academicYear,
            row.semester,
          );
          const found = patterns[key];
          if (!found) {
            return row;
          }
          return {
            ...row,
            module: row.module.trim().toUpperCase(),
            cwPercent: String(found[1]),
          };
        }),
      );
    } finally {
      setIsLoading(false);
    }
  };

  const toggleExpanded = (id: number) => {
    setExpandedRowIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const { visibleRows, hiddenEmptyCount } = useMemo(() => {
    const active = rows.filter(
      (r) =>
        r.isCustom ||
        r.runningCwAvg !== null ||
        r.cwAvg.trim() !== "" ||
        r.totalGrade.trim() !== "",
    );
    const hiddenCount = rows.length - active.length;
    if (showEmptyModules || active.length === 0) {
      return { visibleRows: rows, hiddenEmptyCount: hiddenCount };
    }
    return { visibleRows: active, hiddenEmptyCount: hiddenCount };
  }, [rows, showEmptyModules]);

  const hasAnyPartial = useMemo(
    () =>
      visibleRows.some(
        (r) => r.isPartial || r.bankedCwAvg !== undefined,
      ),
    [visibleRows],
  );

  const inputBaseClass =
    "w-full bg-white/65 border border-black/15 rounded-lg px-3 py-1.5 h-10 text-[15px] font-medium text-foreground shadow-none outline-none focus-visible:border-black/45 focus-visible:bg-white/90 transition-colors tabular-nums placeholder:text-foreground/35";

  const gridColsClass =
    "grid grid-cols-[minmax(120px,1.1fr)_minmax(132px,1.1fr)_minmax(88px,0.8fr)_minmax(76px,0.7fr)_minmax(195px,1.6fr)] items-center gap-3";

  return (
    <div className="space-y-4">
      {hasAnyPartial && (
        <div className="flex items-center justify-end">
          <div
            className="inline-flex items-center rounded-lg border border-black/12 bg-white/45 p-0.5"
            role="group"
            aria-label="Coursework average mode"
          >
            <button
              type="button"
              onClick={() => handleModeChange("pace")}
              title="Assumes ungraded coursework keeps your current running average"
              className={`rounded-md px-3 py-1 text-[13px] font-medium transition-colors cursor-pointer ${
                cwMode === "pace"
                  ? "bg-white text-foreground shadow-xs"
                  : "text-foreground/60 hover:text-foreground"
              }`}
            >
              Current pace
            </button>
            <button
              type="button"
              onClick={() => handleModeChange("banked")}
              title="Counts only coursework already marked (0 on ungraded items)"
              className={`rounded-md px-3 py-1 text-[13px] font-medium transition-colors cursor-pointer ${
                cwMode === "banked"
                  ? "bg-white text-foreground shadow-xs"
                  : "text-foreground/60 hover:text-foreground"
              }`}
            >
              Banked
            </button>
          </div>
        </div>
      )}

      <div>
        <div
          className={`${gridColsClass} px-2 pb-2.5 text-sm font-medium text-foreground/60 border-b border-black/12`}
        >
          <span>Module</span>
          <span className="inline-flex items-center gap-1.5">
            <span>CW %</span>
            <span className="relative inline-flex items-center group/info">
              <Info
                className="size-3.5 text-foreground/45 hover:text-foreground/80 cursor-help"
                aria-label="Coursework weightings are fetched from the St Andrews Module Catalogue (st-andrews.ac.uk)"
              />
              <span className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-2 w-60 rounded-lg border border-black/12 bg-white/95 px-2.5 py-1.5 text-[12px] font-normal leading-snug text-foreground shadow-md opacity-0 transition-opacity group-hover/info:opacity-100 z-20">
                Fetched from the St Andrews Module Catalogue (st-andrews.ac.uk).
              </span>
            </span>
          </span>
          <span>CW Avg</span>
          <span>Total</span>
          <span className="text-right">Exam / Targets</span>
        </div>

        <div className="sta-grades-scroll-shell">
          <div className="sta-grades-scroll max-h-[min(56vh,480px)] overflow-y-auto overflow-x-hidden py-1">
            <Table className="sta-grades-table">
              <TableBody>
                {visibleRows.map((row) => {
                  const cwPercentNum = parseNumber(row.cwPercent);
                  const cwAvgNum = parseNumber(row.cwAvg);
                  const totalGradeNum = parseNumber(row.totalGrade);

                  const hasCwPercent =
                    !Number.isNaN(cwPercentNum) &&
                    cwPercentNum >= 0 &&
                    cwPercentNum <= 100;
                  const hasCwAvg =
                    !Number.isNaN(cwAvgNum) && cwAvgNum >= 0 && cwAvgNum <= 20;
                  const hasTotal =
                    !Number.isNaN(totalGradeNum) &&
                    totalGradeNum >= 0 &&
                    totalGradeNum <= 20;

                  const isExpanded = Boolean(expandedRowIds[row.id]);
                  const hasItems = Boolean(row.items && row.items.length > 0);
                  const pctDone =
                    row.gradedRatio !== undefined
                      ? Math.round(row.gradedRatio * 100)
                      : null;

                  let examCellContent: React.ReactNode;
                  if (!hasCwPercent) {
                    examCellContent = (
                      <span className="text-sm text-foreground/45">
                        Enter CW %
                      </span>
                    );
                  } else if (!hasCwAvg) {
                    examCellContent = (
                      <span className="text-sm text-foreground/45">
                        Enter CW Avg
                      </span>
                    );
                  } else if (cwPercentNum >= 100) {
                    const cwBand = getBandLabel(cwAvgNum);
                    examCellContent = (
                      <div className="inline-flex items-center gap-2">
                        <span className="text-sm text-foreground/60">
                          No exam
                        </span>
                        <span className="inline-flex items-center rounded-md border border-black/12 bg-white/55 px-2 py-0.5 text-[12px] font-semibold text-foreground/80">
                          {cwBand}
                        </span>
                      </div>
                    );
                  } else if (hasTotal) {
                    const actualExam = calculateActualExam(
                      totalGradeNum,
                      cwAvgNum,
                      cwPercentNum,
                    );
                    const totalBand = getBandLabel(totalGradeNum);
                    examCellContent =
                      actualExam === null ? (
                        <span className="text-sm text-foreground/60">
                          No exam
                        </span>
                      ) : (
                        <div className="inline-flex items-center justify-end gap-2">
                          <span className="text-base font-bold tabular-nums text-foreground">
                            {Number(actualExam.toFixed(2))}
                          </span>
                          <span
                            className="inline-flex items-center rounded-md border border-black/12 bg-white/55 px-2 py-0.5 text-[12px] font-medium text-foreground/70"
                            title={`Overall module grade: ${totalGradeNum} (${totalBand})`}
                          >
                            {totalBand}
                          </span>
                        </div>
                      );
                  } else {
                    const needFirst = calculateNeededExam(
                      FIRST_CLASS_GRADE,
                      cwAvgNum,
                      cwPercentNum,
                    );
                    const needTwoOne = calculateNeededExam(
                      TWO_ONE_GRADE,
                      cwAvgNum,
                      cwPercentNum,
                    );
                    examCellContent =
                      needFirst !== null && needTwoOne !== null ? (
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <TargetReadout tier="1st" needed={needFirst} />
                          <TargetReadout tier="2:1" needed={needTwoOne} />
                        </div>
                      ) : null;
                  }

                  return (
                    <TableRow
                      key={row.id}
                      className="border-b border-black/10 last:border-b-0 bg-transparent hover:bg-transparent!"
                    >
                      <TableCell className="p-0" colSpan={5}>
                        <div className={`${gridColsClass} px-2 py-3`}>
                          <div className="flex items-center gap-1.5">
                            {hasItems ? (
                              <button
                                type="button"
                                onClick={() => toggleExpanded(row.id)}
                                title="Show coursework breakdown"
                                className="shrink-0 rounded-md p-1 text-foreground/55 hover:text-foreground hover:bg-black/6 cursor-pointer"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="size-4" />
                                ) : (
                                  <ChevronRight className="size-4" />
                                )}
                              </button>
                            ) : row.isCustom ? (
                              <button
                                type="button"
                                onClick={() => handleRemoveRow(row.id)}
                                title="Remove row"
                                className="shrink-0 rounded-md p-1 text-foreground/55 hover:text-foreground hover:bg-black/6 cursor-pointer"
                              >
                                <Trash2 className="size-4" />
                              </button>
                            ) : null}
                            <Input
                              value={row.module}
                              onChange={(e) =>
                                updateRow(row.id, "module", e.target.value)
                              }
                              className={inputBaseClass}
                              placeholder="CS5032"
                            />
                          </div>

                          <div className="flex items-center gap-1">
                            <div
                              onKeyDown={(e) => {
                                if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                                  e.preventDefault();
                                  stepCwPercent(row.id, 20);
                                } else if (
                                  e.key === "ArrowLeft" ||
                                  e.key === "ArrowDown"
                                ) {
                                  e.preventDefault();
                                  stepCwPercent(row.id, -20);
                                }
                              }}
                              className="flex flex-1 min-w-0 items-center h-10 rounded-lg border border-black/15 bg-white/65 focus-within:border-black/45 focus-within:bg-white/90 transition-colors"
                            >
                              <button
                                type="button"
                                onClick={() => stepCwPercent(row.id, -20)}
                                disabled={hasCwPercent && cwPercentNum <= 0}
                                title="Decrease CW % by 20%"
                                aria-label="Decrease CW percentage by 20"
                                className="shrink-0 h-full px-1.5 inline-flex items-center justify-center text-foreground/45 hover:text-foreground disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors"
                              >
                                <ChevronLeft className="size-3.5" />
                              </button>
                              <Input
                                value={row.cwPercent}
                                onChange={(e) =>
                                  updateRow(row.id, "cwPercent", e.target.value)
                                }
                                className="w-full min-w-0 bg-transparent px-0.5 py-1.5 h-full text-center text-[15px] font-medium text-foreground shadow-none outline-none tabular-nums placeholder:text-foreground/35"
                                placeholder="-"
                              />
                              <button
                                type="button"
                                onClick={() => stepCwPercent(row.id, 20)}
                                disabled={hasCwPercent && cwPercentNum >= 100}
                                title="Increase CW % by 20%"
                                aria-label="Increase CW percentage by 20"
                                className="shrink-0 h-full px-1.5 inline-flex items-center justify-center text-foreground/45 hover:text-foreground disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors"
                              >
                                <ChevronRight className="size-3.5" />
                              </button>
                            </div>
                            <button
                              type="button"
                              onClick={() => toggleWeightLock(row.id)}
                              title={
                                row.cwPercentLocked
                                  ? "Locked: Refresh CW % won't overwrite this weight. Click to unlock."
                                  : "Unlocked: Click to lock this weight so Refresh CW % won't overwrite it."
                              }
                              aria-label={
                                row.cwPercentLocked
                                  ? "Unlock CW percentage"
                                  : "Lock CW percentage"
                              }
                              className={`shrink-0 inline-flex items-center justify-center rounded p-1 transition-colors cursor-pointer ${
                                row.cwPercentLocked
                                  ? "text-foreground/85 hover:text-foreground"
                                  : "text-foreground/30 hover:text-foreground/65"
                              }`}
                            >
                              {row.cwPercentLocked ? (
                                <Lock className="size-3.5" />
                              ) : (
                                <Unlock className="size-3.5" />
                              )}
                            </button>
                          </div>

                          <div className="flex flex-col">
                            <Input
                              value={row.cwAvg}
                              onChange={(e) =>
                                updateRow(row.id, "cwAvg", e.target.value)
                              }
                              className={inputBaseClass}
                              placeholder="-"
                            />
                            {!row.cwAvgEdited &&
                              row.isPartial &&
                              pctDone !== null && (
                                <span
                                  title={`Running avg: ${row.runningCwAvg ?? "-"} across ${pctDone}% of CW · Banked: ${row.bankedCwAvg ?? "-"}`}
                                  className="mt-1 text-[11px] leading-none text-foreground/60 font-medium"
                                >
                                  {pctDone}% graded
                                </span>
                              )}
                          </div>

                          <div>
                            <Input
                              value={row.totalGrade}
                              onChange={(e) =>
                                updateRow(row.id, "totalGrade", e.target.value)
                              }
                              placeholder="-"
                              className={inputBaseClass}
                            />
                          </div>

                          <div className="text-right">{examCellContent}</div>
                        </div>

                        {isExpanded && row.items && (
                          <div className="mx-2 mb-3 rounded-xl border border-black/10 bg-white/45 px-4 py-3 text-[13px] space-y-2">
                            <div className="flex items-center justify-between text-foreground/65">
                              <span className="font-semibold text-foreground/85">
                                Coursework breakdown
                              </span>
                              <span>
                                {pctDone !== null
                                  ? `${pctDone}% graded · Running ${row.runningCwAvg ?? "-"} · Banked ${row.bankedCwAvg ?? "-"}`
                                  : ""}
                              </span>
                            </div>
                            <div className="space-y-1.5">
                              {row.items.map((item, idx) => (
                                <div
                                  key={`${item.name}-${idx}`}
                                  className="flex items-center justify-between gap-3"
                                >
                                  <span className="truncate text-foreground/90">
                                    {item.name}
                                  </span>
                                  <div className="flex items-center gap-3 shrink-0">
                                    <span className="text-foreground/60 tabular-nums">
                                      {item.weight}%
                                    </span>
                                    {item.grade !== null ? (
                                      <span className="w-16 text-right font-semibold tabular-nums">
                                        {item.grade}
                                      </span>
                                    ) : (
                                      <Input
                                        value={
                                          row.hypotheticalMarks?.[idx] ?? ""
                                        }
                                        onChange={(e) =>
                                          updateHypotheticalItemMark(
                                            row.id,
                                            idx,
                                            e.target.value,
                                          )
                                        }
                                        placeholder="what if"
                                        className="w-16 h-7 px-2 text-[13px] text-right rounded-md border border-black/15 bg-white/80 tabular-nums"
                                      />
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={handleAddRow}
            className="h-10 gap-1.5 px-3.5 text-sm bg-white/55 border-black/15 text-foreground hover:bg-white/80 cursor-pointer"
          >
            <Plus className="size-4" />
            Add module
          </Button>

          {hiddenEmptyCount > 0 && (
            <button
              type="button"
              onClick={() => setShowEmptyModules((prev) => !prev)}
              className="px-2.5 py-1.5 text-[13px] text-foreground/60 hover:text-foreground transition-colors cursor-pointer"
            >
              {showEmptyModules
                ? "Hide ungraded"
                : `Show all (${rows.length})`}
            </button>
          )}
        </div>

        <span className="relative inline-flex group/refresh">
          <Button
            type="button"
            variant="default"
            onClick={handleRefreshPatterns}
            disabled={isLoading}
            aria-describedby="refresh-cw-tooltip"
            className="h-10 gap-2 px-4 text-sm font-medium bg-black text-white hover:bg-black/85 cursor-pointer"
          >
            <RotateCw className={`size-4 ${isLoading ? "animate-spin" : ""}`} />
            {isLoading ? "Loading CW %..." : "Refresh CW %"}
          </Button>
          <span
            id="refresh-cw-tooltip"
            role="tooltip"
            className="pointer-events-none absolute bottom-full right-0 mb-2 w-60 rounded-lg border border-black/12 bg-white/95 px-2.5 py-1.5 text-[12px] font-normal leading-snug text-foreground shadow-md opacity-0 transition-opacity group-hover/refresh:opacity-100 group-focus-within/refresh:opacity-100 z-20"
          >
            Pulls current CW/exam weights from the module catalogue.
          </span>
        </span>
      </div>
    </div>
  );
}
