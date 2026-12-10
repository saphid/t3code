import { requireOptionalNativeModule } from "expo";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Device from "expo-device";
import { Directory, File, Paths } from "expo-file-system";
import * as Updates from "expo-updates";
import { AppState, Platform } from "react-native";

import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { uuidv4 } from "../../lib/uuid";
import { formatStartupCrashReport, parseStartupCrashRecords } from "./crash-log-model";
import { registerDeviceLogSink } from "./deviceLogBridge";
import { enqueueDeviceLogUpload, setDeviceLogUploadDevice } from "./deviceLogUpload";
import {
  type DeviceLogLevel,
  formatDeviceLogExportFilename,
  formatDeviceLogHeader,
  formatDeviceLogLine,
  redactDeviceLogText,
} from "./deviceLogFormat";

const MAX_FILE_BYTES = 1_000_000;
const FLUSH_DELAY_MS = 1_000;
const FLUSH_BYTES = 64_000;
const NATIVE_LOG_MAX_BYTES = 256_000;
const UPDATES_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
const LEVELS: ReadonlyArray<DeviceLogLevel> = ["debug", "log", "info", "warn", "error"];
const HOOK_KEY = Symbol.for("t3.mobile.deviceLog.hook");
// Private builds can start logging without a visit to Settings; turning it off still sticks.
const DEFAULT_ON = process.env.EXPO_PUBLIC_T3_DEVICE_LOG_DEFAULT_ON === "1";

interface NativeControls {
  readonly excludeFromBackup?: (uri: string) => Promise<boolean>;
  readonly readProcessLogs?: (maxBytes: number) => Promise<string>;
}
interface GlobalHook {
  onConsole: (level: DeviceLogLevel, args: ReadonlyArray<unknown>) => void;
  onError: (error: unknown, isFatal?: boolean) => void;
  onAppState: (state: string) => void;
}

const directory = () => new Directory(Paths.document, "device-log");
const marker = () => new File(directory(), "enabled");
const optOut = () => new File(directory(), "disabled");
const installIdFile = () => new File(directory(), "install-id");
const shouldStart = () => marker().exists || (DEFAULT_ON && !optOut().exists);
const currentFile = () => new File(directory(), "current.log");
const previousFile = () => new File(directory(), "previous.log");
const exportDirectory = () => new Directory(Paths.cache, "device-log-exports");
const originalWarn = console.warn.bind(console);

let enabled = false;
let userChanged = false;
let recording = false;
let consoleSuppressed = false;
let pending: string[] = [];
let pendingBytes = 0;
let currentBytes = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

const native = (): NativeControls | null => {
  try {
    return requireOptionalNativeModule<NativeControls>("T3NativeControls");
  } catch {
    return null;
  }
};
const safeSize = (file: File) => {
  try {
    return file.exists ? file.size : 0;
  } catch {
    return 0;
  }
};
const notify = () => {
  for (const fn of listeners) fn();
};
const excludeFromBackup = () => {
  if (Platform.OS === "ios")
    void native()
      ?.excludeFromBackup?.(directory().uri)
      .catch(() => {});
};

export const deviceLogEnabled = () => enabled;
export const subscribeDeviceLog = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function getDeviceLogStats() {
  return {
    enabled,
    hasLog: pending.length > 0 || currentFile().exists || previousFile().exists,
    bytes: pendingBytes + safeSize(previousFile()) + safeSize(currentFile()),
  };
}

export function writeDeviceLog(level: DeviceLogLevel, args: ReadonlyArray<unknown>, flush = false) {
  if (!enabled || recording) return;
  recording = true;
  try {
    const line = formatDeviceLogLine(level, args, new Date());
    pending.push(line);
    pendingBytes += line.length;
    if (flush || level === "warn" || level === "error" || pendingBytes >= FLUSH_BYTES) {
      flushDeviceLog();
    } else {
      flushTimer ??= setTimeout(flushDeviceLog, FLUSH_DELAY_MS);
    }
  } catch (error) {
    originalWarn("[device-log] could not record a line", error);
  } finally {
    recording = false;
  }
}

