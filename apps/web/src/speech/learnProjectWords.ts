import { learnEnvironmentSpeechWords } from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { readProjects } from "../state/entities";
import { readEnvironmentLabels } from "../state/environments";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

/** Environments and their projects that the draft's server cannot see from where it runs. */
function namesElsewhere(environmentId: EnvironmentId): string[] {
  const names = new Set<string>();
  for (const environment of readEnvironmentLabels())
    if (environment.environmentId !== environmentId) names.add(environment.label);
  for (const project of readProjects())
    if (project.environmentId !== environmentId && !project.isScratch) names.add(project.title);
  return [...names].filter((name) => name.length <= 100).slice(0, 64);
}

export function learnProjectWords(
  prepared: PreparedConnection,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  refresh: boolean,
) {
  return runEnvironmentSpeech(
    learnEnvironmentSpeechWords(prepared, {
      projectId,
      names: namesElsewhere(environmentId),
      refresh,
    }),
  );
}

const requested = new Set<string>();

/** The first dictation in a project from this page learns its words for the next one. */
export function learnProjectWordsOnce(
  prepared: PreparedConnection,
  environmentId: EnvironmentId,
  projectId: ProjectId,
) {
  const key = `${environmentId}\u0000${projectId}`;
  if (requested.has(key)) return;
  requested.add(key);
  // Failures stay quiet here; Settings → Voice offers Learn now and shows its error.
  void learnProjectWords(prepared, environmentId, projectId, false).catch(() => undefined);
}
