import { scheduledTaskStateLine } from "@t3tools/client-runtime/scheduled-task-destination";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { openScheduledTask } from "../../navigation/rootNavigation.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { describeSchedule } from "../settings/scheduledTaskForm.ts";

/** apps/mobile's ThreadScheduledTasks: the tasks that post into the thread. Each opens in Settings. */
export function ThreadScheduledTasks(props: {
  readonly environmentId: EnvironmentId;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly timeZone: string | undefined;
  readonly onClose: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  return (
    <GlassSurface
      cornerRadius={22}
      layout={{ paddingLeft: 14, paddingRight: 14, paddingBottom: 4 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="calendar.badge.clock" size={13} color={theme.secondary} />
        <Text fontSize={12} color={theme.secondary} layout={{ flex: 1 }}>
          {m(msg("Scheduled tasks"))}
        </Text>
        <Pressable
          onPress={props.onClose}
          accessibilityTitle={m(msg("Close"))}
          layout={{
            width: 40,
            height: 40,
            marginRight: -12,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Icon name="xmark" size={11} color={theme.secondary} />
        </Pressable>
      </View>
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        layout={{ flex: undefined, maxHeight: 176 }}
      >
        <ScrollViewContent>
          {props.tasks.map((task) => (
            <Pressable
              key={task.id}
              onPress={() => {
                props.onClose();
                openScheduledTask(props.environmentId, task.id);
              }}
              layout={{ height: 44, flexDirection: "row", alignItems: "center", gap: 12 }}
            >
              <Text
                fontSize={14}
                color={theme.foreground}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ flex: 1 }}
              >
                {task.title}
              </Text>
              <Text
                fontSize={12}
                color={theme.secondary}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ maxWidth: "55%" }}
              >
                {scheduledTaskStateLine(task, describeSchedule(task, props.timeZone, m, locale), m)}
              </Text>
            </Pressable>
          ))}
        </ScrollViewContent>
      </ScrollView>
    </GlassSurface>
  );
}
