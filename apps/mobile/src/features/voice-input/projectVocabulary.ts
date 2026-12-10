import { learnEnvironmentSpeechWords } from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Option from "effect/Option";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession, sessionHasScope } from "../../state/session";
import { runSpeech } from "./voiceDestination";

const requested = new Set<string>();

/** The first dictation in a project from this app learns its words for the next one. */
function learnProjectWordsOnce(environmentId: EnvironmentId, projectId: ProjectId) {
  const key = `${environmentId}\u0000${projectId}`;
  if (requested.has(key)) return;
  const session = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  const prepared = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  if (!prepared || !sessionHasScope(session, AuthOrchestrationOperateScope)) return;
  requested.add(key);
  void runSpeech(
    learnEnvironmentSpeechWords(prepared, { projectId, names: [], refresh: false }),
  ).catch(() => undefined);
}

/** The project's dictionary terms, then the words it learned while learning is on. */
export function readProjectVocabulary(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
  settings: ServerSettings | undefined,
): ReadonlyArray<string> {
  if (!settings || projectId === null) return [];
  const project = resolveProjectSettings(settings, projectId).settings;
  const learned = project.speechLearnWords ? settings.speechLearnedWords[projectId] : undefined;
  if (project.speechLearnWords && learned === undefined)
    learnProjectWordsOnce(environmentId, projectId);
  const vocabulary = resolveSpeechVocabulary({
    personal: [],
    project: project.speechProjectCustomWords,
    learned: learned ?? [],
  });
  return [
    ...vocabulary.speechCustomWords.map(({ term }) => term),
    ...vocabulary.speechLearnedWords,
  ];
}
