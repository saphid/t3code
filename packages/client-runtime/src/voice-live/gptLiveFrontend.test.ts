import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  VoiceLiveSessionId,
  type VoiceBridgeSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type {
  VoiceLiveBridgeTransport,
  VoiceLiveFrontendEvent,
  VoiceLiveMediaTrack,
  VoiceLiveRtcDataChannel,
  VoiceLiveRtcPeerConnection,
} from "./frontend.ts";
import { createGptLiveFrontend } from "./gptLiveFrontend.ts";
import { createMobileVoiceSession, type MobileVoiceTransport } from "./mobile.ts";

const BASE_SNAPSHOT: VoiceBridgeSnapshot = {
  revision: 1,
  capturedAt: IsoDateTime.make("2026-12-19T10:00:00.000Z"),
  activeProjectId: ProjectId.make("proj-api"),
  projects: [
    {
      projectId: ProjectId.make("proj-api"),
      title: "API Service",
      workspaceBasename: "api-service",
      active: true,
    },
  ],
  threads: [],
  pendingConfirmations: [],
};

const makeFakeRtc = () => {
  const sent: Array<Record<string, unknown>> = [];
  let channel: VoiceLiveRtcDataChannel | undefined;

  const pc: VoiceLiveRtcPeerConnection = {
    connectionState: "connected",
    ontrack: null,
    onconnectionstatechange: null,
    createDataChannel: () => {
      channel = {
        send: (data) => {
          sent.push(JSON.parse(data) as Record<string, unknown>);
        },
        close: vi.fn(),
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      return channel;
    },
    createOffer: async () => ({ type: "offer", sdp: "v=0\r\nfake-offer" }),
    setLocalDescription: async () => undefined,
    setRemoteDescription: async () => undefined,
    addTrack: vi.fn(),
    close: vi.fn(),
  };

  const deliver = (event: Record<string, unknown>) => {
    channel?.onmessage?.({ data: JSON.stringify(event) });
  };

  return { pc, sent, deliver };
};

describe("createGptLiveFrontend (recorded GPT-Live protocol fixture)", () => {
  it("releases a session minted after End without connecting it", async () => {
    const rtc = makeFakeRtc();
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closed: Array<string> = [];
    const frontend = createGptLiveFrontend({
      createPeerConnection: () => rtc.pc,
      transport: {
        startSession: async () => {
          requested.resolve();
          await release.promise;
          return {
            sessionId: VoiceLiveSessionId.make("late-session"),
            frontendKind: "gpt-live",
            answerSdp: "v=0\r\n",
            snapshot: BASE_SNAPSHOT,
          };
        },
        closeSession: async ({ sessionId }) => {
          closed.push(sessionId);
          return { closed: true };
        },
        executeTool: () => Promise.reject(new Error("Unexpected tool call")),
      },
    });
    const starting = frontend.start();
    await requested.promise;
    const closing = frontend.close();
    rtc.deliver({ type: "session.closed" });
    await closing;
    release.resolve();
    await expect(starting).rejects.toThrow();
    expect(closed).toEqual(["late-session"]);
  });

  it("runs delegation tool round-trip, deduplicates call ids, relays spoken hand-backs, and closes cleanly", async () => {
    const rtc = makeFakeRtc();
    const audioTrack: VoiceLiveMediaTrack = {
      kind: "audio",
      enabled: true,
      stop: vi.fn(),
    };
    const executedCalls: Array<{ callId: string; name: string; argumentsJson: string }> = [];
    const closedSessions: Array<string> = [];

    const transport: VoiceLiveBridgeTransport = {
      startSession: async (input) => {
        expect(input.offerSdp).toBe("v=0\r\nfake-offer");
        return {
          sessionId: VoiceLiveSessionId.make("live-fixture-1"),
          frontendKind: "gpt-live",
          answerSdp: "v=0\r\nfake-answer",
          snapshot: BASE_SNAPSHOT,
        };
      },
      executeTool: async (input) => {
        executedCalls.push({
          callId: input.callId,
          name: input.name,
          argumentsJson: input.argumentsJson,
        });
        return {
          callId: input.callId,
          outputJson: JSON.stringify({ ok: true, spoken: "Sent your message to Fix auth." }),
          snapshot: { ...BASE_SNAPSHOT, revision: 2 },
        };
      },
      closeSession: async (input) => {
        closedSessions.push(input.sessionId);
        return { closed: true };
      },
    };

    const frontend = createGptLiveFrontend({
      transport,
      createPeerConnection: () => rtc.pc,
      audioTrack,
      closeGraceMs: 50,
    });

    const events: Array<VoiceLiveFrontendEvent> = [];
    frontend.onEvent((event) => events.push(event));

    // Start session and deliver recorded `session.started` once remote SDP is set.
    const startPromise = frontend.start();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    rtc.deliver({ type: "session.started", session: { id: "live-fixture-1" } });
    const started = await startPromise;
    expect(started.sessionId).toBe("live-fixture-1");

    // Recorded transcript deltas + delegated function call (with duplicate item delivery).
    rtc.deliver({ type: "session.input_transcript.delta", delta: "Tell the auth thread " });
    rtc.deliver({ type: "session.input_transcript.delta", delta: "to add tests." });
    rtc.deliver({
      type: "session.delegation.created",
      delegation: { id: "del-1", response_id: "resp-1" },
    });
    rtc.deliver({
      type: "response.event",
      delegation_id: "del-1",
      event: { type: "response.created", response: { id: "resp-1" } },
    });
    const callItem = {
      type: "function_call",
      call_id: "call-1",
      name: "voice_send_to_thread",
      arguments: JSON.stringify({ thread: "the auth thread", message: "Add tests" }),
    };
    rtc.deliver({
      type: "response.event",
      delegation_id: "del-1",
      event: { type: "response.output_item.done", response_id: "resp-1", item: callItem },
    });
    // Duplicate delivery on completion output must NOT run the tool twice.
    rtc.deliver({
      type: "response.event",
      delegation_id: "del-1",
      event: {
        type: "response.completed",
        response: { id: "resp-1", output: [callItem] },
      },
    });

    await vi.waitFor(() => {
      expect(rtc.sent.some((frame) => frame.type === "response.create")).toBe(true);
    });

    expect(executedCalls).toHaveLength(1);
    expect(executedCalls[0]?.name).toBe("voice_send_to_thread");
    const toolOutputFrame = rtc.sent.find((frame) => frame.type === "response.item.create");
    expect(toolOutputFrame).toBeDefined();

    // Unsolicited bridge hand-back relays silent context + spoken commentary, dropping stale revisions.
    frontend.handleBridgeEvent({
      type: "spoken_update",
      update: {
        kind: "handback",
        revision: 3,
        threadId: ThreadId.make("thread-auth"),
        spoken: "Fix auth finished. Added unit tests and all passed.",
        silentContext: "Workspace snapshot (rev 3)",
      },
      snapshot: { ...BASE_SNAPSHOT, revision: 3 },
    });
    frontend.handleBridgeEvent({
      type: "spoken_update",
      update: {
        kind: "handback",
        revision: 2,
        threadId: ThreadId.make("thread-auth"),
        spoken: "Stale update should be dropped.",
      },
      snapshot: { ...BASE_SNAPSHOT, revision: 2 },
    });

    const commentaryFrames = rtc.sent.filter((frame) => frame.type === "session.commentary.append");
    expect(commentaryFrames).toHaveLength(1);
    expect(commentaryFrames[0]?.delegation_id).toBeNull();
    expect(commentaryFrames[0]?.content).toBe(
      "Fix auth finished. Added unit tests and all passed.",
    );

    // Mute toggles underlying audio track.
    frontend.setMuted(true);
    expect(audioTrack.enabled).toBe(false);

    // Clean close sends `session.close`, handles `session.closed`, stops track, and closes server session.
    const closePromise = frontend.close("user_ended");
    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    rtc.deliver({
      type: "response.event",
      delegation_id: "del-2",
      event: {
        type: "response.output_item.done",
        response_id: "resp-2",
        item: { ...callItem, call_id: "late-call" },
      },
    });
    expect(executedCalls).toHaveLength(1);
    rtc.deliver({ type: "session.closed", reason: "client_closed" });
    await closePromise;

    expect(rtc.sent.some((frame) => frame.type === "session.close")).toBe(true);
    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    expect(closedSessions).toEqual(["live-fixture-1"]);
    expect(events.some((event) => event.type === "transcript" && event.speaker === "user")).toBe(
      true,
    );
  });
});

describe("mobile voice sessions", () => {
  const project = ProjectId.make("mobile-project");
  const result = {
    sessionId: VoiceLiveSessionId.make("mobile-call"),
    frontendKind: "gpt-live",
    answerSdp: "v=0\r\n",
    snapshot: BASE_SNAPSHOT,
  } as const;
  function transport() {
    return {
      startSession: vi.fn<MobileVoiceTransport["startSession"]>(async () => result),
      executeTool: vi.fn<MobileVoiceTransport["executeTool"]>(async ({ callId }) => ({
        callId,
        outputJson: "{}",
        snapshot: BASE_SNAPSHOT,
      })),
      closeSession: vi.fn<MobileVoiceTransport["closeSession"]>(async () => ({ closed: true })),
      subscribe: vi.fn<MobileVoiceTransport["subscribe"]>(() => vi.fn()),
    };
  }
  const offer = (generation: number) =>
    JSON.stringify({ generation, type: "offer", sdp: "v=0\r\n" });
  it("drops cancelled microphone grants and releases a late session without touching the retry", async () => {
    const rpc = transport();
    const post = vi.fn();
    const permission = Promise.withResolvers<boolean>();
    const getPermission = vi
      .fn(async () => true)
      .mockResolvedValueOnce(false)
      .mockReturnValueOnce(permission.promise);
    const voice = createMobileVoiceSession(rpc, project, getPermission);
    await voice.start();
    expect(voice.getSnapshot()).toEqual({ phase: "error", error: "permission" });
    const granting = voice.start();
    voice.end();
    permission.resolve(true);
    await granting;
    expect(voice.getSnapshot().phase).toBe("idle");
    await voice.start();
    const delayed = Promise.withResolvers<typeof result>();
    rpc.startSession.mockReturnValueOnce(delayed.promise);
    const old = voice.receive(offer(3), post);
    voice.end();
    await voice.start();
    await voice.receive(offer(4), post);
    const late = VoiceLiveSessionId.make("cancelled-call");
    delayed.resolve({ ...result, sessionId: late });
    await old;
    expect(rpc.closeSession).toHaveBeenCalledExactlyOnceWith({
      sessionId: late,
      reason: "mobile_closed",
    });
    expect(rpc.startSession).toHaveBeenCalledWith({
      activeProjectId: project,
      offerSdp: "v=0\r\n",
    });
    expect(voice.getSnapshot()).toMatchObject({ phase: "connecting", generation: 4 });
    voice.end();
  });
  it("accepts tools only for the live call and stops messages when the app backgrounds", async () => {
    const rpc = transport();
    const post = vi.fn();
    const voice = createMobileVoiceSession(rpc, project, async () => true);
    const tool = (generation: number) =>
      JSON.stringify({
        generation,
        type: "tool",
        callId: "status",
        name: "voice_status",
        argumentsJson: "{}",
        sessionId: "other",
      });
    await voice.start();
    await voice.receive(offer(1), post);
    await voice.receive(tool(1), post);
    await voice.receive(JSON.stringify({ generation: 1, type: "live" }), post);
    await voice.receive(tool(0), post);
    expect(rpc.executeTool).not.toHaveBeenCalled();
    const delayed =
      Promise.withResolvers<Awaited<ReturnType<MobileVoiceTransport["executeTool"]>>>();
    rpc.executeTool.mockReturnValueOnce(delayed.promise);
    const pending = voice.receive(tool(1), post);
    expect(rpc.executeTool).toHaveBeenCalledExactlyOnceWith({
      sessionId: result.sessionId,
      callId: "status",
      name: "voice_status",
      argumentsJson: "{}",
    });
    voice.toggleMute();
    expect(voice.getSnapshot()).toMatchObject({ phase: "live", muted: true });
    voice.background();
    voice.end();
    expect(rpc.closeSession).toHaveBeenCalledTimes(1);
    expect(rpc.subscribe.mock.results[0]?.value).toHaveBeenCalledOnce();
    post.mockClear();
    delayed.resolve({ callId: "status", outputJson: "{}", snapshot: BASE_SNAPSHOT });
    await pending;
    rpc.subscribe.mock.calls[0]?.[1]({
      type: "context_update",
      snapshot: BASE_SNAPSHOT,
      silentContext: "stale",
    });
    expect(post).not.toHaveBeenCalled();
    expect(voice.getSnapshot().phase).toBe("idle");
  });
});
