// oxlint-disable effecttsgo/global-timers -- The heartbeat lives exactly as long as its Node HTTP/2 session.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Check the operator's certificate against each published DNS name before dialing.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The application already owns the Node HTTP listener.
import type * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Terminate HTTPS directly on a duplex stream without opening a port.
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node HTTP/2 accepts a duplex socket for both ends of the attachment.
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

import { GatewayConfigError, type GatewayConfig } from "./config.ts";

const protocol = "t3-gateway/1";
const handshakeTimeout = 10_000;
const maxStreams = 64;
const mebibyte = 1024 * 1024;
const streamWindow = mebibyte;
const connectionWindow = 4 * streamWindow;
// Node 26 charges unread data to the session even after replenishing connection credit.
// Allow one window per paused stream plus headroom for writes, framing and heartbeats.
const maxSessionMemory = Math.ceil((maxStreams * streamWindow) / mebibyte) + 16;

class GatewayListenError extends Schema.TaggedError<GatewayListenError>()("GatewayListenError", {
  port: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Could not start the private-host gateway on port ${this.port}.`;
  }
}

const credentials = Effect.fn("Gateway.credentials")(function* (files: {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = Effect.fn("Gateway.readPem")(function* (filename: string) {
    if (!path.isAbsolute(filename)) {
      return yield* new GatewayConfigError({
        reason: "Certificate and key paths must be absolute.",
      });
    }
    return yield* fs.readFileString(filename);
  });
  const options = {
    cert: yield* read(files.cert),
    key: yield* read(files.key),
    ...(files.ca ? { ca: yield* read(files.ca) } : {}),
  };
  const secureContext = yield* Effect.try({
    try: () => NodeTls.createSecureContext(options),
    catch: () =>
      new GatewayConfigError({ reason: "Check the PEM certificates and their matching keys." }),
  });
  return { options, secureContext };
});

function monitor(session: NodeHttp2.Http2Session) {
  const setWindow = () => {
    if (!session.destroyed && !session.closed) session.setLocalWindowSize(connectionWindow);
  };
  if (session.connecting) session.once("connect", setWindow);
  else setWindow();
  let pending = false;
  const stop = () => session.destroy();
  session.on("error", stop);
  session.once("goaway", stop);
  const timer = setInterval(() => {
    if (pending || session.closed || session.destroyed) return stop();
    pending = true;
    session.ping((error) => {
      if (error) stop();
      pending = false;
    });
  }, 15_000);
  session.once("close", () => clearInterval(timer));
}

// The private host dials out, but the gateway opens a stream for each incoming client.
export function openGatewaySession(socket: NodeStream.Duplex) {
  const session = NodeHttp2.connect("https://gateway.invalid", {
    createConnection: () => socket,
    maxSessionMemory,
    settings: { enablePush: false, maxConcurrentStreams: 0, initialWindowSize: streamWindow },
  });
  monitor(session);
  return session;
}

export function openPublisherSession(socket: NodeStream.Duplex) {
  const session = NodeHttp2.performServerHandshake(socket, {
    maxSessionMemory,
    settings: { maxConcurrentStreams: maxStreams, initialWindowSize: streamWindow },
  });
  monitor(session);
  return session;
}

const listen = Effect.fn("Gateway.listen")(function* (
  server: NodeNet.Server,
  host: string,
  port: number,
) {
  const sockets = new Set<NodeNet.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const socket of sockets) socket.destroy();
    }),
  );
  const signal = yield* Effect.abortSignal;
  yield* Effect.callback<void, GatewayListenError>((resume) => {
    const failed = (cause: Error) => resume(Effect.fail(new GatewayListenError({ port, cause })));
    server.once("error", failed);
    server.listen({ host, port, signal }, () => {
      server.off("error", failed);
      resume(Effect.void);
    });
  });
});

const forward = Effect.fn("Gateway.forward")(function* (
  config: NonNullable<GatewayConfig["gateway"]>,
) {
  const sessions = new Map<number, NodeHttp2.ClientHttp2Session>();
  const { options } = yield* credentials(config);
  const control = NodeTls.createServer(
    {
      ...options,
      handshakeTimeout,
      requestCert: true,
      rejectUnauthorized: true,
      ALPNProtocols: [protocol],
    },
    (socket) => {
      const fingerprint = socket.getPeerCertificate().fingerprint256;
      const route = config.routes.find((entry) => entry.clientFingerprint === fingerprint);
      if (!route || socket.alpnProtocol !== protocol) return socket.destroy();

      const session = openGatewaySession(socket);
      session.once("remoteSettings", () => {
        const old = sessions.get(route.port);
        sessions.set(route.port, session);
        old?.destroy();
      });
      session.once("close", () => {
        if (sessions.get(route.port) === session) sessions.delete(route.port);
      });
    },
  );
  control.maxConnections = config.routes.length + 32;
  for (const { port } of config.routes) {
    const ingress = NodeNet.createServer((client) => {
      const session = sessions.get(port);
      if (!session || session.closed || session.destroyed) return client.destroy();
      const stream = session.request(
        { ":method": "CONNECT", ":authority": "t3" },
        { endStream: false },
      );
      client.on("error", () => stream.destroy());
      client.once("close", () => stream.destroy());
      stream.on("error", () => client.destroy());
      stream.once("close", () => client.destroy());
      client.pipe(stream);
      stream.pipe(client);
    });
    ingress.maxConnections = maxStreams;
    yield* listen(ingress, config.bind, port);
  }
  yield* listen(control, config.bind, config.controlPort);
});

export const makeEndpoint = Effect.fn("Gateway.makeEndpoint")(function* (
  app: NodeHttp.Server,
  origin: URL,
  options: NodeHttps.ServerOptions,
) {
  const server = NodeHttps.createServer({ ...options, handshakeTimeout });
  yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
  // We feed streams through "connection" without binding a port. Node starts its header
  // and request deadline tracker on "listening" and clears it on close().
  server.emit("listening");
  const accept = (request: NodeHttp.IncomingMessage) => {
    if (request.headers.host?.toLowerCase() !== origin.host || !request.url?.startsWith("/")) {
      request.socket.destroy();
      return false;
    }
    delete request.headers.forwarded;
    delete request.headers["x-forwarded-for"];
    delete request.headers["x-forwarded-host"];
    request.headers["x-forwarded-proto"] = "https";
    return true;
  };
  server.on("request", (request, response) => {
    if (accept(request)) app.emit("request", request, response);
  });
  server.on("upgrade", (request, socket, head) => {
    if (accept(request)) app.emit("upgrade", request, socket, head);
  });
  return server;
});

const prepareAttachments = Effect.fn("Gateway.prepareAttachments")(function* (
  config: NonNullable<GatewayConfig["publish"]>,
  app: NodeHttp.Server,
) {
  const { options } = yield* credentials(config);
  const certificate = new NodeCrypto.X509Certificate(options.cert);
  return yield* Effect.forEach(
    config.gateways,
    Effect.fn("Gateway.prepareAttachment")(function* (route) {
      const origin = new URL(route.origin);
      if (!certificate.checkHost(origin.hostname)) {
        return yield* new GatewayConfigError({
          reason: "The HTTPS certificate must cover every published hostname.",
        });
      }
      const { secureContext } = yield* credentials(route);
      const server = yield* makeEndpoint(app, origin, options);
      const attach = Effect.callback<boolean>((resume) => {
        const socket = NodeTls.connect({
          host: origin.hostname,
          servername: origin.hostname,
          port: route.controlPort,
          secureContext,
          rejectUnauthorized: true,
          ALPNProtocols: [protocol],
        });
        let session: NodeHttp2.ServerHttp2Session | undefined;
        let connected = false;
        socket.setTimeout(handshakeTimeout, () => socket.destroy());
        socket.on("error", () => socket.destroy());
        socket.once("close", () => resume(Effect.succeed(connected)));
        socket.once("secureConnect", () => {
          if (socket.alpnProtocol !== protocol) return socket.destroy();
          socket.setTimeout(0);
          session = openPublisherSession(socket);
          session.once("remoteSettings", () => {
            connected = true;
          });
          session.on("stream", (stream, headers) => {
            stream.on("error", () => stream.destroy());
            if (headers[":method"] !== "CONNECT" || headers[":authority"] !== "t3") {
              return stream.close(NodeHttp2.constants.NGHTTP2_REFUSED_STREAM);
            }
            stream.respond();
            server.emit("connection", stream);
          });
        });
        return Effect.sync(() => {
          session?.destroy();
          socket.destroy();
        });
      });
      return Effect.gen(function* () {
        let delay = 500;
        while (true) {
          const connected = yield* attach;
          if (connected) delay = 500;
          if (delay === 500) {
            yield* Effect.logWarning("Private host gateway disconnected. Retrying.", {
              origin: route.origin,
            });
          }
          yield* Effect.sleep(yield* Random.nextIntBetween(delay / 2, delay));
          delay = Math.min(30_000, delay * 2);
        }
      });
    }),
  );
});

export const start = Effect.fn("Gateway.start")(function* (
  config: GatewayConfig,
  app: NodeHttp.Server,
) {
  const attachments = config.publish ? yield* prepareAttachments(config.publish, app) : [];
  if (config.gateway) yield* forward(config.gateway);
  for (const attach of attachments) yield* Effect.forkScoped(attach);
});
