import type { VoiceLiveExecuteToolResult, VoiceLiveStartSessionResult } from "@t3tools/contracts";
import { createGptLiveFrontend, defaultPeerConnectionFactory } from "./gptLiveFrontend.ts";
import type { VoiceLiveFrontend } from "./frontend.ts";
import type { VoiceDocumentMessage, VoiceHostMessage } from "./mobile.ts";

declare global {
  interface Window {
    ReactNativeWebView: { postMessage(data: string): void };
    T3VoiceStream: { start: typeof start; receive: typeof receive };
  }
}

let current: number | undefined;
let frontend: VoiceLiveFrontend | undefined;
let answer: ((result: VoiceLiveStartSessionResult) => void) | undefined;
const tools = new Map<string, (result: VoiceLiveExecuteToolResult) => void>();
const audio = document.createElement("audio");
audio.autoplay = true;
audio.setAttribute("playsinline", "");
document.body.append(audio);

function send(message: VoiceDocumentMessage) {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- The native WebView bridge accepts one serialized message.
  window.ReactNativeWebView.postMessage(JSON.stringify(message));
}

function end() {
  current = undefined;
  tools.clear();
  answer = undefined;
  audio.pause();
  audio.srcObject = null;
  void frontend?.close();
  frontend = undefined;
}

function receive(message: VoiceHostMessage) {
  if (message.generation !== current) return;
  switch (message.type) {
    case "answer":
      answer?.(message.result);
      answer = undefined;
      break;
    case "result":
      tools.get(message.result.callId)?.(message.result);
      tools.delete(message.result.callId);
      break;
    case "mute":
      frontend?.setMuted(message.muted);
      break;
    case "event":
      frontend?.handleBridgeEvent(message.event);
      break;
    case "end":
      end();
      break;
  }
}

async function start(generation: number) {
  current = generation;
  const stream = await navigator.mediaDevices?.getUserMedia({ audio: true }).catch(() => null);
  const track = stream?.getAudioTracks()[0];
  for (const item of stream?.getTracks() ?? [])
    if (item !== track || current !== generation) item.stop();
  if (current !== generation) return;
  if (!track) {
    send({ type: "permission", generation });
    return;
  }
  const call = createGptLiveFrontend({
    createPeerConnection: defaultPeerConnectionFactory,
    audioTrack: track,
    transport: {
      startSession: ({ offerSdp }) =>
        new Promise((resolve) => {
          answer = resolve;
          send({ generation, type: "offer", sdp: offerSdp });
        }),
      executeTool: ({ name, callId, argumentsJson }) =>
        new Promise((resolve) => {
          tools.set(callId, resolve);
          send({ generation, type: "tool", callId, argumentsJson, name });
        }),
      closeSession: async () => ({ closed: true }),
    },
  });
  frontend = call;
  call.onEvent((event) => {
    if (current !== generation) return;
    if (event.type === "remote_track") {
      audio.srcObject = new MediaStream([event.track as MediaStreamTrack]);
      void audio.play().catch(() => {
        if (current === generation) send({ type: "failed", generation });
      });
    }
    if (
      event.type === "state" &&
      (event.state === "live" || event.state === "closed" || event.state === "error")
    ) {
      send({ generation, type: event.state === "error" ? "failed" : event.state });
    }
  });
  await call.start().catch(() => {
    if (current === generation) send({ type: "failed", generation });
  });
}

window.T3VoiceStream = { start, receive };
window.addEventListener("pagehide", () => {
  if (current !== undefined) send({ type: "closed", generation: current });
  end();
});
