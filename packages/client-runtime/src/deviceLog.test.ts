import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  isDeviceLogOn,
  logToDevice,
  readDeviceLog,
  setDeviceLogOn,
  startDeviceLog,
} from "./deviceLog.ts";
import { EMPTY_SHELL_STATE } from "./state/environmentShells.ts";

let file: string | undefined;

const start = () =>
  startDeviceLog({
    storage: {
      read: () => file,
      write: async (text) => {
        file = text;
      },
      remove: async () => {
        file = undefined;
      },
    },
    app: "T3 Code test",
    registry: AtomRegistry.make(),
    catalog: {
      catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
      stateAtom: () => Atom.make(AsyncResult.initial()),
    },
    shellStateValueAtom: () => Atom.make(EMPTY_SHELL_STATE),
  });

describe("deviceLog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    file = undefined;
    start();
  });
  afterEach(() => {
    setDeviceLogOn(false);
    vi.useRealTimers();
  });

  it("records nothing until it is turned on, survives a restart, and deletes itself", async () => {
    logToDevice("before");
    await vi.runAllTimersAsync();
    expect([isDeviceLogOn(), file]).toEqual([false, undefined]);

    setDeviceLogOn(true);
    logToDevice("first launch");
    await vi.runAllTimersAsync();
    start();
    logToDevice("second launch");
    expect(readDeviceLog()).toMatch(/first launch[\s\S]*=== T3 Code test[\s\S]*second launch/);

    setDeviceLogOn(false);
    await vi.runAllTimersAsync();
    expect([isDeviceLogOn(), file]).toEqual([false, undefined]);
  });

  it("stays bounded and keeps the newest lines", () => {
    setDeviceLogOn(true);
    for (let index = 0; index < 5_000; index++) logToDevice(`event ${index}`, "x ".repeat(100));
    expect(readDeviceLog().length).toBeLessThanOrEqual(200_000);
    expect(readDeviceLog()).toContain("event 4999");
  });

  it.each([
    [
      "a pairing link",
      new Error("Could not open https://host.example/pair#token=SECRET"),
      "SECRET",
    ],
    ["a bearer header", new Error("Rejected Authorization: Bearer SECRET"), "SECRET"],
    ["a DPoP proof", new Error("Rejected DPoP SECRET"), "SECRET"],
    ["a numeric code", new Error("pairingCode=493021 expired"), "493021"],
    ["a spoken pairing code", new Error("The pairing code SECRET expired"), "SECRET"],
    ["a JSON secret", new Error('Bad reply {"access_token":"SECRET"}'), "SECRET"],
    ["a cut-off quote", new Error('Could not send "SECRET plan'), "SECRET"],
    ["a long key", new Error("Rejected sk-proj-SECRETabcdefghijklmnopqrstuvwxyz"), "SECRET"],
    ["a home path", new Error("ENOENT: open /home/SECRET/app/.env"), "SECRET"],
    ["a path with spaces", new Error("ENOENT: open /home/me/My SECRET/SECRET.env"), "SECRET.env"],
    ["a bare token", new Error("The token SECRET was rejected"), "SECRET"],
    ["a Windows path", new Error("ENOENT: open C:\\Users\\SECRET\\app"), "SECRET"],
    ["an email", new Error("No account for SECRET@example.com"), "SECRET"],
    ["a machine address", new Error("connect failed 100.64.1.7:3773"), "100.64.1.7"],
    ["a machine name", new Error("lookup SECRET.tail1234.ts.net failed"), "SECRET"],
    ["later lines", new Error("Command failed\nSECRET output"), "SECRET"],
    ["a decode error", new SyntaxError("Unexpected SECRET prompt"), "SECRET"],
    ["an unlisted field", { phase: "error", text: "SECRET", token: "SECRET" }, "SECRET"],
    ["a nested cause", { error: { reason: "Bearer SECRET", prompt: "SECRET" } }, "SECRET"],
  ])("leaves out %s", (_name, detail, secret) => {
    setDeviceLogOn(true);
    logToDevice("probe", detail);
    expect(readDeviceLog()).toContain("probe");
    expect(readDeviceLog()).not.toContain(secret);
  });

  it("keeps what a report needs", () => {
    setDeviceLogOn(true);
    const threadId = "4f0c8f4e-8f0a-4c55-9b0e-0d6c1b1f7a11";
    logToDevice("connection", {
      threadId,
      phase: "backoff",
      attempt: 3,
      error: Object.assign(new Error(`Thread ${threadId} did not answer in time.`), {
        _tag: "ConnectionTransientError",
        reason: "timeout",
        httpStatus: 504,
      }),
    });
    expect(readDeviceLog()).toContain(
      `connection threadId=${threadId} phase=backoff attempt=3 error=(ConnectionTransientError Thread ${threadId} did not answer in time. reason=timeout httpStatus=504)`,
    );
  });
});
