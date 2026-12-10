import { AppState } from "react-native";

import { uuidv4 } from "../../lib/uuid";

// Inlined at bundle time; only private builds set them, so store builds never upload.
const UPLOAD_URL = process.env.EXPO_PUBLIC_T3_DEVICE_LOG_UPLOAD_URL?.trim() || null;
const UPLOAD_TOKEN = process.env.EXPO_PUBLIC_T3_DEVICE_LOG_UPLOAD_TOKEN?.trim() || null;
const MAX_QUEUE_CHARS = 2_000_000;
const MAX_BATCH_CHARS = 256_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;

const session = uuidv4();
let device = "unknown";
let queue: string[] = [];
let queuedChars = 0;
let sending = 0;
let dropped = 0;
let seq = 0;
let failures = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let listening = false;

export const deviceLogUploadConfigured = () => UPLOAD_URL !== null;

export function setDeviceLogUploadDevice(id: string) {
  device = id;
}

/** Queues already-redacted log text for the collector. Text written while offline waits here. */
export function enqueueDeviceLogUpload(text: string) {
  if (UPLOAD_URL === null || text.length === 0) return;
  listen();
  queue.push(text);
  queuedChars += text.length;
  // Drop the oldest unsent text, never a batch already on the wire.
  while (queuedChars > MAX_QUEUE_CHARS && queue.length > sending + 1) {
    const [removed] = queue.splice(sending, 1);
    queuedChars -= removed!.length;
    dropped += removed!.length;
  }
  schedule(0);
}

function listen() {
  if (listening) return;
  listening = true;
  AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    failures = 0;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    schedule(0);
  });
}

function schedule(delayMs: number) {
  if (timer !== null || sending > 0 || queue.length === 0) return;
  timer = setTimeout(() => {
    timer = null;
    void send();
  }, delayMs);
}

async function send() {
  if (UPLOAD_URL === null || sending > 0 || queue.length === 0) return;
  let count = 0;
  let chars = 0;
  while (count < queue.length && (count === 0 || chars + queue[count]!.length <= MAX_BATCH_CHARS)) {
    chars += queue[count]!.length;
    count += 1;
  }
  sending = count;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let ok = false;
  try {
    const response = await fetch(UPLOAD_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(UPLOAD_TOKEN ? { authorization: `Bearer ${UPLOAD_TOKEN}` } : {}),
      },
      body: JSON.stringify({
        device,
        session,
        seq,
        dropped,
        sentAt: new Date().toISOString(),
        text: queue.slice(0, count).join(""),
      }),
      signal: controller.signal,
    });
    ok = response.ok;
  } catch {
    ok = false;
  } finally {
    clearTimeout(timeout);
  }
  if (ok) {
    queue = queue.slice(count);
    queuedChars -= chars;
    seq += 1;
    dropped = 0;
    failures = 0;
  } else {
    failures += 1;
  }
  sending = 0;
  schedule(ok ? 0 : Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(failures, 5)));
}
