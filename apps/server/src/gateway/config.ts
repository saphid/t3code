import * as NodeNet from "node:net";
import { PortSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const identity = {
  cert: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
};

const control = {
  ...identity,
  ca: Schema.NonEmptyString,
  controlPort: PortSchema,
};

const route = Schema.Struct({
  port: PortSchema,
  clientFingerprint: Schema.String.check(Schema.isPattern(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/)),
});

const gateway = Schema.Struct({
  ...control,
  bind: Schema.String.check(Schema.makeFilter((host) => NodeNet.isIP(host) !== 0)),
  routes: Schema.NonEmptyArray(route),
}).check(
  Schema.makeFilter(
    ({ routes, controlPort }) =>
      new Set(routes.map((r) => r.clientFingerprint)).size === routes.length &&
      new Set([controlPort, ...routes.map((r) => r.port)]).size === routes.length + 1,
  ),
);

const attachment = Schema.Struct({
  ...control,
  origin: Schema.String.check(
    Schema.makeFilter((value) => {
      const url = URL.parse(value);
      return (
        url !== null &&
        url.protocol === "https:" &&
        url.origin === value &&
        !url.hostname.startsWith("[") &&
        !NodeNet.isIP(url.hostname)
      );
    }),
  ),
});

const publish = Schema.Struct({
  ...identity,
  gateways: Schema.NonEmptyArray(attachment).check(
    Schema.isMaxLength(2),
    Schema.makeFilter((items) => new Set(items.map((item) => item.origin)).size === items.length),
  ),
});

const Config = Schema.Struct({
  gateway: Schema.optionalKey(gateway),
  publish: Schema.optionalKey(publish),
}).check(
  Schema.makeFilter((config) => config.gateway !== undefined || config.publish !== undefined),
);

export type GatewayConfig = typeof Config.Type;

export class GatewayConfigError extends Schema.TaggedError<GatewayConfigError>()(
  "GatewayConfigError",
  { reason: Schema.String },
) {
  override get message() {
    return `Invalid --gateway-config. ${this.reason}`;
  }
}

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Config), {
  onExcessProperty: "error",
});

export const read = Effect.fn("GatewayConfig.read")(function* (filename: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  if (!path.isAbsolute(filename)) {
    return yield* new GatewayConfigError({
      reason: "Use an absolute path to a trusted configuration file.",
    });
  }
  const raw = yield* fs.readFileString(filename);
  // A schema issue can include the input. Never print the operator's file.
  const result = yield* Effect.result(decode(raw));
  if (result._tag === "Success") return result.success;
  return yield* new GatewayConfigError({
    reason:
      "Check the gateway and publish fields, unique ports and certificate fingerprints, and HTTPS origins without paths.",
  });
});
