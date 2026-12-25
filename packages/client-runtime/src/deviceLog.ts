// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Plain calls from UI and class code, outside an Effect runtime.

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { SupervisorConnectionState } from "./connection/model.ts";
import type { EnvironmentCatalogState } from "./state/connections.ts";
import type { EnvironmentShellState } from "./state/environmentShells.ts";

/** One file. It exists only while the log is on, so a launch records from its first line. */
export interface DeviceLogStorage {
  readonly read: () => string | undefined;
  readonly write: (text: string) => void | Promise<void>;
  readonly remove: () => void | Promise<void>;
}

export interface DeviceLogInput {
  readonly storage: DeviceLogStorage;
  /** App version and platform, written at each start. */
  readonly app: string;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly catalog: {
    readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
    readonly stateAtom: (
      id: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  };
  readonly shellStateValueAtom: (id: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
}

const MAX_CHARS = 200_000;
const WRITE_DELAY_MS = 500;

let input: DeviceLogInput | undefined;
let text: string | undefined;
let writeTimer: ReturnType<typeof setTimeout> | undefined;
let stopWatching: (() => void) | undefined;
let storageQueue: Promise<void> = Promise.resolve();

export function startDeviceLog(next: DeviceLogInput): void {
  input = next;
  const saved = next.storage.read();
  if (saved !== undefined) record(next, saved);
}

export const isDeviceLogOn = () => text !== undefined;
export const readDeviceLog = () => text ?? "";

/** Turning the log off deletes it. */
export function setDeviceLogOn(on: boolean): void {
  if (input === undefined || on === isDeviceLogOn()) return;
  if (on) return record(input, "");
  stopWatching?.();
  clearTimeout(writeTimer);
  writeTimer = undefined;
  text = undefined;
  const { storage } = input;
  enqueue(() => storage.remove());
}

/** `detail` keeps only the fields named in `LOGGED_FIELDS` and redacted error messages. */
export function logToDevice(event: string, detail?: unknown): void {
  if (text === undefined) return;
  text += `${new Date().toISOString()} ${event}${detail === undefined ? "" : ` ${describe(detail)}`}\n`;
  if (text.length > MAX_CHARS) text = text.slice(text.indexOf("\n", MAX_CHARS / 4) + 1);
  writeTimer ??= setTimeout(() => {
    writeTimer = undefined;
    const pending = text;
    const storage = input?.storage;
    if (pending !== undefined && storage) enqueue(() => storage.write(pending));
  }, WRITE_DELAY_MS);
}

// In order, so a slow write cannot bring the file back after the log is turned off.
function enqueue(operation: () => void | Promise<void>): void {
  storageQueue = storageQueue.then(operation).catch(() => undefined);
}

function record(source: DeviceLogInput, saved: string): void {
  stopWatching?.();
  text = saved;
  logToDevice(`=== ${source.app}`);
  const { catalog, registry, shellStateValueAtom } = source;
  const last = new Map<EnvironmentId, string>();
  const connectionsAtom = Atom.make((get) =>
    [...get(catalog.catalogValueAtom).entries.values()]
      .filter((entry) => entry.enabled && entry.unsupportedReason === undefined)
      .map((entry) => {
        const environmentId = entry.target.environmentId;
        const state = Option.getOrUndefined(
          AsyncResult.value(get(catalog.stateAtom(environmentId))),
        );
        const shell = get(shellStateValueAtom(environmentId));
        return {
          environmentId,
          network: state?.network,
          phase: state?.phase,
          stage: state?.stage,
          attempt: state?.attempt,
          // A retry keeps the last failure, so it is written once, when the attempt fails.
          error: state?.phase === "connecting" ? undefined : state?.lastFailure,
          list: shell.status,
          threads: Option.getOrUndefined(shell.snapshot)?.threads.length,
        };
      }),
  );
  stopWatching = registry.subscribe(
    connectionsAtom,
    (connections) => {
      for (const connection of connections) {
        const line = describe(connection);
        if (last.get(connection.environmentId) === line) continue;
        last.set(connection.environmentId, line);
        logToDevice("connection", connection);
      }
    },
    { immediate: true },
  );
}

const LOGGED_FIELDS =
  "environmentId threadId messageId traceId network phase stage attempt list threads granted errorCode reason hop via failureCause httpStatus operation commandType error cause".split(
    " ",
  );
// These errors quote the value they could not read, which can be a prompt or a file.
const QUOTES_CONTENT = /schema|parse|syntax|decode/i;

function describe(value: unknown, depth = 0): string {
  if (typeof value === "string") return redact(value);
  if (typeof value !== "object" || value === null) return String(value);
  const parts: string[] = [];
  const tag: unknown = Reflect.get(value, "_tag") ?? (value instanceof Error ? value.name : "");
  if (typeof tag === "string" && tag !== "")
    parts.push(/^[a-z]\w{0,60}$/i.test(tag) ? tag : redact(tag));
  if (value instanceof Error && !QUOTES_CONTENT.test(`${String(tag)} ${value.name}`)) {
    parts.push(redact(value.message));
  }
  for (const key of LOGGED_FIELDS) {
    const field: unknown = Reflect.get(value, key);
    if (field === undefined || field === null) continue;
    if (typeof field !== "object") {
      const isId = key.endsWith("Id") && /^[\w:%.-]{1,200}$/.test(String(field));
      parts.push(`${key}=${isId ? String(field) : redact(String(field))}`);
    } else if (depth < 3) parts.push(`${key}=(${describe(field, depth + 1)})`);
  }
  return parts.join(" ");
}

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/"[^"]*"?|`[^`]*`?|“[^”]*”?|(?<!\w)'[^']*'?/g, "[value]"],
  [/\b[a-z][\w+.-]*:\/\/\S+/gi, "[url]"],
  [/\b(bearer|basic|dpop|pairing code)\s+\S+/gi, "$1 [redacted]"],
  [
    /\b([\w-]*(?:token|secret|password|passphrase|code|key|cookie|authorization))\s*[:=]\s*\S+/gi,
    "$1=[redacted]",
  ],
  [
    /\b([Tt]oken|[Ss]ecret|[Pp]ass(?:word|phrase)|[Cc]ode|[Kk]ey)\s+(?!\d{3}\b)(?=\S*[A-Z\d])\S+/g,
    "$1 [redacted]",
  ],
  [/\S+@\S+/g, "[address]"],
  [/\S*[\\/]\S+/g, "[path]"],
  [/\b(?:[\w-]+\.)+[\w-]+(?::\d+)?|\[?(?:[0-9a-f]{0,4}:){2,}[0-9a-f]*\]?/gi, "[address]"],
  [/(?<![\w+/=-])(?![0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b)[\w+/=-]{24,}/gi, "[redacted]"],
];

/** The first line only: later lines of an error message are where servers put output and stacks. */
function redact(message: string): string {
  const line = message.split("\n", 1)[0]!.slice(0, 2_000);
  return REDACTIONS.reduce((kept, [pattern, by]) => kept.replace(pattern, by), line).slice(0, 300);
}
