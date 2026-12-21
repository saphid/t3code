import {
  type EnvironmentId,
  type ProjectId,
  VoiceBridgeError,
  type VoiceBridgeSessionEvent,
  VoiceBridgeToolName,
  type VoiceLiveExecuteToolResult,
  type VoiceLiveSessionId,
  type VoiceLiveStartSessionResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import type { EnvironmentServerConfig } from "../connection/presentation.ts";
import { runAtomCommand, type AtomCommandResult } from "../state/runtime.ts";
import type { createVoiceLiveEnvironmentAtoms } from "./atoms.ts";
import type { VoiceLiveBridgeTransport } from "./frontend.ts";

export const voiceAgentTitle = msg("Voice agent (GPT-Live)");
export const voiceAgentDescription = msg(
  "Talk to your threads. Audio and workspace context go to OpenAI using this environment’s Voice key. Charges may apply.",
);
const voiceLabels = {
  start: msg("Start voice"),
  connecting: msg("Connecting…"),
  live: msg("Listening"),
  muted: msg("Muted"),
  mute: msg("Mute"),
  unmute: msg("Unmute"),
  end: msg("End"),
  retry: msg("Retry"),
  permission: msg("Microphone access is required for voice input."),
  key: msg("Check the OpenAI key in Settings → Voice."),
  failed: msg("Voice connection failed. Try again."),
};

export const canStartLiveVoice = (
  config: EnvironmentServerConfig | null | undefined,
  connected: boolean,
  canOperate: boolean,
) =>
  connected &&
  canOperate &&
  config?.environment.capabilities.voiceLive === true &&
  config.settings.voiceLiveEnabled === true;

export const voiceDocumentOrigin = "https://voice.t3.invalid/";

export function voiceDocument(script: string, generation: number) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; media-src blob:; base-uri 'none'; form-action 'none'"><body><script>${script.replaceAll(/<\/script/gi, "<\\/script")}\nwindow.T3VoiceStream.start(${generation});</script></body>`;
}

const generation = Schema.Number;
const documentMessage = Schema.Union([
  Schema.Struct({
    generation,
    type: Schema.Literal("offer"),
    sdp: Schema.String.check(Schema.isMaxLength(200_000)),
  }),
  Schema.Struct({
    generation,
    type: Schema.Literal("tool"),
    name: Schema.String,
    callId: Schema.String.check(Schema.isMaxLength(256)),
    argumentsJson: Schema.String.check(Schema.isMaxLength(64_000)),
  }),
  Schema.Struct({ generation, type: Schema.Literals(["live", "closed", "permission", "failed"]) }),
]);
export type VoiceDocumentMessage = typeof documentMessage.Type;
const parse = Schema.decodeUnknownOption(Schema.fromJsonString(documentMessage));

export type VoiceHostMessage = { readonly generation: number } & (
  | { readonly type: "answer"; readonly result: VoiceLiveStartSessionResult }
  | { readonly type: "result"; readonly result: VoiceLiveExecuteToolResult }
  | { readonly type: "event"; readonly event: VoiceBridgeSessionEvent }
  | { readonly type: "mute"; readonly muted: boolean }
  | { readonly type: "end" }
);

export interface MobileVoiceTransport extends VoiceLiveBridgeTransport {
  subscribe(
    sessionId: VoiceLiveSessionId,
    onEvent: (event: VoiceBridgeSessionEvent) => void,
    onError: () => void,
  ): () => void;
}

function unwrap<A, E>(result: AtomCommandResult<A, E>) {
  if (AsyncResult.isFailure(result)) throw Cause.squash(result.cause);
  return result.value;
}

export function mobileVoiceTransport(
  registry: AtomRegistry.AtomRegistry,
  rpc: ReturnType<typeof createVoiceLiveEnvironmentAtoms>,
  environmentId: EnvironmentId,
): MobileVoiceTransport {
  return {
    startSession: async (input) =>
      unwrap(
        await runAtomCommand(
          registry,
          rpc.startSession,
          { environmentId, input },
          { reportFailure: false },
        ),
      ),
    executeTool: async (input) =>
      unwrap(
        await runAtomCommand(
          registry,
          rpc.executeTool,
          { environmentId, input },
          { reportFailure: false },
        ),
      ),
    closeSession: async (input) =>
      unwrap(
        await runAtomCommand(
          registry,
          rpc.closeSession,
          { environmentId, input },
          { reportFailure: false },
        ),
      ),
    subscribe(sessionId, onEvent, onError) {
      return registry.subscribe(
        rpc.events({ environmentId, input: { sessionId } }),
        (result) => {
          if (AsyncResult.isFailure(result)) onError();
          else if (AsyncResult.isSuccess(result)) onEvent(result.value);
        },
        { immediate: true },
      );
    },
  };
}

type VoiceFailure = "permission" | "key" | "failed";
type MobileVoiceState =
  | { readonly phase: "idle" }
  | { readonly phase: "error"; readonly error: VoiceFailure }
  | { readonly phase: "requesting" }
  | { readonly phase: "connecting" | "live"; readonly generation: number; readonly muted: boolean };

