// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node X509Certificate exposes the exact fingerprint used by the TLS peer.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The gateway attaches to a Node HTTP listener.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- duplexPair supplies the TLS endpoint with an in-memory Node socket.
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { TEST_CERT, TEST_KEY } from "../../testkit/TestCertificate.ts";
import * as Gateway from "./transport.ts";

it("keeps heartbeats moving while transfers have paused readers", async () => {
  const [client, server] = NodeStream.duplexPair();
  const publisher = Gateway.openPublisherSession(server);
  const gateway = Gateway.openGatewaySession(client);
  const uploads: NodeHttp2.ServerHttp2Stream[] = [];
  publisher.on("stream", (stream) => {
    stream.respond();
    uploads.push(stream.pause());
  });
  try {
    // Twelve unread windows exceed Node 26's default session budget in each direction.
    const downloads = Array.from({ length: 12 }, () =>
      gateway.request({ ":method": "CONNECT", ":authority": "t3" }, { endStream: false }).pause(),
    );
    await Promise.all(downloads.map((stream) => NodeEvents.EventEmitter.once(stream, "response")));
    const data = Buffer.alloc(1024 * 1024);
    for (const streams of [downloads, uploads]) {
      await Promise.all(
        streams.map(
          (stream) =>
            new Promise<void>((resolve, reject) => {
              stream.write(data, (error) => (error ? reject(error) : resolve()));
            }),
        ),
      );
    }
    for (const session of [publisher, gateway]) {
      await new Promise<void>((resolve, reject) => {
        session.ping((error) => (error ? reject(error) : resolve()));
      });
    }
    for (const stream of [...uploads, ...downloads]) {
      expect(stream.readableLength).toBe(data.length);
    }
  } finally {
    publisher.destroy();
    gateway.destroy();
  }
});

it.live(
  "enforces request deadlines on a reused gateway connection without a response idle timer",
  () =>
    Effect.gen(function* () {
      const app = NodeHttp.createServer((request, response) => {
        request.resume().on("end", () => response.end("ready"));
      });
      const endpoint = yield* Gateway.makeEndpoint(app, new URL("https://127.0.0.1"), {
        cert: TEST_CERT,
        key: TEST_KEY,
        requestTimeout: 100,
        connectionsCheckingInterval: 10,
      });
      expect(endpoint.listening).toBe(false);
      expect(endpoint.timeout).toBe(0);
      yield* Effect.promise(async () => {
        const [client, server] = NodeStream.duplexPair();
        endpoint.emit("connection", server);
        const socket = NodeTls.connect({ socket: client, host: "127.0.0.1", ca: TEST_CERT });
        try {
          socket.setEncoding("utf8");
          socket.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
          let responses = "";
          for await (const chunk of socket) {
            responses += chunk;
            // Some Node versions deliver the 408 over duplexPair without forwarding EOF.
            if (responses.includes("408 Request Timeout")) break;
            if (responses.endsWith("ready")) {
              // Hold the second request's body until the server reports its deadline.
              socket.write("POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1\r\n\r\n");
            }
          }
          expect(responses).toContain("200 OK");
          expect(responses).toContain("408 Request Timeout");
        } finally {
          socket.destroy();
          server.destroy();
        }
      });
    }).pipe(Effect.scoped),
);

it.live("a trusted host receives only the gateway port pinned to its certificate", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const net = yield* NetService.NetService;
    const directory = yield* fs.makeTempDirectoryScoped();
    const cert = path.join(directory, "cert.pem");
    const key = path.join(directory, "key.pem");
    yield* fs.writeFileString(cert, TEST_CERT);
    yield* fs.writeFileString(key, TEST_KEY);
    const bind = "127.0.0.1";
    const controlPort = yield* net.reserveLoopbackPort(bind);
    const own = yield* net.reserveLoopbackPort(bind);
    const other = yield* net.reserveLoopbackPort(bind);
    const fingerprint = new NodeCrypto.X509Certificate(TEST_CERT).fingerprint256;
    yield* Gateway.start(
      {
        gateway: {
          bind,
          controlPort,
          cert,
          key,
          ca: cert,
          routes: [
            { port: other, clientFingerprint: "00:".repeat(31) + "00" },
            { port: own, clientFingerprint: fingerprint },
          ],
        },
      },
      NodeHttp.createServer(),
    );

    yield* Effect.promise(async () => {
      const socket = NodeTls.connect({
        host: bind,
        port: controlPort,
        cert: TEST_CERT,
        key: TEST_KEY,
        ca: TEST_CERT,
        ALPNProtocols: ["t3-gateway/1"],
      });
      await NodeEvents.EventEmitter.once(socket, "secureConnect");
      const host = NodeHttp2.performServerHandshake(socket);
      host.on("stream", (stream) => {
        stream.respond();
        stream.end("private host");
      });
      try {
        // Acknowledging our settings proves the gateway processed this attachment.
        await NodeEvents.EventEmitter.once(host, "localSettings");
        const read = async (port: number) => {
          const client = NodeNet.connect(port, bind);
          let received = "";
          client.setEncoding("utf8").on("data", (chunk) => {
            received += chunk;
          });
          await NodeEvents.EventEmitter.once(client, "end");
          return received;
        };
        expect(await read(other)).toBe("");
        expect(await read(own)).toBe("private host");
      } finally {
        host.destroy();
      }
    });
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NetService.layer, NodeServices.layer))),
);
