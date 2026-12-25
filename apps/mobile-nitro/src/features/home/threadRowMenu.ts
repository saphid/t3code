import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { canShareWithGuest } from "@t3tools/client-runtime/state/guest-share";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { threadCanChangeProject } from "@t3tools/client-runtime/state/peerLinks";
import { canMarkThreadUnread } from "@t3tools/client-runtime/state/thread-selection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  layoutThreadListRowMenuActions,
  resolveThreadListSnoozeMenuSelection,
  resolveThreadListSnoozePresets,
  type ThreadListMenuAction,
  type ThreadListMenuGroup,
  type ThreadListVariant,
} from "@t3tools/client-runtime/state/thread-list";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Platform } from "nitro-ui-core";
import { type MessageResolver } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { beginNewChat, updateNewChat } from "../../state/newChat.ts";
import { threadHandoffEnvironment } from "../../state/peerLinks.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { type MenuEntry } from "../../ui/ContextMenu.tsx";
import { alert, chooseOption, copyText } from "../../ui/uikit.ts";
import * as Actions from "./threadListActions.ts";
import {
  addThreadToNewGroup,
  joinThreadGroup,
  removeThreadFromGroup,
} from "./threadGroupActions.ts";
import type { ThreadRowContext } from "./ThreadListRow.tsx";

export const TRIAGE_ACTION_IDS = new Set(["select", "settle", "snooze", "unsettle", "unsnooze"]);

const defaultSnoozePresets: ReadonlyArray<SnoozePresetSetting> = [];
const snoozePresetsBySettings = new WeakMap<
  ReadonlyArray<SnoozePresetSetting>,
  {
    minute: string;
    resolve: MessageResolver;
    presets: ReturnType<typeof resolveThreadListSnoozePresets>;
    entries: MenuEntry[];
  }
>();

export function rowSnoozeMenu(
  minute: string,
  settings: ReadonlyArray<SnoozePresetSetting> | undefined,
  resolve: MessageResolver,
) {
  const key = settings ?? defaultSnoozePresets;
  const cached = snoozePresetsBySettings.get(key);
  if (cached?.minute === minute && cached.resolve === resolve) return cached;
  const presets = resolveThreadListSnoozePresets(
    { secondary: "snooze", now: minute, presets: settings },
    resolve,
  );
  const entries: MenuEntry[] = presets.map((preset) => ({
    id: `snooze:${preset.id}`,
    title: preset.label,
    subtitle: preset.whenLabel,
  }));
  entries.push({
    id: "snooze:custom",
    title: resolve(msg({ context: "custom snooze time" })`Custom…`),
  });
  const result = { minute, resolve, presets, entries };
  snoozePresetsBySettings.set(key, result);
  return result;
}

export type RowSnoozePresets = ReturnType<typeof rowSnoozeMenu>["presets"];
export const noSnoozePresets: RowSnoozePresets = [];

type RowMenuAction = ThreadListMenuAction & {
  readonly subtitle?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly on?: boolean;
  readonly subactions?: ReadonlyArray<RowMenuAction>;
};

function toMenuEntry(action: ThreadListMenuGroup<RowMenuAction>): MenuEntry {
  const children = action.subactions?.map(toMenuEntry);
  return {
    id: action.id ?? action.title,
    title: action.title,
    ...(action.image === undefined ? {} : { systemImage: action.image }),
    ...("subtitle" in action && action.subtitle !== undefined ? { subtitle: action.subtitle } : {}),
    ...("destructive" in action && action.destructive === true ? { destructive: true } : {}),
    ...("disabled" in action && action.disabled === true ? { disabled: true } : {}),
    ...("on" in action && action.on === true ? { on: true } : {}),
    ...(children === undefined ? {} : { children }),
  };
}

function filterMenu(entries: ReadonlyArray<MenuEntry>, keep: (id: string) => boolean) {
  return entries.filter((entry) => keep(entry.id));
}