export function flushDeviceLog() {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pending.length === 0) return;
  const text = redactDeviceLogText(pending.join(""));
  pending = [];
  pendingBytes = 0;
  enqueueDeviceLogUpload(text);
  try {
    const file = currentFile();
    if (currentBytes > 0 && currentBytes + text.length > MAX_FILE_BYTES) {
      if (file.exists) {
        try {
          file.moveSync(previousFile(), { overwrite: true });
        } catch {
          try {
            file.delete();
          } catch {}
        }
      }
      currentBytes = 0;
    }
    const target = currentFile();
    if (!target.exists) target.create({ intermediates: true });
    target.writeSync(text, { append: true });
    currentBytes += text.length;
  } catch (error) {
    currentBytes = safeSize(currentFile());
    originalWarn("[device-log] could not write the log", error);
  }
}

function install() {
  const globalRecord = globalThis as Record<PropertyKey, unknown>;
  const onConsole = (level: DeviceLogLevel, args: ReadonlyArray<unknown>) => {
    if (!consoleSuppressed) writeDeviceLog(level, args);
  };
  const onError = (error: unknown, isFatal?: boolean) => {
    writeDeviceLog("error", [isFatal ? "Fatal JS error:" : "Uncaught JS error:", error], true);
    flushDeviceLog();
  };
  const onAppState = (state: string) => {
    if (enabled) writeDeviceLog("info", [`[app] state -> ${state}`], state !== "active");
    if (state !== "active") flushDeviceLog();
  };
  const existing = globalRecord[HOOK_KEY] as GlobalHook | undefined;
  if (existing) {
    Object.assign(existing, { onConsole, onError, onAppState });
    return;
  }
  const hook: GlobalHook = { onConsole, onError, onAppState };
  globalRecord[HOOK_KEY] = hook;
  for (const level of LEVELS) {
    const previous = console[level];
    console[level] = (...args: unknown[]) => {
      hook.onConsole(level, args);
      previous.apply(console, args);
    };
  }
  const previousHandler = ErrorUtils.getGlobalHandler();
  ErrorUtils.setGlobalHandler((error: unknown, isFatal?: boolean) => {
    hook.onError(error, isFatal);
    previousHandler(error, isFatal);
  });
  AppState.addEventListener("change", (state) => hook.onAppState(state));
}

const appInfo = () => ({
  version: Constants.expoConfig?.version ?? "0.0.0",
  build: Application.nativeBuildVersion ?? "dev",
  updateId: Updates.updateId ?? null,
  platform: `${Device.osName ?? Platform.OS} ${Device.osVersion ?? ""}`.trim(),
  device: Device.modelName ?? "unknown device",
});

function startSession() {
  const header = formatDeviceLogHeader({ ...appInfo(), at: new Date() });
  pending.push(header);
  pendingBytes += header.length;
  flushDeviceLog();
}

function readInstallId() {
  try {
    const file = installIdFile();
    if (file.exists) return file.textSync().trim();
    const id = uuidv4();
    file.create({ intermediates: true });
    file.writeSync(id);
    return id;
  } catch {
    return "unknown";
  }
}

function start() {
  currentBytes = safeSize(currentFile());
  setDeviceLogUploadDevice(`${Device.modelName ?? "device"}-${readInstallId().slice(0, 8)}`);
  enabled = true;
  excludeFromBackup();
  install();
  startSession();
  notify();
}

export function setDeviceLogEnabled(value: boolean) {
  userChanged = true;
  if (value === enabled) return;
  if (value) {
    directory().create({ intermediates: true, idempotent: true });
    excludeFromBackup();
    if (!marker().exists) marker().create();
    if (optOut().exists) optOut().delete();
    start();
    return;
  }
  if (marker().exists) marker().delete();
  if (DEFAULT_ON && !optOut().exists) optOut().create({ intermediates: true });
  writeDeviceLog("info", ["[device-log] turned off"], true);
  flushDeviceLog();
  enabled = false;
  notify();
}

