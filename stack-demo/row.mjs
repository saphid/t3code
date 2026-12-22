import { formatDuration } from "./duration.mjs";

export function threadRow(title, ms) {
  return `${title} (${formatDuration(ms)})`;
}
