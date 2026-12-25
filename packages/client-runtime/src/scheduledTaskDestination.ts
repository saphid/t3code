import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { type M, msg } from "gt-i18n";

import type { EnvironmentThreadShell } from "./state/models.ts";
import { filterSearchableThreads, threadTitleMatchesQuery } from "./state/threadSearch.ts";

/** Picker rows for a task's destination: the current thread first, then the rest newest first. */
export function scheduledTaskDestinationRows(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  target: {
    readonly environmentId: EnvironmentId | null;
    readonly projectId: string | null;
    readonly current: { readonly id: ThreadId; readonly title: string } | null;
    readonly query: string;
    /** Shown for threads without a title; each client translates it. */
    readonly untitledTitle: string;
  },
): ReadonlyArray<{ readonly id: ThreadId; readonly title: string }> {
  const others = filterSearchableThreads(threads)
    .filter(
      (thread) =>
        thread.environmentId === target.environmentId &&
        thread.projectId === target.projectId &&
        thread.id !== target.current?.id &&
        threadTitleMatchesQuery(thread.title, target.query),
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .map((thread) => ({ id: thread.id, title: thread.title.trim() || target.untitledTitle }));
  return target.current !== null && threadTitleMatchesQuery(target.current.title, target.query)
    ? [target.current, ...others]
    : others;
}

/** The tasks whose runs post into `threadId`. */
export function scheduledTasksInThread(
  tasks: ReadonlyArray<ScheduledTask> | undefined,
  threadId: ThreadId | null,
): ReadonlyArray<ScheduledTask> {
  return tasks?.filter((task) => task.threadId !== null && task.threadId === threadId) ?? [];
}

/** When a task runs, or why it does not; `schedule` is the client's own description of it. */
export function scheduledTaskStateLine(
  task: Pick<ScheduledTask, "enabled" | "blockedByPolicy">,
  schedule: string,
  resolve: M,
): string {
  if (task.blockedByPolicy) return task.blockedByPolicy;
  return task.enabled ? schedule : resolve(msg`${{ schedule }} · Paused`);
}