export async function buildDeviceLogExportText(): Promise<string | null> {
  flushDeviceLog();
  const files = [previousFile(), currentFile()].filter((file) => file.exists);
  const [appTexts, crashes, nativeLogs] = await Promise.all([
    Promise.all(files.map((file) => file.text())),
    Updates.isEnabled
      ? Updates.readLogEntriesAsync(UPDATES_WINDOW_MS)
          .then((entries) => {
            const records = parseStartupCrashRecords(entries);
            const info = appInfo();
            return records.length > 0
              ? formatStartupCrashReport(records, { version: info.version, build: info.build })
              : "";
          })
          .catch(() => "")
      : Promise.resolve(""),
    native()
      ?.readProcessLogs?.(NATIVE_LOG_MAX_BYTES)
      .then((text) => text.trim())
      .catch(() => "") ?? Promise.resolve(""),
  ]);
  const appLog = appTexts.join("").trimStart();
  if (!appLog && !crashes && !nativeLogs) return null;
  const info = appInfo();
  const sections = [
    `=== T3 Code Diagnostic Export · ${new Date().toISOString()} ===\nApp: ${info.version} (${info.build})${info.updateId ? ` · update ${info.updateId}` : ""}\nDevice: ${info.platform} · ${info.device}`,
  ];
  if (appLog) sections.push(`--- App log ---\n${appLog}`);
  if (crashes) sections.push(`--- Startup crashes (last 7 days) ---\n${crashes}`);
  if (nativeLogs) sections.push(`--- Native process log (current launch) ---\n${nativeLogs}`);
  return `${redactDeviceLogText(sections.join("\n\n"))}\n`;
}

export async function shareDeviceLog(
  dialogTitle: string,
): Promise<"shared" | "empty" | "unavailable"> {
  const exported = await buildDeviceLogExportText();
  if (!exported) return "empty";
  const Sharing = await import("expo-sharing");
  if (!(await Sharing.isAvailableAsync())) return "unavailable";
  const dir = exportDirectory();
  dir.create({ intermediates: true, idempotent: true });
  const file = new File(dir, formatDeviceLogExportFilename(new Date()));
  file.create({ overwrite: true, intermediates: true });
  await file.write(exported);
  const endHandoff = beginForegroundHandoff();
  try {
    await Sharing.shareAsync(file.uri, {
      mimeType: "text/plain",
      UTI: "public.plain-text",
      dialogTitle,
    });
  } finally {
    endHandoff();
  }
  return "shared";
}

export function clearDeviceLog() {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  pending = [];
  pendingBytes = 0;
  for (const file of [currentFile(), previousFile()]) {
    if (file.exists) file.delete();
  }
  try {
    const dir = exportDirectory();
    if (dir.exists) dir.delete();
  } catch {}
  currentBytes = 0;
  if (enabled) startSession();
  else notify();
}

registerDeviceLogSink({
  isEnabled: () => enabled,
  write: writeDeviceLog,
  withoutConsole: <T>(fn: () => T) => {
    const previous = consoleSuppressed;
    consoleSuppressed = true;
    try {
      return fn();
    } finally {
      consoleSuppressed = previous;
    }
  },
});

function recheckAfterUnlock() {
  if (Platform.OS !== "ios") return;
  void import("../../lib/protectedData")
    .then(({ whenProtectedDataAvailable }) => whenProtectedDataAvailable())
    .then(() => {
      if (!userChanged && !enabled && shouldStart()) start();
    })
    .catch(() => {});
}

try {
  if (shouldStart()) start();
  else if (Platform.OS === "ios" && AppState.currentState !== "active") recheckAfterUnlock();
} catch (error) {
  originalWarn("[device-log] could not read the logging setting", error);
  recheckAfterUnlock();
}
