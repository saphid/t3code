import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentShellState } from "./environmentShells.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  type EnvironmentThreadStatus,
} from "./threadState.ts";

type ListRow = Pick<EnvironmentThreadShell, "latestRun">;

/**
 * The status a thread's screen shows. A saved copy that already holds the finish its list row
 * shows reads as live: the sync still runs, but nothing on screen is about to change. A thread
 * that reads live can be behind while its socket has not answered since the app came back.
 */
export function shownThreadStatus(input: {
  readonly state: Pick<EnvironmentThreadState, "status" | "data" | "error">;
  readonly row: ListRow | null;
  readonly isListLive: boolean;
  readonly isUnconfirmed: boolean;
}): EnvironmentThreadStatus {
  const { status, data, error } = input.state;
  if (input.isUnconfirmed) return status === "live" ? "synchronizing" : status;
  if (status !== "cached" && status !== "synchronizing") return status;
  const shown = input.row?.latestRun;
  if (!input.isListLive || Option.isSome(error) || Option.isNone(data) || !shown?.completedAt) {
    return status;
  }
  const saved = data.value.runs.find((run) => run.id === shown.runId);
  return saved?.completedAt && DateTime.formatIso(saved.completedAt) === shown.completedAt
    ? "live"
    : status;
}

export function createShownThreadStatusAtom<E>(input: {
  readonly threadStateAtom: (
    environmentId: ScopedThreadRef["environmentId"],
    threadId: ScopedThreadRef["threadId"],
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<ListRow | null>;
  readonly shellStatusAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["status"]>;
  /** Only clients whose app can sleep know this. */
  readonly unconfirmedAtom?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}): (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadStatus> {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) =>
      shownThreadStatus({
        state: AsyncResult.getOrElse(
          get(input.threadStateAtom(ref.environmentId, ref.threadId)),
          () => EMPTY_ENVIRONMENT_THREAD_STATE,
        ),
        row: get(input.threadShellAtom(ref)),
        isListLive: get(input.shellStatusAtom(ref.environmentId)) === "live",
        isUnconfirmed:
          input.unconfirmedAtom !== undefined && get(input.unconfirmedAtom(ref.environmentId)),
      }),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`shown-thread-status:${key}`));
  });
  return (ref) => family(threadKey(ref));
}
