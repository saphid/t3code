import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadListMinute,
  threadTitleActions,
  threadTitleDeadline,
} from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useMessages } from "../../i18n/messages.ts";
import { useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment, useEnvironmentScopeDenied } from "../../state/server.ts";
import {
  threadListEnvironmentsAtom,
  useNowAfter,
  useThreadListNow,
} from "../../state/threadList.ts";
import { projectAtomOrNone } from "../../state/threads.ts";
import { rowSnoozeMenu, runThreadMenuAction, threadMenuEntries } from "../home/threadRowMenu.ts";

/** The thread's list row menu, without what needs the list: selecting and moving the row. */
export function useThreadTitleMenu(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell | null,
) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const autoSettleOptOutSupported = useAtomValue(threadListEnvironmentsAtom, (environments) =>
    environments.autoSettleOptOutEnvironmentIds.has(environmentId),
  );
  const project = useAtomValue(projectAtomOrNone(environmentId, thread?.projectId ?? null));
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  if (!thread || denied || !config) return undefined;
  const actions = threadTitleActions(thread, now);
  if (!actions) return undefined;
  const snoozeMenu = () =>
    actions.snooze ? rowSnoozeMenu(threadListMinute(now), config.settings.snoozePresets, m) : null;
  const shownSnooze = snoozeMenu();
  const target = {
    thread,
    variant: actions.primary === "unsettleThread" ? "slim" : "card",
    snoozed: actions.primary === "unsnoozeThread",
    context: {
      project,
      canOperate: true,
      operateDenied: false,
      settlementSupported: true,
      snoozePresets: config.settings.snoozePresets,
      pinningSupported: true,
      autoSettleOptOutSupported,
      titleRegenerationSupported: true,
      reorderSupported: false,
    },
    resolve: m,
  } as const;
  return {
    items: threadMenuEntries({ ...target, snoozeEntries: shownSnooze?.entries ?? null }),
    onSelect: async (id: string) => {
      const done = await runThreadMenuAction(id, {
        ...target,
        navigation,
        splitRole,
        displayedPresets: shownSnooze?.presets ?? [],
        snoozeMenu,
      });
      // The open thread is gone, so return to what it was opened from.
      if (done && (id === "archive" || id === "delete") && navigation.getState().index > 0) {
        navigation.goBack();
      }
    },
  };
}