/** apps/mobile's row menu, nested the way it nests it on iOS. */
function threadRowMenu(
  input: Parameters<typeof threadMenuEntries>[0] & {
    readonly canShareWithGuest: boolean;
    readonly canMoveWorkspace: boolean;
    readonly canContinueElsewhere: boolean;
    readonly canTurnIntoProject: boolean;
    readonly canGroupThreads: boolean;
    readonly threadGroups: ReadonlyArray<ThreadGroup>;
  },
): MenuEntry[] {
  const { thread, context, list, resolve: m } = input;
  const DELETE: RowMenuAction = {
    id: "delete",
    title: m(msg({ context: "verb, thread action" })`Delete`),
    image: "trash",
    destructive: true,
  };
  const ARCHIVE: RowMenuAction = {
    id: "archive",
    title: m(msg({ context: "verb, thread action" })`Archive`),
    image: "archivebox",
  };
  const quickTail: RowMenuAction[] = [
    ...(list
      ? [
          {
            id: "select",
            title: m(msg({ context: "verb, enters multi-select mode for threads" })`Select`),
            image: "checkmark.circle",
          },
        ]
      : []),
    {
      id: "rename",
      title: m(msg({ context: "verb, thread action" })`Rename`),
      image: "square.and.pencil",
    },
  ];
  const arrangeAction: RowMenuAction = {
    id: "arrange",
    title: m(msg("Arrange threads")),
    image: "line.3.horizontal",
  };
  const reorder: RowMenuAction[] =
    list && context.reorderSupported
      ? [
          arrangeAction,
          { id: "move-up", title: m(msg("Move up")), image: "arrow.up", disabled: !list.canMoveUp },
          {
            id: "move-down",
            title: m(msg("Move down")),
            image: "arrow.down",
            disabled: !list.canMoveDown,
          },
        ]
      : context.pinningSupported
        ? [arrangeAction]
        : [];
  const pin: RowMenuAction[] = context.pinningSupported
    ? [
        thread.pinnedAt != null
          ? {
              id: "unpin",
              title: m(msg({ context: "verb, thread action" })`Unpin`),
              image: "pin.slash",
            }
          : { id: "pin", title: m(msg({ context: "verb, thread action" })`Pin`), image: "pin" },
      ]
    : [];
  const autoSettle: RowMenuAction[] = context.autoSettleOptOutSupported
    ? [
        {
          id: "auto-settle",
          title: m(msg("Auto-settle behavior")),
          image: "timer",
          subactions: [
            {
              id: "auto-settle:enabled",
              title: m(msg("Follow settings")),
              on: thread.autoSettleDisabledAt == null,
            },
            {
              id: "auto-settle:disabled",
              title: m(msg({ context: "never auto-settle this thread" })`Never`),
              on: thread.autoSettleDisabledAt != null,
            },
          ],
        },
      ]
    : [];
  const secondaryMeta: RowMenuAction[] = [
    ...(canMarkThreadUnread(thread)
      ? [{ id: "mark-unread", title: m(msg("Mark unread")), image: "envelope.badge" }]
      : []),
    ...(context.titleRegenerationSupported
      ? [
          {
            id: "regenerate-title",
            title:
              thread.titleRegeneration != null
                ? m(msg("Regenerating…"))
                : m(msg("Regenerate title")),
            image: "arrow.clockwise",
            disabled: thread.titleRegeneration != null,
          },
        ]
      : []),
  ];
  const groupMenuItems: RowMenuAction[] = (() => {
    if (!input.canGroupThreads) return [];
    const joinable = input.threadGroups.filter((group) => group.id !== thread.group?.id);
    const grouped = thread.group != null;
    if (grouped && Platform.OS === "ios") {
      return [
        {
          id: "group-menu",
          title: m(msg({ context: "submenu, a thread's group actions" })`Group`),
          image: "list.bullet.indent",
          subactions: [
            ...joinable.map((group) => ({ id: `group:join:${group.id}`, title: group.name })),
            { id: "group:new", title: m(msg("New group…")), image: "plus" },
            { id: "group:remove", title: m(msg("Remove from group")), image: "minus" },
          ],
        },
      ];
    }
    const title = grouped
      ? m(msg({ context: "submenu, moves a thread into another thread group" })`Move to group`)
      : m(msg({ context: "submenu, adds a thread to a thread group" })`Add to group`);
    return [
      joinable.length === 0
        ? { id: "group:new", title: `${title}…`, image: "list.bullet.indent" }
        : {
            id: "group-menu",
            title,
            image: "list.bullet.indent",
            subactions: [
              ...joinable.map((group) => ({ id: `group:join:${group.id}`, title: group.name })),
              { id: "group:new", title: m(msg("New group…")), image: "plus" },
            ],
          },
      ...(grouped
        ? [{ id: "group:remove", title: m(msg("Remove from group")), image: "minus" }]
        : []),
    ];
  })();
  const groupsUnderMore = Platform.OS === "ios";
  const organizeBase: RowMenuAction[] = [
    ...(groupsUnderMore ? [] : groupMenuItems),
    ...(input.canMoveWorkspace
      ? [
          {
            id: "move-workspace",
            title: m(msg("Move to project…")),
            image: "folder",
            disabled: !threadRuntimeCanArchive(thread.runtime),
          },
        ]
      : []),
    ...(input.canTurnIntoProject
      ? [
          {
            id: "turn-into-project",
            title: m(msg("Turn into project")),
            image: "folder.badge.plus",
            disabled: !threadRuntimeCanArchive(thread.runtime),
          },
        ]
      : []),
    ...(thread.branch
      ? [
          {
            id: "new-thread-on-branch",
            title: m(msg("New thread on branch")),
            image: "square.and.pencil",
          },
        ]
      : []),
  ];
  const handOff: RowMenuAction[] = [
    ...(input.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere",
            title: m(msg("Continue on another machine")),
            image: "arrow.up.right",
            disabled: !threadRuntimeCanArchive(thread.runtime),
          },
        ]
      : []),
    ...(input.canShareWithGuest
      ? [{ id: "share-guest", title: m(msg("Share with guest")), image: "person.badge.plus" }]
      : []),
  ];
  const copy: RowMenuAction[] = [
    { id: "copy-thread", title: m(msg("Copy thread")), image: "text.bubble" },
    { id: "copy-thread-id", title: m(msg("Copy thread ID")), image: "doc.on.doc" },
  ];
  const shared = {
    secondary: groupsUnderMore ? [...secondaryMeta, ...groupMenuItems] : secondaryMeta,
    handOff,
    destructive: [DELETE],
  };
  const trailingWithArchive = [...copy, ...autoSettle, ARCHIVE];
  const layout = (parts: Parameters<typeof layoutThreadListRowMenuActions<RowMenuAction>>[0]) =>
    layoutThreadListRowMenuActions<RowMenuAction>(parts, m).map(toMenuEntry);
  if (input.snoozed) {
    return layout({
      ...shared,
      direct: [{ id: "unsnooze", title: m(msg("Wake thread")), image: "clock" }, ...quickTail],
      organize: organizeBase,
      trailing: trailingWithArchive,
    });
  }
  if (!context.settlementSupported) {
    return layout({
      ...shared,
      direct: [ARCHIVE, ...pin, ...quickTail],
      organize: [...organizeBase, ...reorder],
      trailing: copy,
    });
  }
  if (input.variant === "slim") {
    return layout({
      ...shared,
      direct: [
        {
          id: "unsettle",
          title: m(msg({ context: "verb, thread action" })`Un-settle`),
          image: "arrow.uturn.backward",
        },
        ...pin,
        ...quickTail,
      ],
      organize: [
        ...organizeBase,
        ...reorder.filter((action) => action.id !== "move-up" && action.id !== "move-down"),
      ],
      trailing: trailingWithArchive,
    });
  }
  const snooze =
    input.snoozeEntries !== null
      ? [
          {
            id: "snooze",
            title: m(msg({ context: "verb, thread action" })`Snooze`),
            image: "clock",
          } satisfies RowMenuAction,
        ]
      : [];
  const entries = layout({
    ...shared,
    direct: [
      {
        id: "settle",
        title: m(msg({ context: "verb, thread action" })`Settle`),
        image: "checkmark",
      },
      ...snooze,
      ...pin,
      ...quickTail,
    ],
    organize: [...organizeBase, ...reorder],
    trailing: trailingWithArchive,
  });
  // The snooze submenu lists the same choices as the swipe's.
  return entries.map((entry) =>
    entry.id === "snooze" ? { ...entry, children: input.snoozeEntries ?? [] } : entry,
  );
}

