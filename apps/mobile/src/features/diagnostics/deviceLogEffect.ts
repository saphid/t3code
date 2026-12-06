import { RelayClientTracer } from "@t3tools/shared/relayTracing";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";

import {
  deviceLogEnabled,
  withDeviceLogConsoleSuppressed,
  writeDeviceLog,
} from "./deviceLogBridge";
import type { DeviceLogLevel } from "./deviceLogFormat";

const SPAN_PREFIXES = [
  "relay.",
  "environment.",
  "ConnectionDriver.",
  "EnvironmentSupervisor.",
  "EnvironmentRegistry.",
  "clientRuntime.",
] as const;
const NOISY_OK_SPANS = new Set([
  "EnvironmentSupervisor.setState",
  "EnvironmentSupervisor.reportProgress",
]);

const shouldLogOk = (name: string) =>
  !NOISY_OK_SPANS.has(name) && SPAN_PREFIXES.some((prefix) => name.startsWith(prefix));

const mapLevel = (level: string): DeviceLogLevel =>
  level === "Fatal" || level === "Error"
    ? "error"
    : level === "Warn"
      ? "warn"
      : level === "Info"
        ? "info"
        : level === "Debug" || level === "Trace"
          ? "debug"
          : "log";

function summarizeFailure(cause: Cause.Cause<unknown>): string {
  if (cause.reasons.some((reason) => Cause.isDieReason(reason))) return Cause.pretty(cause);
  const parts = cause.reasons.filter(Cause.isFailReason).map(({ error }) => {
    if (typeof error === "string") return error;
    if (typeof error === "object" && error !== null) {
      const tag = Reflect.get(error, "_tag");
      const msg = Reflect.get(error, "message");
      const name = typeof tag === "string" ? tag : error instanceof Error ? error.name : "Error";
      return typeof msg === "string" && msg ? `${name}: ${msg}` : name;
    }
    return String(error);
  });
  return parts.length > 0 ? parts.join("; ") : Cause.pretty(cause);
}

const effectLogger = Logger.make((options) => {
  if (deviceLogEnabled()) {
    const messages = Array.isArray(options.message) ? options.message : [options.message];
    const annotations = options.fiber.getRef(References.CurrentLogAnnotations);
    writeDeviceLog(mapLevel(options.logLevel), [
      `[effect#${options.fiber.id}]`,
      ...messages,
      ...(options.cause.reasons.length > 0 ? [Cause.pretty(options.cause)] : []),
      ...(Object.keys(annotations).length > 0 ? [annotations] : []),
    ]);
  }
  withDeviceLogConsoleSuppressed(() => Logger.defaultLogger.log(options));
});

function wrapTracer(delegate: Tracer.Tracer): Tracer.Tracer {
  return Tracer.make({
    span(options) {
      const span = delegate.span(options);
      if (!deviceLogEnabled()) return span;
      const attrs: Record<string, unknown> = {};
      const origAttr = span.attribute.bind(span);
      const origEnd = span.end.bind(span);
      span.attribute = (key, value) => {
        attrs[key] = value;
        origAttr(key, value);
      };
      span.end = (endTime, exit) => {
        origEnd(endTime, exit);
        if (!deviceLogEnabled()) return;
        const ok = Exit.isSuccess(exit);
        if (ok && !shouldLogOk(options.name)) return;
        const ms = Math.max(0, Math.round(Number(endTime - span.status.startTime) / 1_000_000));
        const hasAttrs = Object.keys(attrs).length > 0;
        if (ok) {
          writeDeviceLog(
            "info",
            hasAttrs
              ? [`[span] ${options.name} ok ${ms}ms`, attrs]
              : [`[span] ${options.name} ok ${ms}ms`],
          );
        } else if (!Cause.hasInterruptsOnly(exit.cause)) {
          const summary = summarizeFailure(exit.cause);
          writeDeviceLog(
            "warn",
            hasAttrs
              ? [`[span] ${options.name} fail ${ms}ms`, attrs, summary]
              : [`[span] ${options.name} fail ${ms}ms`, summary],
          );
        }
      };
      return span;
    },
    ...(delegate.context ? { context: delegate.context } : {}),
  });
}

export const layerDeviceLogEffect = Layer.mergeAll(
  Logger.layer([effectLogger, Logger.tracerLogger], { mergeWithExisting: false }),
  Layer.effect(Tracer.Tracer, Effect.map(Tracer.Tracer, wrapTracer)),
  Layer.effect(
    References.MinimumLogLevel,
    Effect.sync(() => (deviceLogEnabled() ? "Debug" : "Info")),
  ),
);

export const layerDeviceLogRelayTap = Layer.effect(
  RelayClientTracer,
  Effect.map(RelayClientTracer, Option.map(wrapTracer)),
);
