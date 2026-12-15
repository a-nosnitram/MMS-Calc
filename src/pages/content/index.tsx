// src/pages/content/index.tsx
import { CorsError } from "@src/components/CorsError";
import { GradesTable } from "@src/components/GradesTable";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@src/components/ui/dialog";
import { scrapeCourseworkLinksFromMySaint } from "@src/scripts/scrape_cw_grades";
import { scrapeOverallModuleGrades } from "@src/scripts/scrape_module_grades";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { runtime, storage } from "webextension-polyfill";
import rawContentCss from "./style.css?inline";

/**
 * Tailwind v4 emits `@property` rules (which browsers ignore inside Shadow DOM)
 * plus a `@layer properties` fallback guarded by `@supports` for older engines.
 * Unwrapping `@supports` inside `@layer properties` guarantees all `--tw-*`
 * custom property defaults apply inside the shadow tree without touching the host page.
 */
function prepareShadowCss(css: string): string {
  return css.replace(
    /@layer properties\{@supports[^{]+\{(\*,:before,:after,::backdrop\{[^}]+\})\}\}/,
    "@layer properties{$1}",
  );
}

interface ContentAppProps {
  portalContainer: HTMLElement;
}

function ContentApp({ portalContainer }: ContentAppProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [authError, setAuthError] = useState(false);

  useEffect(() => {
    const checkAuth = async () => {
      const result = await storage.local.get("authError");
      setAuthError(Boolean(result.authError));
    };

    if (isOpen) {
      checkAuth();
    }

    const listener = (changes: Record<string, { newValue?: unknown }>) => {
      if (changes.authError) {
        setAuthError(Boolean(changes.authError.newValue));
      }
    };

    storage.onChanged.addListener(listener);
    return () => storage.onChanged.removeListener(listener);
  }, [isOpen]);

  useEffect(() => {
    const colorSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const syncIconTheme = () => {
      runtime
        .sendMessage({
          type: "SET_ICON_THEME",
          isDark: colorSchemeQuery.matches,
        })
        .catch((error) => {
          console.warn(
            "Failed to sync icon theme with background script:",
            error,
          );
        });
    };

    syncIconTheme();

    const onThemeChange = () => syncIconTheme();
    colorSchemeQuery.addEventListener("change", onThemeChange);

    return () => {
      colorSchemeQuery.removeEventListener("change", onThemeChange);
    };
  }, []);

  useEffect(() => {
    const isMySaint = window.location.href.includes(
      "https://mysaint.st-andrews.ac.uk/",
    );
    if (!isMySaint) {
      return;
    }

    const messageListener = (request: unknown) => {
      if (
        typeof request === "object" &&
        request !== null &&
        "action" in request &&
        (request as { action?: string }).action === "TOGGLE_STA_CALCULATOR"
      ) {
        setIsOpen((prev) => !prev);
      }
    };

    runtime.onMessage.addListener(messageListener);

    let lastLinksKey = "";
    let lastOverallKey = "";
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const scrapeAndStoreOverallGrades = () => {
      const overallGrades = scrapeOverallModuleGrades(document);
      const nextKey = JSON.stringify(overallGrades);
      if (nextKey === lastOverallKey) {
        return;
      }
      lastOverallKey = nextKey;
      if (overallGrades.length > 0) {
        storage.local.set({ overallModuleGrades: overallGrades });
      }
    };

    const scrapeAndSend = () => {
      const links = scrapeCourseworkLinksFromMySaint(document);
      const nextKey = JSON.stringify(links);
      if (nextKey === lastLinksKey || links.length === 0) {
        return;
      }
      lastLinksKey = nextKey;
      runtime.sendMessage({ type: "SCRAPE_CW_GRADES", links }).catch((err) => {
        console.warn("Failed to send SCRAPE_CW_GRADES:", err);
      });
    };

    scrapeAndStoreOverallGrades();
    scrapeAndSend();

    const observer = new MutationObserver((mutations) => {
      const isOnlyShadowHost = mutations.every(
        (m) =>
          m.target instanceof HTMLElement &&
          m.target.id === "sta-calculator-extension-root",
      );
      if (isOnlyShadowHost) {
        return;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        scrapeAndSend();
        scrapeAndStoreOverallGrades();
      }, 350);
    });

    observer.observe(document.body, { childList: true, subtree: true });

    return () => {
      runtime.onMessage.removeListener(messageListener);
      observer.disconnect();
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
    };
  }, []);

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogContent
        portalContainer={portalContainer}
        className="w-[min(92vw,860px)]! max-w-[min(92vw,860px)]! p-7! rounded-2xl! text-foreground"
      >
        <div className="sta-extension-wrapper">
          <DialogHeader className="mb-4">
            <DialogTitle className="font-normal text-2xl tracking-tight text-foreground">
              <span className="font-semibold">MMS</span>
              <span className="font-normal">Calc</span>
            </DialogTitle>
          </DialogHeader>
          {authError ? <CorsError /> : <GradesTable />}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// -----------------------------------------
// Mount React inside an isolated Shadow DOM
// -----------------------------------------
const init = () => {
  const existing = document.getElementById("sta-calculator-extension-root");
  if (existing) {
    return;
  }

  const host = document.createElement("div");
  host.id = "sta-calculator-extension-root";
  document.body.appendChild(host);

  const shadowRoot = host.attachShadow({ mode: "open" });

  const styleEl = document.createElement("style");
  styleEl.textContent = prepareShadowCss(rawContentCss);
  shadowRoot.appendChild(styleEl);

  const appContainer = document.createElement("div");
  const portalContainer = document.createElement("div");
  shadowRoot.appendChild(appContainer);
  shadowRoot.appendChild(portalContainer);

  const root = createRoot(appContainer);
  root.render(<ContentApp portalContainer={portalContainer} />);
};

init();