interface Call {
  readonly generation: number;
  readonly abort: AbortController;
  post?: (message: VoiceHostMessage) => void;
  sessionId?: VoiceLiveSessionId;
  unsubscribe?: () => void;
  timeout?: ReturnType<typeof setTimeout>;
}

export function voiceControls(state: MobileVoiceState) {
  const label = voiceLabels;
  const live = state.phase === "live";
  const idle = state.phase === "idle" || state.phase === "error";
  return {
    start: idle ? (state.phase === "error" ? label.retry : label.start) : null,
    error: state.phase === "error" ? label[state.error] : null,
    status: live ? (state.muted ? label.muted : label.live) : label.connecting,
    mute: live ? (state.muted ? label.unmute : label.mute) : null,
    end: label.end,
  };
}

const isBridgeError = Schema.is(VoiceBridgeError);
const isTool = Schema.is(VoiceBridgeToolName);

export function createMobileVoiceSession(
  transport: MobileVoiceTransport,
  projectId: ProjectId,
  requestPermission: (signal: AbortSignal) => Promise<boolean>,
) {
  let sequence = 0;
  let active: Call | undefined;
  let state: MobileVoiceState = { phase: "idle" };
  const listeners = new Set<() => void>();
  const update = (next: MobileVoiceState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const release = (sessionId: VoiceLiveSessionId) => {
    void transport.closeSession({ sessionId, reason: "mobile_closed" }).catch(() => undefined);
  };
  function finish(call: Call, error?: VoiceFailure) {
    if (active !== call) return;
    active = undefined;
    clearTimeout(call.timeout);
    call.abort.abort();
    call.unsubscribe?.();
    if (call.sessionId !== undefined) release(call.sessionId);
    call.post?.({ generation: call.generation, type: "end" });
    update(error ? { phase: "error", error } : { phase: "idle" });
  }
  async function start() {
    if (active) return;
    const call: Call = { generation: ++sequence, abort: new AbortController() };
    active = call;
    update({ phase: "requesting" });
    const allowed = await requestPermission(call.abort.signal).catch(() => false);
    if (active !== call) return;
    if (!allowed) {
      finish(call, "permission");
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-timers -- A missing WebView load or handshake must release the native call without an Effect runtime.
    call.timeout = setTimeout(() => finish(call, "failed"), 55_000);
    update({ phase: "connecting", generation: call.generation, muted: false });
  }
  async function handle(message: VoiceDocumentMessage, post: (message: VoiceHostMessage) => void) {
    const call = active;
    if (!call || call.generation !== message.generation || state.phase === "requesting") return;
    const generation = call.generation;
    switch (message.type) {
      case "permission":
      case "failed":
        finish(call, message.type);
        return;
      case "closed":
        finish(call);
        return;
      case "offer": {
        if (call.post) return;
        call.post = post;
        const result = await transport.startSession({
          offerSdp: message.sdp,
          activeProjectId: projectId,
        });
        // End may win the race while the server still owns an outstanding WebRTC offer.
        if (active !== call) {
          release(result.sessionId);
          return;
        }
        call.sessionId = result.sessionId;
        post({ type: "answer", generation, result });
        return;
      }
      case "live": {
        if (!call.sessionId || state.phase !== "connecting") return;
        clearTimeout(call.timeout);
        update({ phase: "live", generation, muted: false });
        const unsubscribe = transport.subscribe(
          call.sessionId,
          (event) => {
            if (active !== call) return;
            if (event.type === "session_closed") {
              finish(call);
              return;
            }
            post({ type: "event", generation, event });
          },
          () => finish(call, "failed"),
        );
        if (active === call) call.unsubscribe = unsubscribe;
        else unsubscribe();
        return;
      }
      case "tool": {
        if (!call.sessionId || state.phase !== "live") return;
        if (!isTool(message.name)) {
          finish(call, "failed");
          return;
        }
        const result = await transport.executeTool({
          sessionId: call.sessionId,
          callId: message.callId,
          name: message.name,
          argumentsJson: message.argumentsJson,
        });
        if (active === call) post({ type: "result", generation, result });
      }
    }
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    background() {
      // The Android permission activity backgrounds the app before capture starts.
      if (active && state.phase !== "requesting") finish(active);
    },
    start,
    end: () => {
      if (active) finish(active);
    },
    fail: (generation: number) => {
      if (active?.generation === generation) finish(active, "failed");
    },
    receive(raw: string, run: (script: string) => void) {
      const decoded = parse(raw);
      if (decoded._tag === "None") return;
      const call = active;
      if (!call || decoded.value.generation !== call.generation) return;
      return handle(decoded.value, (message) =>
        run(`window.T3VoiceStream.receive(${JSON.stringify(message)});true;`),
      ).catch((error: unknown) => {
        const key =
          isBridgeError(error) &&
          ["missing-key", "unreadable-key", "rejected-key"].includes(error.reason);
        finish(call, key ? "key" : "failed");
      });
    },
    toggleMute() {
      if (!active || state.phase !== "live") return;
      const muted = !state.muted;
      active.post?.({ type: "mute", generation: active.generation, muted });
      update({ ...state, muted });
    },
  };
}
