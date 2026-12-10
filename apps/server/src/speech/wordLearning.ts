import type {
  EnvironmentSpeechLearnWordsRequest,
  ProjectId,
  SpeechCustomWords,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { normalizeSpeechCustomWords } from "./customWords.ts";

const MAX_LEARNED_WORDS = 40;
const MAX_FILE_NAMES = 300;
const DOC_EXCERPT_BYTES = 4_000;
const DOC_FILES = ["README.md", "AGENTS.md"];
// Folder names every codebase shares; they would crowd out the names that identify this one.
const GENERIC_NAMES = new Set(
  "src lib dist build out test tests __tests__ spec index main app apps packages utils util types docs assets public scripts config fixtures components node_modules".split(
    " ",
  ),
);

export class SpeechWordLearningError extends Schema.TaggedError<SpeechWordLearningError>()(
  "SpeechWordLearningError",
  {
    reason: Schema.Literals(["disabled", "project-not-found", "failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Learning dictation words failed: ${this.reason}.`;
  }
}

const isSpeechWordLearningError = Schema.is(SpeechWordLearningError);

export class SpeechWordLearning extends Context.Service<
  SpeechWordLearning,
  {
    readonly learn: (
      input: EnvironmentSpeechLearnWordsRequest,
    ) => Effect.Effect<{ readonly words: SpeechCustomWords }, SpeechWordLearningError>;
  }
>()("t3/speech/wordLearning/SpeechWordLearning") {}

/** The most frequent file and folder names, which are the names a codebase talks about most. */
function frequentFileNames(paths: ReadonlyArray<string>): string[] {
  const counts = new Map<string, { name: string; count: number }>();
  for (const filePath of paths) {
    const segments = filePath.split("/");
    for (const [index, segment] of segments.entries()) {
      const name = index === segments.length - 1 ? (segment.split(".")[0] ?? "") : segment;
      const key = name.toLocaleLowerCase();
      if (name.length < 3 || name.length > 50 || GENERIC_NAMES.has(key) || /^\d+$/.test(name))
        continue;
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { name, count: 1 });
    }
  }
  return [...counts.values()]
    .toSorted((left, right) => right.count - left.count)
    .slice(0, MAX_FILE_NAMES)
    .map(({ name }) => name);
}

/** The first JSON array in the answer, alone or inside an object, wherever the model put it. */
function jsonTerms(text: string): string[] | null {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  try {
    const value: unknown = JSON.parse(
      text.slice(start, Math.max(text.lastIndexOf("]"), text.lastIndexOf("}")) + 1),
    );
    const list =
      Array.isArray(value) || value === null || typeof value !== "object"
        ? value
        : Object.values(value).find((entry) => Array.isArray(entry));
    return Array.isArray(list) ? list.filter((item) => typeof item === "string") : null;
  } catch {
    return null;
  }
}

/** Reads the model's list, which may arrive fenced, as JSON, as bullets, or on one line. */
function parseLearnedWords(text: string): SpeechCustomWords {
  const body = text.replaceAll("**", "");
  // Fences, headings, and "Here are the terms:" lines frame the list; they are not terms.
  const lines = body
    .split(/\r?\n/)
    .filter((line) => line.trim() && !/^\s*(?:```|#)/.test(line) && !/:\s*$/.test(line));
  const oneLine = lines.length === 1 ? (lines[0] ?? "") : null;
  const items =
    jsonTerms(body) ??
    (oneLine === null
      ? lines
      : oneLine.slice(oneLine.lastIndexOf(": ") + 1).split(/,\s*(?:and\s+)?|\s+and\s+/));
  const terms = items.flatMap((item) => {
    const term = item
      .trim()
      .replace(/^(?:[-*•]|\d+[.)])\s+/, "")
      .replace(/(?:\s+[-–—]\s+|:\s+|\s+\().*$/, "")
      .replace(/^["'`[]+|["'`\],]+$/g, "")
      .replace(/\.$/, "")
      .trim()
      .normalize("NFC");
    // A sentence, such as an introduction, is not a term.
    if (term.split(/\s+/).length > 4) return [];
    return term.length >= 2 && term.length <= 50 ? [{ term, aliases: [] }] : [];
  });
  return normalizeSpeechCustomWords(terms).slice(0, MAX_LEARNED_WORDS);
}

const section = (title: string, lines: ReadonlyArray<string>) =>
  lines.length === 0 ? "" : `\n<${title}>\n${lines.join("\n")}\n</${title}>\n`;

function buildWordLearningPrompt(input: {
  readonly projectTitle: string;
  readonly repository: string | null;
  readonly fileNames: ReadonlyArray<string>;
  readonly docs: ReadonlyArray<{ readonly name: string; readonly text: string }>;
  readonly names: ReadonlyArray<string>;
}): string {
  return `You choose vocabulary for speech-to-text. A developer dictates messages to coding agents about the project below. Pick up to ${MAX_LEARNED_WORDS} names and terms they are likely to say aloud that a speech recognizer could misspell: product, project, repository, package, and environment names, distinctive components and modules, acronyms, and project jargon. Spell each exactly as the project does. Skip ordinary dictionary words, file extensions, version numbers, and anything that only appears in paths and would never be spoken.

Project: ${input.projectTitle}${input.repository ? `\nRepository: ${input.repository}` : ""}
${section("other_projects_and_environments", input.names)}${section("frequent_file_and_folder_names", input.fileNames)}${input.docs
    .map((doc) => `\n<document name="${doc.name}">\n${doc.text}\n</document>\n`)
    .join("")}
Return only a JSON object with a single "transcription" string that lists the chosen terms, one per line, most important first. Do not include Markdown fences or commentary.`;
}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // One at a time, so two clients that dictate in a new project together pay for one model call.
  const permit = yield* Semaphore.make(1);

  const trackedPaths = (workspaceRoot: string) =>
    vcsProcess
      .run({
        operation: "SpeechWordLearning.trackedPaths",
        command: "git",
        args: ["-c", "core.fsmonitor=false", "ls-files", "-z"],
        cwd: workspaceRoot,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 8 * 1024 * 1024,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 ? result.stdout.split("\0").filter(Boolean) : [],
        ),
        Effect.orElseSucceed((): string[] => []),
      );

  // A checked-out link can point at /dev/zero or outside the project, so read only a bounded regular file.
  const readExcerpt = Effect.fn("SpeechWordLearning.readExcerpt")(
    function* (filePath: string) {
      if ((yield* fileSystem.lstat(filePath)).type !== "File") return null;
      const file = yield* fileSystem.open(filePath);
      const bytes = yield* file.readAlloc(DOC_EXCERPT_BYTES);
      return Option.match(bytes, {
        onNone: () => null,
        onSome: (value) => new TextDecoder().decode(value),
      });
    },
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );

  const readDocs = (workspaceRoot: string) =>
    Effect.forEach(DOC_FILES, (name) =>
      readExcerpt(path.join(workspaceRoot, name)).pipe(
        Effect.map((text) => (text === null ? [] : [{ name, text }])),
      ),
    ).pipe(Effect.map((docs) => docs.flat()));

  const learnProject = Effect.fn("SpeechWordLearning.learnProject")(function* (
    projectId: ProjectId,
    clientNames: ReadonlyArray<string>,
  ) {
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project))
      return yield* new SpeechWordLearningError({ reason: "project-not-found" });
    const { workspaceRoot, title, repositoryIdentity } = project.value;
    const [paths, docs, shells, descriptor] = yield* Effect.all(
      [
        trackedPaths(workspaceRoot),
        readDocs(workspaceRoot),
        projects.listShells(),
        environment.getDescriptor,
      ],
      { concurrency: "unbounded" },
    );
    const names = [
      descriptor.label,
      ...shells.flatMap((shell) => (shell.id === projectId ? [] : [shell.title])),
      ...clientNames,
    ].filter((name, index, all) => name.trim() && all.indexOf(name) === index);
    const repository =
      repositoryIdentity?.displayName ??
      (repositoryIdentity?.owner && repositoryIdentity.name
        ? `${repositoryIdentity.owner}/${repositoryIdentity.name}`
        : null);
    const settings = resolveProjectSettings(yield* settingsService.getSettings, projectId).settings;
    // Providers run in a working directory; learning reads only what this prompt carries.
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-voice-words-" });
    // Speech prompts share one operation: a prompt in, one string out.
    const generated = yield* textGeneration.generateTranscriptionPostProcessing({
      cwd,
      prompt: buildWordLearningPrompt({
        projectTitle: title,
        repository,
        fileNames: frequentFileNames(paths),
        docs,
        names: names.slice(0, 64),
      }),
      modelSelection: settings.textGenerationModelSelection,
    });
    return parseLearnedWords(generated.transcription);
  }, Effect.scoped);

  const learnOnce = Effect.fnUntraced(function* (input: EnvironmentSpeechLearnWordsRequest) {
    const settings = yield* settingsService.getSettings;
    if (!resolveProjectSettings(settings, input.projectId).settings.speechLearnWords)
      return yield* new SpeechWordLearningError({ reason: "disabled" });
    const known = settings.speechLearnedWords[input.projectId];
    if (known && !input.refresh) return { words: known };
    const words = yield* learnProject(input.projectId, input.names);
    if (words.length === 0)
      return yield* new SpeechWordLearningError({
        reason: "failed",
        cause: "The model chose no words.",
      });
    const latest = yield* settingsService.getSettings;
    if (!resolveProjectSettings(latest, input.projectId).settings.speechLearnWords)
      return yield* new SpeechWordLearningError({ reason: "disabled" });
    yield* settingsService.updateSettings({ speechLearnedWords: { [input.projectId]: words } });
    return { words };
  });

  return SpeechWordLearning.of({
    learn: Effect.fn("SpeechWordLearning.learn")((input) =>
      permit
        .withPermits(1)(learnOnce(input))
        .pipe(
          Effect.mapError((cause) =>
            isSpeechWordLearningError(cause)
              ? cause
              : new SpeechWordLearningError({ reason: "failed", cause }),
          ),
        ),
    ),
  });
});

export const layer = Layer.effect(SpeechWordLearning, make);