/** What the menu reads about a thread's machine and project; the list's row context has it all. */
export type ThreadMenuContext = Pick<
  ThreadRowContext,
  | "project"
  | "canOperate"
  | "operateDenied"
  | "settlementSupported"
  | "snoozePresets"
  | "pinningSupported"
  | "autoSettleOptOutSupported"
  | "titleRegenerationSupported"
  | "reorderSupported"
>;

export interface ThreadMenuTarget {
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListVariant;
  readonly snoozed: boolean;
  readonly context: ThreadMenuContext;
  readonly resolve: MessageResolver;
}

/** A thread's menu, for its list row and for the title above its messages. */
export function threadMenuEntries(
  input: ThreadMenuTarget & {
    /** Null while the thread cannot snooze. */
    readonly snoozeEntries: ReadonlyArray<MenuEntry> | null;
    /** Set in the list, which can select the row and move it. */
    readonly list?: { readonly canMoveUp: boolean; readonly canMoveDown: boolean };
  },
): MenuEntry[] {
  const { thread, context } = input;
  const { canOperate, project } = context;
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(thread.environmentId);
  const sharePermitted = appAtomRegistry.get(
    serverEnvironment.createGuestShare.permissionAtom(thread.environmentId),
  );
  const handoffPermitted = appAtomRegistry.get(
    threadHandoffEnvironment.start.permissionAtom(thread.environmentId),
  );
  const moveWorkspacePermitted = appAtomRegistry.get(
    projectEnvironment.moveThreadWorkspace.permissionAtom(thread.environmentId),
  );
  const canMoveWorkspace =
    moveWorkspacePermitted &&
    config?.environment.capabilities.threadWorkspaceMoves === true &&
    threadCanChangeProject(thread) &&
    thread.archivedAt === null;
  const canContinueElsewhere =
    handoffPermitted &&
    offersLinkedEnvironments(config) &&
    thread.handoff?.state !== "departed" &&
    thread.handoff?.state !== "departing";
  const canGroupThreads = canOperate && config?.settings.threadGroupsEnabled === true;
  const threadGroups = canGroupThreads
    ? appAtomRegistry.get(environmentThreadShells.listedThreadGroupsAtom)
    : [];
  const menu = threadRowMenu({
    ...input,
    canShareWithGuest: canShareWithGuest(sharePermitted, config),
    canMoveWorkspace,
    canContinueElsewhere,
    canTurnIntoProject:
      thread.lineage.sideChat !== true &&
      thread.worktreePath !== null &&
      project?.isScratch === true &&
      config?.environment.capabilities.threadProjectFromScratch === true,
    canGroupThreads,
    threadGroups,
  });
  // Until the host answers, only settle, snooze and their undo are offered: they can queue.
  const triageOnly = !context.operateDenied && !canOperate;
  return triageOnly ? filterMenu(menu, (id) => TRIAGE_ACTION_IDS.has(id)) : menu;
}

