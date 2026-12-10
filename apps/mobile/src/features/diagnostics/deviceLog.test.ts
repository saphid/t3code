import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, vi } from "vite-plus/test";

import {
  formatDeviceLogExportFilename,
  formatDeviceLogLine,
  redactDeviceLogText,
} from "./deviceLogFormat";

const state = vi.hoisted(() => ({
  files: new Map<string, string>(),
  failWrites: false,
  failMoveOnce: false,
  excludedUris: [] as string[],
  nativeLogs: "",
  updatesEnabled: false,
  updateLogEntries: [] as Array<{
    timestamp: number;
    message: string;
    code: string;
    level: string;
  }>,
  sharedUris: [] as string[],
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    excludeFromBackup: async (uri: string) => {
      state.excludedUris.push(uri);
      return true;
    },
    readProcessLogs: async () => state.nativeLogs,
  }),
}));

vi.mock("expo-file-system", () => {
  const join = (parts: ReadonlyArray<unknown>) =>
    parts.map((p) => (typeof p === "string" ? p : (p as { uri: string }).uri)).join("/");
  class Directory {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    get exists() {
      return [...state.files.keys()].some((key) => key.startsWith(`${this.uri}/`));
    }
    create() {}
    delete() {
      for (const key of state.files.keys()) {
        if (key.startsWith(`${this.uri}/`)) state.files.delete(key);
      }
    }
  }
  class File {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    get exists() {
      return state.files.has(this.uri);
    }
    get size() {
      return Buffer.byteLength(state.files.get(this.uri) ?? "", "utf8");
    }
    create() {
      state.files.set(this.uri, "");
    }
    delete() {
      state.files.delete(this.uri);
    }
    async text() {
      return state.files.get(this.uri) ?? "";
    }
    async write(text: string) {
      state.files.set(this.uri, text);
    }
    writeSync(text: string, options?: { append?: boolean }) {
      if (state.failWrites) throw new Error("disk full");
      state.files.set(this.uri, (options?.append ? (state.files.get(this.uri) ?? "") : "") + text);
    }
    moveSync(destination: File) {
      if (state.failMoveOnce) {
        state.failMoveOnce = false;
        throw new Error("busy");
      }
      state.files.set(destination.uri, state.files.get(this.uri) ?? "");
      state.files.delete(this.uri);
    }
  }
  return { Directory, File, Paths: { document: "documents", cache: "cache" } };
});

