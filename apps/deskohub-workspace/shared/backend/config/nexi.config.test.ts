import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { createServer, type ServerResponse } from "node:http";
import {
  NexiCorrelationIdSchema,
  NexiOrderIdSchema,
  NexiService,
} from "@deskohub/nexi";
import {
  ConfigProvider,
  type Duration,
  Effect,
  Exit,
  Fiber,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import type { env } from "@/env";
import { makeWorkspaceNexiLayer } from "./nexi.config";

/**
 * Requests a hosted payment page from the configured client while Nexi
 * answers only once `answerAfter` has passed on the test clock.
 */
const requestHostedPageAnsweredAfter = async (
  deploymentEnvironment: (typeof env)["VERCEL_ENV"],
  answerAfter: Duration.Input
) => {
  const requestReceived = Promise.withResolvers<ServerResponse>();
  const server = createServer((request, response) => {
    request.resume();
    request.once("end", () => requestReceived.resolve(response));
  });

  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", ready);
  });

  try {
    const { port } = Schema.decodeUnknownSync(
      Schema.Struct({ port: Schema.Number })
    )(server.address());

    return await Effect.gen(function* () {
      const nexi = yield* NexiService;
      const request = yield* Effect.forkChild(
        nexi.createHostedPaymentPage({
          orderId: Schema.decodeUnknownSync(NexiOrderIdSchema)("order-id"),
          correlationId: Schema.decodeUnknownSync(NexiCorrelationIdSchema)(
            "correlation-id"
          ),
          amount: "5000",
          currency: "CZK",
          locale: "en-US",
          resultUrl: "https://example.test/result",
          cancelUrl: "https://example.test/cancel",
          notificationUrl: "https://example.test/webhook",
        })
      );
      const response = yield* Effect.raceFirst(
        Effect.promise(() => requestReceived.promise),
        Fiber.await(request).pipe(
          Effect.flatMap((exit) =>
            Effect.die(
              new Error("Nexi request ended before reaching the server", {
                cause: exit,
              })
            )
          )
        )
      );
      yield* TestClock.adjust(answerAfter);
      response.writeHead(200, {
        "content-type": "application/json",
        connection: "close",
      });
      response.end(
        JSON.stringify({
          hostedPage: "https://pay.example.test",
          securityToken: "security-token",
        })
      );
      return yield* Fiber.await(request);
    }).pipe(
      Effect.provide(makeWorkspaceNexiLayer(deploymentEnvironment)),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            NEXI_API_ORIGIN: `http://127.0.0.1:${port}`,
            NEXI_API_KEY: "test-key",
          })
        )
      ),
      Effect.provide(TestClock.layer()),
      Effect.runPromise
    );
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
};

describe("Workspace Nexi client", () => {
  test("times a production request out at 5 seconds", async () => {
    const exit = await requestHostedPageAnsweredAfter(
      "production",
      "5 seconds"
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(exit).toMatchObject({
      cause: {
        reasons: [
          {
            error: {
              _tag: "NetworkError",
              message: "Failed to connect to Nexi",
            },
          },
        ],
      },
    });
  });

  for (const deploymentEnvironment of ["preview"] as const) {
    test(`accepts a ${deploymentEnvironment} response that arrives after 5 seconds`, async () => {
      const exit = await requestHostedPageAnsweredAfter(
        deploymentEnvironment,
        "29 seconds"
      );

      expect(exit).toEqual(
        Exit.succeed({
          orderId: Schema.decodeUnknownSync(NexiOrderIdSchema)("order-id"),
          hostedPage: "https://pay.example.test",
          securityToken: "security-token",
        })
      );
    });

    test(`times a ${deploymentEnvironment} request out at 30 seconds`, async () => {
      const exit = await requestHostedPageAnsweredAfter(
        deploymentEnvironment,
        "30 seconds"
      );

      expect(Exit.isFailure(exit)).toBe(true);
    });
  }
});
