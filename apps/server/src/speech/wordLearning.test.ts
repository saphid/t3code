import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, vi } from "vite-plus/test";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as SpeechWordLearning from "./wordLearning.ts";

const projectId = ProjectId.make("project-1");

const learningLayer = (
  settings: ServerSettings,
  workspaceRoot = "/nonexistent/t3code",
  transcription = "- T3 Code\n2. `Effect`\nT3 code\nx\nlxso2",
) => {
  const writes: ServerSettingsPatch[] = [];
  const generate = vi.fn((_input: { readonly prompt: string }) =>
    Effect.succeed({ transcription }),
  );
  const layer = SpeechWordLearning.layer.pipe(
    Layer.provide(
      Layer.mock(ServerSettingsService.ServerSettingsService)({
        getSettings: Effect.succeed(settings),
        updateSettings: (patch) => {
          writes.push(patch);
          return Effect.succeed(settings);
        },
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: () =>
          Effect.succeedSome({
            id: projectId,
            title: "t3code",
            workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            deletedAt: null,
          }),
        listShells: () => Effect.succeed([]),
      }),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({ label: "lxso2" } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(VcsProcess.VcsProcess)({
        run: () =>
          Effect.succeed({ exitCode: 0, stdout: "apps/web/src/VoiceSettingsPanel.tsx\0" } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(TextGeneration.TextGeneration)({ generateTranscriptionPostProcessing: generate }),
    ),
    Layer.provide(NodeServices.layer),
  );
  return { layer, writes, generate };
};

it.effect("saves the model's terms once and reuses them until asked to relearn", () =>
  Effect.gen(function* () {
    const enabled = { ...DEFAULT_SERVER_SETTINGS, speechLearnWords: true };
    const fresh = learningLayer(enabled);
    const learned = yield* SpeechWordLearning.SpeechWordLearning.use((service) =>
      service.learn({ projectId, names: [], refresh: false }),
    ).pipe(Effect.provide(fresh.layer));
    expect(learned.words.map(({ term }) => term)).toEqual(["T3 Code", "Effect", "lxso2"]);
    expect(fresh.writes).toEqual([{ speechLearnedWords: { [projectId]: learned.words } }]);

    const known = learningLayer({
      ...enabled,
      speechLearnedWords: { [projectId]: learned.words },
    });
    yield* SpeechWordLearning.SpeechWordLearning.use((service) =>
      service.learn({ projectId, names: [], refresh: false }),
    ).pipe(Effect.provide(known.layer));
    expect(known.generate).not.toHaveBeenCalled();
    expect(known.writes).toEqual([]);
  }),
);

it.effect("refuses to learn while learning is off for the project", () =>
  Effect.gen(function* () {
    const off = learningLayer(DEFAULT_SERVER_SETTINGS);
    const error = yield* SpeechWordLearning.SpeechWordLearning.use((service) =>
      service.learn({ projectId, names: [], refresh: true }),
    ).pipe(Effect.provide(off.layer), Effect.flip);
    expect(error.reason).toBe("disabled");
    expect(off.generate).not.toHaveBeenCalled();
  }),
);

it.effect("sends the project's own docs but never a file a docs link points to", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-learn-words-" });
    const outside = yield* fileSystem.makeTempFileScoped();
    yield* fileSystem.writeFileString(outside, "outside the project");
    yield* fileSystem.symlink(outside, path.join(root, "README.md"));
    yield* fileSystem.writeFileString(path.join(root, "AGENTS.md"), "Project jargon: Orchestrator");
    const linked = learningLayer({ ...DEFAULT_SERVER_SETTINGS, speechLearnWords: true }, root);
    yield* SpeechWordLearning.SpeechWordLearning.use((service) =>
      service.learn({ projectId, names: [], refresh: false }),
    ).pipe(Effect.provide(linked.layer));
    const prompt = linked.generate.mock.calls[0]?.[0].prompt ?? "";
    expect(prompt).toContain("Project jargon: Orchestrator");
    expect(prompt).not.toContain("outside the project");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps only the terms from fenced, bulleted, or one-line model answers", () =>
  Effect.gen(function* () {
    const replies = [
      '```json\n[\n  "T3 Code",\n  "Effect",\n  "3.js"\n]\n```',
      "Here are the terms I chose for this project.\n- **T3 Code**\n- Effect: the TS library\n- 3.js",
      "Sure, here are the terms: T3 Code, Effect and 3.js.",
      'Here are the terms:\n{ "terms": ["T3 Code", "Effect", "3.js"] }',
      "## Terms\n- **T3 Code:** the product\n- **Effect:** the TS library\n- **3.js:** rendering",
    ];
    for (const reply of replies) {
      const { layer } = learningLayer(
        { ...DEFAULT_SERVER_SETTINGS, speechLearnWords: true },
        undefined,
        reply,
      );
      const learned = yield* SpeechWordLearning.SpeechWordLearning.use((service) =>
        service.learn({ projectId, names: [], refresh: false }),
      ).pipe(Effect.provide(layer));
      expect(learned.words.map(({ term }) => term)).toEqual(["T3 Code", "Effect", "3.js"]);
    }
  }),
);
