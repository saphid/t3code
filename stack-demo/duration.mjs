/** Formats a run time in milliseconds for a thread row. */
export function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  return `${seconds}s`;
}
