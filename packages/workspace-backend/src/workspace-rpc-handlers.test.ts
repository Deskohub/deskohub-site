import { expect, test } from "bun:test";
import { CampaignUnsubscribeTokenInvalid } from "@deskohub/workspace-domain/features/email-campaigns/campaign-token-errors";
import {
  CampaignUnsubscribeRejected,
  CampaignUnsubscribeToken,
  EmailPreferencesRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Option, References } from "effect";
import { RpcTest } from "effect/rpc";
import { CampaignUnsubscribeService } from "./features/email-campaigns/backend/campaign-unsubscribe.service";
import {
  CallerContextLive,
  WorkspaceRpcHandlers,
} from "./workspace-rpc-handlers";

const token = CampaignUnsubscribeToken.make(
  `${Buffer.from(JSON.stringify(["synthetic-send", "synthetic-customer"])).toString("base64url")}.${"A".repeat(43)}`
);
const interrupted = CampaignUnsubscribeToken.make("synthetic-interrupt");
const rejected = CampaignUnsubscribeToken.make(
  `${Buffer.from(JSON.stringify(["synthetic-send", "missing-customer"])).toString("base64url")}.${"A".repeat(43)}`
);

test("serves the first email preferences slice through RpcTest", async () => {
  let withdrawn = false;
  const accessToken = "b".repeat(43);
  const email = ["synthetic", "example.test"].join("@");
  const customerId = "synthetic-customer";
  const events: unknown[] = [];
  const logger = Logger.make((options) => {
    if (
      Array.isArray(options.message) &&
      (options.message[0] === "rpc_outcome" ||
        options.message[0] === "rpc_interrupted")
    ) {
      const annotations = options.fiber.getRef(
        References.CurrentLogAnnotations
      );
      expect(Number.isInteger(annotations.durationMs)).toBe(true);
      events.push({
        message: options.message,
        level: options.logLevel,
        annotations,
        causes: options.cause.reasons,
      });
    }
  });
  const testService = Layer.succeed(CampaignUnsubscribeService, {
    sign: () => Effect.succeed(token),
    openPreferences: (input) => {
      if (input === interrupted) return Effect.interrupt;
      return input === token
        ? Effect.succeed(accessToken)
        : Effect.fail(new CampaignUnsubscribeTokenInvalid());
    },
    unsubscribe: (input) =>
      input === rejected
        ? Effect.die(
            new Error(`${input} ${accessToken} ${email} ${customerId}`)
          )
        : Effect.sync(() => {
            if (withdrawn) return "unchanged";
            withdrawn = true;
            return "withdrawn";
          }),
  });
  const { grant, failure, first, second, defect } = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(EmailPreferencesRpcs);
      const grant = yield* client["EmailPreferences.openPreferences"]({
        token,
      });
      const failure = yield* Effect.flip(
        client["EmailPreferences.openPreferences"]({ token: rejected })
      );
      const first = yield* client["EmailPreferences.unsubscribeOneClick"]({
        token,
      });
      const second = yield* client["EmailPreferences.unsubscribeOneClick"]({
        token,
      });
      const defect = yield* Effect.exit(
        client["EmailPreferences.unsubscribeOneClick"]({ token: rejected })
      );
      const cancelled = yield* Effect.exit(
        client["EmailPreferences.openPreferences"]({ token: interrupted })
      );
      expect(cancelled._tag).toBe("Failure");
      return { grant, failure, first, second, defect };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          WorkspaceRpcHandlers.pipe(Layer.provide(testService)),
          CallerContextLive,
          Logger.layer([logger]),
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        )
      )
    )
  );

  expect<string>(grant.accessToken).toBe("b".repeat(43));
  expect<string>(grant.accessToken).not.toBe(token);
  expect(failure).toBeInstanceOf(CampaignUnsubscribeRejected);
  expect(first).toBe("withdrawn");
  expect(second).toBe("unchanged");
  expect(defect._tag).toBe("Failure");
  const event = (
    level: string,
    rpcMethod: string,
    rpcOutcome: string,
    rpcErrorTag: string
  ) => ({
    message: ["rpc_outcome"],
    level,
    annotations: {
      rpcMethod,
      rpcOutcome,
      rpcErrorTag,
      durationMs: expect.any(Number),
    },
    causes: [],
  });
  expect(events).toEqual([
    event("Info", "EmailPreferences.openPreferences", "success", "none"),
    event(
      "Warn",
      "EmailPreferences.openPreferences",
      "typed_failure",
      "CampaignUnsubscribeRejected"
    ),
    event("Info", "EmailPreferences.unsubscribeOneClick", "success", "none"),
    event("Info", "EmailPreferences.unsubscribeOneClick", "success", "none"),
    event("Error", "EmailPreferences.unsubscribeOneClick", "defect", "defect"),
    {
      message: ["rpc_interrupted"],
      level: "Info",
      annotations: {
        rpcMethod: "EmailPreferences.openPreferences",
        durationMs: expect.any(Number),
      },
      causes: [],
    },
  ]);
  for (const value of [token, rejected, accessToken, email, customerId]) {
    expect(JSON.stringify(events)).not.toContain(value);
  }
});
