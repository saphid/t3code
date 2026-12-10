import { AppState } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { deviceLogEnabled, takeDeviceLogRenderCounts, writeDeviceLog } from "./deviceLogBridge";

const STALL_TICK_MS = 1_000;
const STALL_REPORT_MS = 750;
const RESUME_WATCH_MS = 90_000;

/**
 * Records each environment's connection phase changes and JS thread stalls while the app is in
 * the foreground, so a log shows what the app was doing when it stopped responding.
 */
export function installDeviceLogProbes(): () => void {
  const lastByEnvironment = new Map<string, string>();
  let presentationChanges = 0;
  const unsubscribe = appAtomRegistry.subscribe(
    environmentPresentations.presentationsAtom,
    (presentations) => {
      if (!deviceLogEnabled()) return;
      presentationChanges += 1;
      for (const [environmentId, presentation] of presentations) {
        const { phase, error, traceId } = presentation.connection;
        const key = `${phase}\u0000${error ?? ""}`;
        const previous = lastByEnvironment.get(environmentId);
        if (previous === key) continue;
        lastByEnvironment.set(environmentId, key);
        writeDeviceLog(phase === "error" || phase === "reconnecting" ? "warn" : "info", [
          `[conn] ${presentation.entry.target.label} ${previous?.split("\u0000")[0] ?? "start"} -> ${phase}`,
          ...(error ? [error] : []),
          ...(traceId ? [{ traceId }] : []),
        ]);
      }
    },
    { immediate: true },
  );

  let lastTick = Date.now();
  let activeSince: number | null = AppState.currentState === "active" ? lastTick : null;
  const appState = AppState.addEventListener("change", (state) => {
    lastTick = Date.now();
    activeSince = state === "active" ? lastTick : null;
  });
  // A timer that fires late means the JS thread was busy; a suspended app is not a stall.
  const interval = setInterval(() => {
    const now = Date.now();
    const late = now - lastTick - STALL_TICK_MS;
    lastTick = now;
    // For a while after each return, summarise what re-rendered each second.
    const renders = takeDeviceLogRenderCounts();
    const changes = presentationChanges;
    presentationChanges = 0;
    if (
      activeSince !== null &&
      now - activeSince <= RESUME_WATCH_MS &&
      deviceLogEnabled() &&
      (changes > 0 || renders.size > 0)
    ) {
      writeDeviceLog("info", [
        `[resume+${Math.round((now - activeSince) / 1000)}s] presentation changes ${changes}`,
        Object.fromEntries(renders),
      ]);
    }
    if (activeSince === null || late < STALL_REPORT_MS || !deviceLogEnabled()) return;
    writeDeviceLog("warn", [
      `[stall] JS thread blocked ~${late}ms`,
      { sinceForegroundMs: now - activeSince },
    ]);
  }, STALL_TICK_MS);

  return () => {
    unsubscribe();
    appState.remove();
    clearInterval(interval);
  };
}
