import { scheduledTaskStateLine } from "@t3tools/client-runtime/scheduled-task-destination";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { useNavigation } from "@react-navigation/native";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { startScheduledTaskEditor } from "../settings/scheduled-task-editor-state";
import { editDraft } from "../settings/scheduledTaskDraft";
import { pushSettingsPage } from "../settings/settings-navigation";
import { describeSchedule } from "../settings/SettingsScheduledTasksRouteScreen";

/** The scheduled tasks that post into the thread. Each opens its form over the thread. */
export function ThreadScheduledTasks(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly timeZone: string | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation();
  return (
    <View className="bg-thread-canvas px-4 pb-1">
      <View className="flex-row items-center gap-2">
        <SymbolView
          name="calendar.badge.clock"
          size={14}
          tintColorClassName="accent-foreground-muted"
        />
        <Text className="flex-1 text-xs text-foreground-muted">{gt`Scheduled tasks`}</Text>
        <Pressable
          accessibilityLabel={gt`Close`}
          accessibilityRole="button"
          className="-mr-3 size-10 items-center justify-center active:opacity-70"
          onPress={props.onClose}
        >
          <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      </View>
      <ScrollView className="max-h-44">
        {props.tasks.map((task) => (
          <Pressable
            key={task.id}
            accessibilityRole="button"
            className="min-h-11 flex-row items-center gap-3 active:opacity-70"
            onPress={() => {
              props.onClose();
              startScheduledTaskEditor({
                environmentId: props.environmentId,
                environmentLabel: props.environmentLabel,
                draft: editDraft(task),
              });
              pushSettingsPage(navigation, "SettingsScheduledTaskEdit");
            }}
          >
            <Text className="flex-1 text-sm text-foreground" numberOfLines={1}>
              {task.title}
            </Text>
            <Text className="max-w-[55%] text-xs text-foreground-muted" numberOfLines={1}>
              {scheduledTaskStateLine(task, describeSchedule(task, props.timeZone, m, locale), m)}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}