/** Runs a menu entry. The triage actions report whether they went through. */
export function runThreadMenuAction(
  id: string,
  input: ThreadMenuTarget & {
    readonly navigation: StackNavigationProp<DetailRoutes>;
    readonly splitRole: ReturnType<typeof useSplitRole>;
    /** The presets the menu showed: a choice is read against them, even after a minute tick. */
    readonly displayedPresets: RowSnoozePresets;
    readonly snoozeMenu: () => ReturnType<typeof rowSnoozeMenu> | null;
    readonly onSelect?: () => void;
  },
): void | Promise<boolean> {
  const { thread, context, navigation, splitRole, resolve: m } = input;
  switch (id) {
    case "select":
      input.onSelect?.();
      return;
    case "new-thread-on-branch":
      beginNewChat();
      updateNewChat({
        environmentId: thread.environmentId,
        projectId: thread.projectId,
        workspaceMode: thread.worktreePath == null ? "local" : "worktree",
        baseBranch: thread.branch,
      });
      selectSplitDetail<DetailRoutes, "NewChat">(navigation, splitRole, "NewChat", undefined);
      return;
    case "copy-thread":
      copyText(
        threadChipCopyTarget(
          { environmentId: thread.environmentId, threadId: thread.id },
          thread.title,
          undefined,
          m,
        ).value,
      );
      return;
    case "copy-thread-id":
      copyText(thread.id);
      return;
    case "settle":
      return Actions.settleThread(thread);
    case "unsettle":
      return Actions.unsettleThread(thread);
    case "unsnooze":
      return Actions.unsnoozeThread(thread);
    case "archive":
      return Actions.archiveThread(thread);
    case "delete":
      return Actions.confirmDeleteThread(thread);
    case "pin":
      void Actions.pinThread(thread);
      return;
    case "unpin":
      void Actions.unpinThread(thread);
      return;
    case "auto-settle:enabled":
      void Actions.setThreadAutoSettle(thread, true);
      return;
    case "auto-settle:disabled":
      void Actions.setThreadAutoSettle(thread, false);
      return;
    case "move-up":
      void Actions.moveThread(thread, "up");
      return;
    case "move-down":
      void Actions.moveThread(thread, "down");
      return;
    case "arrange":
      navigation.push("ThreadArrangement", undefined);
      return;
    case "rename":
      void Actions.renameThread(thread);
      return;
    case "regenerate-title":
      void Actions.regenerateThreadTitle(thread);
      return;
    case "mark-unread":
      Actions.markThreadUnread(thread);
      return;
    case "share-guest":
      navigation.push("ThreadGuestShare", {
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      return;
    case "move-workspace":
      navigation.push("ThreadWorkspace", {
        environmentId: thread.environmentId,
        threadId: thread.id,
        mode: "project",
      });
      return;
    case "continue-elsewhere":
      navigation.push("ThreadHandoff", {
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      return;
    case "turn-into-project":
      void Actions.turnThreadIntoProject(thread);
      return;
    case "group:new":
      void addThreadToNewGroup(thread);
      return;
    case "group:remove":
      removeThreadFromGroup(thread);
      return;
    case "snooze": {
      const menu = input.snoozeMenu();
      if (!menu) return;
      void chooseOption(
        m(msg("Snooze until")),
        menu.entries.map((entry) => ({
          title: [entry.title, entry.subtitle].filter(Boolean).join(" · "),
          selected: false,
        })),
      ).then((index) => {
        const entry = menu.entries[index];
        if (entry) void runThreadMenuAction(entry.id, { ...input, displayedPresets: menu.presets });
      });
      return;
    }
    case "snooze:custom":
      return Actions.chooseCustomSnooze().then((snoozedUntil) =>
        snoozedUntil === undefined ? false : Actions.snoozeThread(thread, snoozedUntil),
      );
  }
  if (id.startsWith("group:join:")) {
    const groupId = id.slice("group:join:".length);
    const group = appAtomRegistry
      .get(environmentThreadShells.listedThreadGroupsAtom)
      .find((candidate) => candidate.id === groupId);
    if (group) joinThreadGroup(thread, group);
    return;
  }
  const selection = resolveThreadListSnoozeMenuSelection({
    event: id,
    displayedPresets: input.displayedPresets,
    now: new Date(),
    presets: context.snoozePresets,
    resolve: m,
  });
  if (selection._tag === "selected") {
    return Actions.snoozeThread(thread, selection.preset.snoozedUntil);
  }
  if (selection._tag === "expired") {
    alert(
      m(msg("Could not snooze thread")),
      m(msg("That snooze time has passed. Choose another time.")),
    );
    return Promise.resolve(false);
  }
}
