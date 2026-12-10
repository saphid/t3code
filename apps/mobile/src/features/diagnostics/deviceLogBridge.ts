import type { DeviceLogLevel } from "./deviceLogFormat";

export interface DeviceLogSink {
  readonly isEnabled: () => boolean;
  readonly write: (level: DeviceLogLevel, args: ReadonlyArray<unknown>, flush?: boolean) => void;
  readonly withoutConsole: <T>(fn: () => T) => T;
}

const SINK_KEY = Symbol.for("t3.mobile.deviceLog.sink");
const current = () =>
  (globalThis as Record<PropertyKey, unknown>)[SINK_KEY] as DeviceLogSink | undefined;

export const registerDeviceLogSink = (sink: DeviceLogSink) => {
  (globalThis as Record<PropertyKey, unknown>)[SINK_KEY] = sink;
};
export const deviceLogEnabled = () => current()?.isEnabled() ?? false;
export const writeDeviceLog = (
  level: DeviceLogLevel,
  args: ReadonlyArray<unknown>,
  flush?: boolean,
) => current()?.write(level, args, flush);
const COUNTS_KEY = Symbol.for("t3.mobile.deviceLog.renderCounts");
/** Counts renders of hot components so a stall can be tied to what re-rendered during it. */
export const noteDeviceLogRender = (name: string) => {
  if (!deviceLogEnabled()) return;
  const record = globalThis as Record<PropertyKey, unknown>;
  const counts = (record[COUNTS_KEY] ??= new Map<string, number>()) as Map<string, number>;
  counts.set(name, (counts.get(name) ?? 0) + 1);
};
export const takeDeviceLogRenderCounts = (): ReadonlyMap<string, number> => {
  const record = globalThis as Record<PropertyKey, unknown>;
  const counts = record[COUNTS_KEY] as Map<string, number> | undefined;
  record[COUNTS_KEY] = new Map<string, number>();
  return counts ?? new Map();
};
export const withDeviceLogConsoleSuppressed = <T>(fn: () => T): T => {
  const sink = current();
  return sink ? sink.withoutConsole(fn) : fn();
};