vi.mock("expo-sharing", () => ({
  isAvailableAsync: async () => true,
  shareAsync: async (uri: string) => {
    state.sharedUris.push(uri);
  },
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: vi.fn() },
  Platform: { OS: "ios" },
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "00000000-test" }));
vi.mock("expo-application", () => ({ nativeBuildVersion: "42" }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1.2.3" } } }));
vi.mock("expo-device", () => ({ osName: "iOS", osVersion: "26.5", modelName: "iPhone" }));
vi.mock("expo-updates", () => ({
  get isEnabled() {
    return state.updatesEnabled;
  },
  updateId: null,
  readLogEntriesAsync: async () => state.updateLogEntries,
}));

const HOOK_KEY = Symbol.for("t3.mobile.deviceLog.hook");
const MARKER = "documents/device-log/enabled";
const CURRENT = "documents/device-log/current.log";
const LEVELS = ["debug", "log", "info", "warn", "error"] as const;
const originals = LEVELS.map((level) => console[level]);
let warnSpy: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;

beforeEach(() => {
  vi.resetModules();
  delete (globalThis as Record<PropertyKey, unknown>)[HOOK_KEY];
  state.files.clear();
  state.failWrites = false;
  state.failMoveOnce = false;
  state.excludedUris = [];
  state.nativeLogs = "";
  state.updatesEnabled = false;
  state.updateLogEntries = [];
  state.sharedUris = [];
  warnSpy = vi.fn<(...args: unknown[]) => void>();
  console.warn = warnSpy;
  vi.stubGlobal("ErrorUtils", { getGlobalHandler: () => vi.fn(), setGlobalHandler: vi.fn() });
});

afterEach(() => {
  LEVELS.forEach((level, index) => {
    console[level] = originals[index]!;
  });
  delete (globalThis as Record<PropertyKey, unknown>)[HOOK_KEY];
  vi.unstubAllGlobals();
});

describe("deviceLogFormat", () => {
  const AT = new Date("2026-12-05T08:30:05.000Z");

  it("formats errors with causes, cycles, bounded payloads, and redacts secret keys", () => {
    const shared = { id: "env-1" };
    const payload: Record<string, unknown> = {
      first: shared,
      second: shared,
      accessTokens: ["a"],
      wsTicket: "t1",
      dpop: "p1",
      tokens: 1200,
      bytes: new Uint8Array(5_000_000),
    };
    payload.self = payload;
    const err = new Error("boom", { cause: new Error("root") });
    const line = formatDeviceLogLine("error", [err, payload], AT);
    expect(line).toContain("Caused by: Error: root");
    expect(line).toContain('"first":{"id":"env-1"}');
    expect(line).toContain('"second":{"id":"env-1"}');
    expect(line).toContain('"self":"[Circular]"');
    expect(line).toContain('"accessTokens":"[redacted]"');
    expect(line).toContain('"wsTicket":"[redacted]"');
    expect(line).toContain('"dpop":"[redacted]"');
    expect(line).toContain('"tokens":1200');
    expect(line).toContain("[Uint8Array 5000000 bytes]");
    expect(formatDeviceLogExportFilename(AT)).toBe("t3-code-log-20261205-083005.txt");
  });

  it("redacts headers, cookies, userinfo, JWTs, and query secrets without hurting prose", () => {
    const raw = [
      "Authorization: Bearer short123",
      "Cookie: sid=abc",
      "DPoP eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl",
      "https://alice:hunter2@relay.example/ws?wsTicket=abc&env=home",
      "exit code=1 basic auth failed; DPoP proof rejected",
    ].join("\n");
    expect(redactDeviceLogText(raw)).toBe(
      [
        "Authorization: Bearer [redacted]",
        "Cookie: [redacted]",
        "DPoP [redacted]",
        "https://alice:[redacted]@relay.example/ws?wsTicket=[redacted]&env=home",
        "exit code=1 basic auth failed; DPoP proof rejected",
      ].join("\n"),
    );
  });
});

describe("deviceLog sink & Effect bridge", () => {
  it("stays idle without marker, starts on marker with backup exclusion, and stops cleanly", async () => {
    const before = LEVELS.map((level) => console[level]);
    const idle = await import("./deviceLog");
    expect(idle.deviceLogEnabled()).toBe(false);
    expect(LEVELS.map((level) => console[level])).toEqual(before);

    vi.resetModules();
    state.files.set(MARKER, "");
    const active = await import("./deviceLog");
    console.warn("[relay] retry", 3);
    expect(state.excludedUris).toContain("documents/device-log");
    expect(state.files.get(CURRENT)).toContain("WARN  [relay] retry 3\n");
    expect(warnSpy).toHaveBeenCalledWith("[relay] retry", 3);

    active.setDeviceLogEnabled(false);
    console.warn("after");
    expect(state.files.has(MARKER)).toBe(false);
    expect(state.files.get(CURRENT)).not.toContain("after");
  });

  it("recovers from rotation and write failures, and exports redacted crashes + native logs", async () => {
    state.files.set(MARKER, "");
    state.failMoveOnce = true;
    state.updatesEnabled = true;
    state.updateLogEntries = [
      {
        timestamp: Date.parse("2026-12-05T08:00:00.000Z"),
        code: "JSRuntimeError",
        level: "fatal",
        message: "ErrorRecovery fatal exception: \nDescription: Unhandled JS Exception: Boom",
      },
    ];
    state.nativeLogs =
      "2026-12-05T08:00:01.000Z ERROR [native:com.t3tools] Authorization: Bearer secret123";

    const mod = await import("./deviceLog");
    for (let index = 0; index < 600; index++) console.warn("x".repeat(1_990));
    expect(state.files.get(CURRENT)?.length).toBeLessThan(1_000_000);

    state.failWrites = true;
    expect(() => console.warn("lost")).not.toThrow();
    state.failWrites = false;

    const exported = await mod.buildDeviceLogExportText();
    expect(exported).toContain("--- App log ---");
    expect(exported).toContain("--- Startup crashes (last 7 days) ---");
    expect(exported).toContain("--- Native process log (current launch) ---");
    expect(exported).toContain("Authorization: Bearer [redacted]");
    expect(await mod.shareDeviceLog("Share app log")).toBe("shared");
    expect(state.sharedUris[0]).toMatch(
      /^cache\/device-log-exports\/t3-code-log-\d{8}-\d{6}\.txt$/,
    );
  });

  it.live(
    "captures Effect logs once with true levels and records connection spans + RPC failures",
    () =>
      Effect.gen(function* () {
        state.files.set(MARKER, "");
        const { flushDeviceLog } = yield* Effect.promise(() => import("./deviceLog"));
        const { layerDeviceLogEffect } = yield* Effect.promise(() => import("./deviceLogEffect"));
        const logSpy = vi.fn<(...args: unknown[]) => void>();
        console.log = logSpy;

        yield* Effect.gen(function* () {
          yield* Effect.logDebug("relay debug");
          yield* Effect.logWarning("socket stalled");
          yield* Effect.annotateCurrentSpan({ route: "direct" }).pipe(
            Effect.withSpan("ConnectionDriver.preflight"),
          );
          yield* Effect.void.pipe(Effect.withSpan("EnvironmentSupervisor.setState"));
          yield* Effect.fail({ _tag: "TransportError", message: "offline" }).pipe(
            Effect.withSpan("EnvironmentRpc.runStream"),
            Effect.ignore,
          );
        }).pipe(Effect.provide(layerDeviceLogEffect));

        flushDeviceLog();
        const log = state.files.get(CURRENT) ?? "";
        expect(log).toContain("DEBUG [effect#");
        expect(log).toContain("WARN  [effect#");
        expect(log).toContain("INFO  [span] ConnectionDriver.preflight ok ");
        expect(log).not.toContain("EnvironmentSupervisor.setState ok");
        expect(log).toContain("WARN  [span] EnvironmentRpc.runStream fail ");
        expect(log).toContain("TransportError: offline");
        expect(log.match(/socket stalled/g)?.length).toBe(1);
        expect(logSpy).toHaveBeenCalled();
      }),
  );
});
