// oxlint-disable effecttsgo/node-builtin-import -- a synchronous hash names each kept file.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodeWorkerThreads from "node:worker_threads";

import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { readImageDimensions, type ImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { rawAsset } from "../rawAsset.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import {
  mediaFileRevision,
  openMediaFile,
  type OpenMediaFile,
  streamMediaFile,
} from "./MediaFile.ts";

// A smaller file gains less than a second on a slow line.
const MIN_FILE_BYTES = 100_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
// Decoding them takes about 120 MB. A full screenshot of a 14-inch MacBook has 5.9 million.
const MAX_PIXELS = 6_500_000;

const MAX_KEPT_BYTES = 128 * 1024 * 1024;

const workerSource = rawAsset("assets/thumbnail.raw.cjs");

class ImageThumbnailError extends Schema.TaggedError<ImageThumbnailError>()("ImageThumbnailError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to make a thumbnail of '${this.path}'.`;
  }
}

const isLargeImage = (path: string, bytes: bigint) =>
  /\.(png|jpe?g)$/i.test(path) && bytes >= MIN_FILE_BYTES && bytes <= MAX_FILE_BYTES;

export const canHaveThumbnail = (path: string, bytes: bigint, size: ImageDimensions | null) => {
  if (size === null || !isLargeImage(path, bytes)) return false;
  // A long strip would be thinner than a pixel.
  return Math.min(size.width, size.height) >= 100 && size.width * size.height <= MAX_PIXELS;
};

export class ImageThumbnails extends Context.Service<
  ImageThumbnails,
  {
    /** A small JPEG, or null when only the image itself will do. */
    readonly get: (path: string, file: OpenMediaFile) => Effect.Effect<Uint8Array | null>;
    readonly prepare: (path: string) => Effect.Effect<void>;
    /** Waits for the thumbnails that `prepare` makes. */
    readonly prepared: Effect.Effect<void>;
  }
>()("t3/assets/ImageThumbnails") {}

/**
 * Makes an image's thumbnail in the background, before a client asks for it. Does nothing on a
 * server that no client ever asked for one, because its clients are all nearby.
 */
export const PrepareThumbnail = Context.Reference<(path: string) => Effect.Effect<void>>(
  "t3/assets/ImageThumbnails/PrepareThumbnail",
  { defaultValue: () => () => Effect.void },
);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const directory = pathService.join((yield* ServerConfig.ServerConfig).stateDir, "thumbnails");
  // A container can have less memory than its host.
  const memory = Math.min(NodeOS.totalmem(), process.constrainedMemory() || Infinity);
  const workers = yield* Semaphore.make(memory > 6 * 1024 ** 3 ? 2 : 1);

  // Named after the exact version of the file, so a file that an agent writes again gets its own.
  const keptPath = (path: string, file: OpenMediaFile) =>
    pathService.join(
      directory,
      `${NodeCrypto.createHash("sha256")
        .update(`${path}\n${mediaFileRevision(file.info)}`)
        .digest("hex")}.jpg`,
    );

  /** Deletes the oldest thumbnails until `bytes` more fit. */
  const makeRoom = Effect.fn("ImageThumbnails.makeRoom")(function* (bytes: number) {
    const kept = yield* Effect.forEach(yield* fileSystem.readDirectory(directory), (name) => {
      const file = pathService.join(directory, name);
      return fileSystem.stat(file).pipe(
        Effect.map((info) => [
          {
            file,
            size: Number(info.size),
            madeAt: Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() }),
          },
        ]),
        Effect.orElseSucceed(() => []),
      );
    });
    let total = bytes;
    for (const thumbnail of kept.flat().toSorted((left, right) => right.madeAt - left.madeAt)) {
      total += thumbnail.size;
      if (total > MAX_KEPT_BYTES) yield* fileSystem.remove(thumbnail.file, { force: true });
    }
  });

  const create = Effect.fn("ImageThumbnails.create")(
    function* (path: string, file: OpenMediaFile, _limit: Duration.Input) {
      // An agent can write to the file meanwhile, so no more than the size it had.
      const bytes = yield* Stream.mkUint8Array(streamMediaFile(file, 0n, file.info.size)!);
      if (!canHaveThumbnail(path, file.info.size, readImageDimensions(bytes))) return null;
      return yield* Effect.callback<Uint8Array | null, ImageThumbnailError>((resume) => {
        let result: Effect.Effect<Uint8Array | null, ImageThumbnailError> = Effect.succeed(null);
        const worker = new NodeWorkerThreads.Worker(workerSource, {
          eval: true,
          // The desktop app's would set up its compile cache for each image.
          execArgv: [],
          workerData: { baseUrl: import.meta.url, bytes },
          transferList: [bytes.buffer],
        });
        worker.once("message", (thumbnail) => {
          result = Effect.succeed(thumbnail);
        });
        worker.once("error", (cause) => {
          result = Effect.fail(new ImageThumbnailError({ path, cause }));
        });
        // Its memory goes back only now, so each image has its own.
        worker.once("exit", () => resume(result));
        return Effect.promise(() => worker.terminate());
      });
    },
    (thumbnail, _path, _file, limit) => Effect.timeout(thumbnail, limit),
    workers.withPermits(1),
    Effect.tapCause((cause) => Effect.logWarning("Failed to make a thumbnail.", { cause })),
    Effect.catchCause(() => Effect.succeed(null)),
  );

  const keep = Effect.fn("ImageThumbnails.keep")(function* (
    path: string,
    file: OpenMediaFile,
    limit: Duration.Input,
  ) {
    if (!isLargeImage(path, file.info.size)) return null;
    const kept = keptPath(path, file);
    const known = yield* fileSystem.readFile(kept).pipe(Effect.orElseSucceed(() => null));
    if (known !== null) return known;
    const thumbnail = yield* create(path, file, limit);
    if (thumbnail === null) return null;
    yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(
      Effect.andThen(makeRoom(thumbnail.byteLength)),
      // Renamed into place, so another request never reads half of it.
      Effect.andThen(fileSystem.writeFile(`${kept}.part`, thumbnail)),
      Effect.andThen(fileSystem.rename(`${kept}.part`, kept)),
      Effect.catch((cause) => Effect.logWarning("Failed to keep a thumbnail.", { cause })),
    );
    return thumbnail;
  });

  const get = (path: string, file: OpenMediaFile) =>
    keep(path, file, "3 seconds").pipe(
      // After a long wait, the image itself, before a phone or the tunnel gives up.
      Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(null) }),
    );

  // One at a time, and only the path waits, so many images at once cost time instead of memory.
  const worker = yield* makeDrainableWorker((path: string) =>
    Effect.gen(function* () {
      if (!(yield* fileSystem.exists(directory))) return;
      const realPath = yield* fileSystem.realPath(yield* toHostDrivePath(path));
      const file = yield* openMediaFile(realPath);
      // Nobody waits for it, and a busy machine needs longer.
      if (file !== null) yield* keep(realPath, file, "1 minute");
    }).pipe(
      Effect.scoped,
      Effect.provideContext(services),
      Effect.catch((cause) => Effect.logDebug("Could not prepare a thumbnail.", { cause })),
    ),
  );
  return ImageThumbnails.of({ get, prepare: worker.enqueue, prepared: worker.drain });
});

export const layer = Layer.effect(
  PrepareThumbnail,
  Effect.map(ImageThumbnails, (thumbnails) => thumbnails.prepare),
).pipe(Layer.provideMerge(Layer.effect(ImageThumbnails, make)));
