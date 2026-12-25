import type { SpeechTranscriptionOptions } from "@t3tools/contracts/speech";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const MAX_NAMES = 40;
const MAX_FILE_BYTES = 32 * 1024;

// Each class also excludes its opening character, so repeated openers stay linear to scan.
const NOT_PROSE = /```[\s\S]*?(?:```|$)|`[^`\n]*`|<[^<>]*>|https?:\/\/\S+|\]\([^()]*\)/g;
const CAPITALIZED = "(?=[\\p{L}\\p{N}.]*\\p{Lu})\\p{L}[\\p{L}\\p{N}]*(?:\\.js)?";
// A capital in the middle of a sentence marks a name. At the start of one it marks nothing.
const NAME = new RegExp(
  `(?<=(?:(?<![\\p{L}\\p{N}])\\p{Ll}[\\p{Ll}'’]*,?|\\p{L},) )${CAPITALIZED}(?: ${CAPITALIZED}){0,2}(?![\\p{L}\\p{N}])`,
  "gu",
);

/** Names written in prose, most frequent first, in the spelling their author uses. */
export function namesInProse(text: string): string[] {
  const counts = new Map<string, number>();
  for (const [name] of text
    .replace(NOT_PROSE, " | ")
    .replace(/[*_[\]]/g, "")
    .matchAll(NAME)) {
    if (name.length > 2 && name.length <= 50 && /\p{Ll}/u.test(name))
      counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, MAX_NAMES)
    .map(([name]) => name);
}

export const makeProjectNames = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const readStart = Effect.fnUntraced(
    function* (filePath: string) {
      // A symlink can lead outside the project or to an endless device.
      if ((yield* fileSystem.lstat(filePath)).type !== "File") return "";
      const file = yield* fileSystem.open(filePath);
      const bytes = yield* file.readAlloc(MAX_FILE_BYTES);
      return Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : "";
    },
    Effect.scoped,
    Effect.orElseSucceed(() => ""),
  );

  /** Names from the project's README.md and AGENTS.md, without any the dictionary already covers. */
  return Effect.fn("SpeechService.projectNames")(
    function* (options: SpeechTranscriptionOptions) {
      if (!options.speechProjectId) return [];
      const project = yield* projects.get(options.speechProjectId);
      if (Option.isNone(project)) return [];
      const texts = yield* Effect.forEach(
        ["README.md", "AGENTS.md"],
        (name) => readStart(path.join(project.value.workspaceRoot, name)),
        { concurrency: "unbounded" },
      );
      return resolveSpeechVocabulary({
        personal: options.speechCustomWords,
        project: [],
        hints: [...(options.speechHints ?? []), ...namesInProse(texts.join("\n"))],
      }).speechHints;
    },
    // Hints are optional, so a slow disk must not hold up the transcript.
    Effect.timeout("500 millis"),
    Effect.orElseSucceed((): string[] => []),
  );
});
