import * as Schema from "effect/Schema";

export const swipeChoices = [
  "none",
  "automatic",
  "settle",
  "snooze",
  "pin",
  "archive",
  "delete",
] as const;
const Choice = Schema.Literals(swipeChoices);
type Choice = typeof Choice.Type;
const Side = Schema.Struct({ first: Choice, second: Choice, full: Choice }).check(
  Schema.makeFilter(
    ({ first, second, full }) =>
      (first === "none" || first !== second) &&
      (full === "none" || full === first || full === second),
  ),
);
type Side = typeof Side.Type;
export const ThreadSwipes = Schema.Struct({ left: Side, right: Side });
export type ThreadSwipes = typeof ThreadSwipes.Type;

export const defaultThreadSwipes: ThreadSwipes = {
  left: { first: "automatic", second: "snooze", full: "automatic" },
  right: { first: "none", second: "none", full: "none" },
};

export function editSwipeSide(side: Side, slot: keyof Side, choice: Choice): Side {
  const next = { ...side, [slot]: choice };
  if (next.first !== "none" && next.first === next.second) {
    next[slot === "first" ? "second" : "first"] = "none";
  }
  if (next.full !== next.first && next.full !== next.second) next.full = "none";
  return next;
}

export function resolveSwipeSide<Action>(
  side: Side,
  available: Record<Exclude<Choice, "none">, Action | null>,
) {
  const first = side.first === "none" ? null : available[side.first];
  const second = side.second === "none" ? null : available[side.second];
  const full = side.full === side.first ? first : side.full === side.second ? second : null;
  const actions: Action[] = [];
  if (first !== null) actions.push(first);
  if (second !== null && second !== first) actions.push(second);
  return { actions, full };
}

export function releasedSwipe(
  translation: number,
  canceled: boolean,
  leftThreshold: number,
  rightThreshold: number,
) {
  "worklet";
  if (canceled) return null;
  if (-translation >= leftThreshold) return "left";
  if (translation >= rightThreshold) return "right";
  return null;
}
