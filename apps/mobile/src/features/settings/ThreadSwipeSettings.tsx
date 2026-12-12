import { useGT } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  defaultThreadSwipes,
  editSwipeSide,
  swipeChoices,
  type ThreadSwipes,
} from "../home/thread-swipes";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";

export function ThreadSwipeSettings(props: {
  readonly value: ThreadSwipes;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const save = useAtomCommand(saveMobilePreferences);
  const labels = {
    none: gt`None`,
    automatic: gt`Automatic`,
    settle: gt`Settle / Un-settle`,
    snooze: gt({ context: "verb, thread action" })`Snooze`,
    pin: gt`Pin / Unpin`,
    archive: gt({ context: "verb, thread action" })`Archive`,
    delete: gt({ context: "verb, swipe action that deletes a thread" })`Delete`,
  };
  const slots = { first: gt`First button`, second: gt`Second button`, full: gt`Full swipe` };
  return (
    <>
      {(["left", "right"] as const).map((direction) => {
        const side = props.value[direction];
        const title = direction === "left" ? gt`Swipe left` : gt`Swipe right`;
        return (
          <SettingsSection
            key={direction}
            title={title}
            footer={
              direction === "left"
                ? gt`Automatic settles, un-settles or wakes the thread, or archives it on older servers. Unavailable actions are skipped.`
                : gt`A full swipe runs the chosen button only when available. Delete always asks for confirmation.`
            }
          >
            {(["first", "second", "full"] as const).map((slot) => {
              const choices = swipeChoices.filter(
                (choice) =>
                  slot !== "full" ||
                  choice === "none" ||
                  choice === side.first ||
                  choice === side.second,
              );
              return (
                <Menu
                  key={slot}
                  title={`${title} · ${slots[slot]}`}
                  actions={choices.map((choice) => ({
                    id: choice,
                    title: labels[choice],
                    state: choice === side[slot] ? ("on" as const) : ("off" as const),
                  }))}
                  onPressAction={({ nativeEvent }) => {
                    const choice = choices.find((item) => item === nativeEvent.event);
                    if (!choice || props.disabled) return;
                    void save({
                      transform: (current) => {
                        const value = current.threadSwipes ?? defaultThreadSwipes;
                        return {
                          threadSwipes: {
                            ...value,
                            [direction]: editSwipeSide(value[direction], slot, choice),
                          },
                        };
                      },
                    });
                  }}
                >
                  <SettingsRow
                    icon={direction === "left" ? "arrow.left" : "arrow.right"}
                    disabled={props.disabled}
                    label={slots[slot]}
                    value={labels[side[slot]]}
                    valuePosition="trailing"
                  />
                </Menu>
              );
            })}
          </SettingsSection>
        );
      })}
      <Button
        label={gt`Reset swipe actions`}
        tone="text"
        fullWidth
        disabled={props.disabled}
        onPress={() => void save({ threadSwipes: defaultThreadSwipes })}
      />
    </>
  );
}
