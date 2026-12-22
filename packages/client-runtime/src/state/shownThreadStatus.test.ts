import { MessageId, ProviderInstanceId, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import { shownThreadStatus } from "./shownThreadStatus.ts";
import { ThreadSyncError } from "./threadState.ts";

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 5, 20, 0, minute));
const run = (id: string, minute: number | null) => ({
  id: RunId.make(id),
  threadId: v2Projection.thread.id,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: v2Projection.thread.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make("prompt"),
  rootNodeId: null,
  activeAttemptId: null,
  status: minute === null ? ("running" as const) : ("completed" as const),
  requestedAt: at(0),
  startedAt: at(0),
  completedAt: minute === null ? null : at(minute),
  checkpointId: null,
  contextHandoffId: null,
});
const row = (id: string, minute: number | null) =>
  ({
    latestRun: {
      runId: RunId.make(id),
      completedAt: minute === null ? null : DateTime.formatIso(at(minute)),
    },
  }) as Parameters<typeof shownThreadStatus>[0]["row"];
const shown = (input: Partial<Parameters<typeof shownThreadStatus>[0]>) =>
  shownThreadStatus({
    state: {
      status: "synchronizing",
      data: Option.some({ ...v2Projection, runs: [run("old", 1), run("new", 5)] }),
      error: Option.none(),
    },
    row: row("new", 5),
    isRowConfirmed: true,
    isUnconfirmed: false,
    ...input,
  });

describe("shownThreadStatus", () => {
  it("shows a saved copy as current only when it holds the finish its live row shows", () => {
    expect(shown({})).toBe("live");
    // A newer turn finished or still runs, or the row itself may be old.
    expect(shown({ row: row("newer", 9) })).toBe("synchronizing");
    expect(shown({ row: row("new", 9) })).toBe("synchronizing");
    expect(shown({ row: row("newer", null) })).toBe("synchronizing");
    // Saved before the turn finished, as when someone sends a message and leaves at once.
    const unfinished = {
      status: "synchronizing" as const,
      data: Option.some({ ...v2Projection, runs: [run("old", 1), run("new", null)] }),
      error: Option.none(),
    };
    expect(shown({ state: unfinished })).toBe("synchronizing");
    expect(shown({ state: unfinished, row: row("new", null) })).toBe("synchronizing");
    expect(shown({ row: null })).toBe("synchronizing");
    expect(shown({ isRowConfirmed: false })).toBe("synchronizing");
  });

  it("keeps errors, missing messages and sockets that have not answered visible", () => {
    const data = Option.some({ ...v2Projection, runs: [run("new", 5)] });
    const error = Option.some(new ThreadSyncError());
    expect(shown({ state: { status: "cached", data, error } })).toBe("cached");
    expect(
      shown({ state: { status: "synchronizing", data: Option.none(), error: Option.none() } }),
    ).toBe("synchronizing");
    const live = { status: "live" as const, data, error: Option.none() };
    expect(shown({ state: live })).toBe("live");
    expect(shown({ state: live, isUnconfirmed: true })).toBe("synchronizing");
    expect(shown({ isUnconfirmed: true })).toBe("synchronizing");
  });
});
