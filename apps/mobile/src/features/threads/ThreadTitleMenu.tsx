import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadListMinute,
  threadTitleActions,
  threadTitleDeadline,
} from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ReactNode } from "react";
import { View } from "react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { appBarMenuItemsFromActions } from "../../components/ui/menuActionItems";
import { useNowAfter } from "../../lib/clock";
import { uuidv4 } from "../../lib/uuid";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { DEFAULT_THREAD_ROW_PERMISSIONS } from "../../state/thread-row-permissions";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import { environmentThreadShells } from "../../state/threads";
import { useThreadListActions } from "../home/useThreadListActions";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { useThreadListNow } from "./use-thread-list-now";
import { TRIAGE_MENU_ACTION_IDS, useThreadRowMenu } from "./useThreadRowMenu";

/** Gives a header its thread's list row menu, without what needs the list: selecting and moving. */
export function ThreadTitleMenu(props: {
  readonly thread: EnvironmentThreadShell;
  readonly children: (items: ReadonlyArray<AppBarMenuItem>) => ReactNode;
}) {
  const { thread } = props;
  const { environmentId } = thread;
  const environments = useAtomValue(threadListEnvironmentsAtom);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const permissions =
    useAtomValue(threadRowPermissionsAtom).get(environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS;
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const threadGroups = useAtomValue(environmentThreadShells.listedThreadGroupsAtom);
  const triage = useThreadListActions();
  const goBack = useWorkspaceBackNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const listNow = useThreadListNow([thread]);
  const gateNow = useNowAfter(threadTitleDeadline(thread));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  const actions = threadTitleActions(thread, now);
  const menu = useThreadRowMenu({
    thread,
    variant: actions?.primary === "unsettleThread" ? "slim" : "card",
    snoozed: actions?.primary === "unsnoozeThread",
    ...permissions,
    threadGroups,
    settlementSupported: environments.settlementEnvironmentIds.has(environmentId),
    snoozeSupported: environments.snoozeEnvironmentIds.has(environmentId),
    snoozePresets: environments.snoozePresetsByEnvironmentId.get(environmentId),
    snoozePresetMinute: threadListMinute(now),
    resolvedSnoozePresets: undefined,
    pinningSupported: environments.pinningEnvironmentIds.has(environmentId),
    autoSettleOptOutSupported: environments.autoSettleOptOutEnvironmentIds.has(environmentId),
    titleRegenerationSupported: environments.titleRegenerationEnvironmentIds.has(environmentId),
    onSettleThread: triage.settleThread,
    onUnsettleThread: triage.unsettleThread,
    onSnoozeThread: triage.snoozeThread,
    onUnsnoozeThread: triage.unsnoozeThread,
    onPinThread: triage.pinThread,
    onUnpinThread: triage.unpinThread,
    onSetThreadAutoSettle: triage.setThreadAutoSettle,
    onRenameThread: triage.renameThread,
    onRegenerateThreadTitle: triage.regenerateThreadTitle,
    // The open thread is gone after these, so return to the list.
    onArchiveThread: (target) =>
      void triage.archiveThread(target).then((archived) => {
        if (archived) goBack();
      }),
    onDeleteThread: (target) => triage.confirmDeleteThreads([target], goBack),
    onNewThreadOnBranch: (target) =>
      selectDetail({
        name: "Thread",
        params: {
          draft: {
            requestId: uuidv4(),
            environmentId: String(target.environmentId),
            projectId: String(target.projectId),
            branch: target.branch,
            worktreePath: target.worktreePath,
          },
        },
      }),
  });
  const available = actions !== null && config !== null && !denied;
  const visible = permissions.canOperateThread
    ? menu.menuActions
    : menu.menuActions.filter((action) => TRIAGE_MENU_ACTION_IDS.has(action.id ?? ""));
  const items = available
    ? appBarMenuItemsFromActions(visible, (id) =>
        menu.handleMenuAction({ nativeEvent: { event: id } }),
      )
    : [];
  return (
    <>
      {props.children(items)}
      {available && menu.customSnoozeOpen ? (
        <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 1 }}>
          <CustomSnoozeSheet
            onClose={() => menu.setCustomSnoozeOpen(false)}
            onSnooze={menu.handleSnooze}
          />
        </View>
      ) : null}
    </>
  );
}
