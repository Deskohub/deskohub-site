import { expect, test } from "bun:test";
import { CampaignUnsubscribeTokenInvalid } from "@deskohub/workspace-domain/features/email-campaigns/campaign-token-errors";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  CampaignUnsubscribeRejected,
  CampaignUnsubscribeToken,
  CapabilitiesRpcs,
  CapabilityExchange,
  CapabilityExchangeRejected,
  EmailPreferencesRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import {
  ConfigProvider,
  Effect,
  Layer,
  Logger,
  Option,
  References,
  Schema,
} from "effect";
import { RpcTest } from "effect/rpc";
import { CampaignUnsubscribeService } from "./features/email-campaigns/backend/campaign-unsubscribe.service";
import { openReservationAccessCookie } from "./features/reservation/backend/reservation-access-cookie";
import { createReservationAccessToken } from "./features/reservation/backend/reservation-access-token";
import { CurrentAgentTraffic } from "./shared/backend/workspace-request-context";
import {
  capturedCloudLog,
  crash,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
  expectNothingPersonal,
} from "./shared/testing/cloud-log-fixtures";
import {
  CallerContextLive,
  CapabilityRpcHandlers,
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

test.each([
  ["a browser", {}, { category: "unclassified" }],
  [
    "an agent its user agent names",
    { userAgent: "Claude-User/1.0" },
    { category: "ai_user_agent", name: "claude" },
  ],
  [
    "an agent that signs its requests",
    { signatureAgent: '"https://chatgpt.com"' },
    { category: "ai_user_agent", name: "chatgpt" },
  ],
] as const)(
  "handles a call under the agent traffic of %s",
  async (_, agent: {
    userAgent?: string;
    signatureAgent?: string;
  }, traffic) => {
    let seen: unknown;
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(EmailPreferencesRpcs);
        yield* client["EmailPreferences.openPreferences"]({ token });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            WorkspaceRpcHandlers.pipe(
              Layer.provide(
                Layer.mock(CampaignUnsubscribeService)({
                  openPreferences: () =>
                    Effect.map(CurrentAgentTraffic, (current) => {
                      seen = current;
                      return "b".repeat(43);
                    }),
                })
              )
            ),
            CallerContextLive,
            layerCallerContextClient({
              correlationId: crypto.randomUUID(),
              locale: "cs-CZ",
              clientAddress: Option.none(),
              userAgent: Option.some(
                agent.userAgent ?? "Mozilla/5.0 (KHTML, like Gecko)"
              ),
              ...(agent.signatureAgent && {
                signatureAgent: agent.signatureAgent,
              }),
            })
          )
        )
      )
    );
    expect(seen).toEqual(traffic);
  }
);

test("exchanges a link through RPC for a cookie bound to its reservation and locale", async () => {
  const orderId = workspaceReservationIdSchema.make("synthetic-order");
  const caller = {
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
  } as const;

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(CapabilitiesRpcs);
      const token = yield* createReservationAccessToken({
        orderId,
        locale: caller.locale,
      });
      const input = Schema.decodeUnknownSync(CapabilityExchange)({
        kind: "reservation-access",
        locale: caller.locale,
        token,
        orderId,
      });
      const cookie = yield* client["Capabilities.exchange"](input);
      const claims = yield* openReservationAccessCookie({
        orderId,
        value: cookie.value,
      });
      const wrongOrder = yield* Effect.flip(
        client["Capabilities.exchange"]({
          ...input,
          orderId: "different-order",
        })
      );
      const wrongKind = yield* Effect.flip(
        client["Capabilities.exchange"]({ ...input, kind: "invitation" })
      );
      return { cookie, claims, wrongOrder, wrongKind };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          CapabilityRpcHandlers,
          CallerContextLive,
          layerCallerContextClient(caller)
        )
      ),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          RESERVATION_ACCESS_TOKEN_SECRET:
            "synthetic reservation capability test key",
        })
      )
    )
  );

  expect(result.cookie).toMatchObject({
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
  });
  expect(result.claims).toMatchObject({ orderId, locale: caller.locale });
  expect(result.wrongOrder).toBeInstanceOf(CapabilityExchangeRejected);
  expect(result.wrongKind).toBeInstanceOf(CapabilityExchangeRejected);
});

/** Unsubscribes over a service whose call ends as `outcome`. */
const unsubscribeOver = async (
  outcome: ReturnType<typeof CampaignUnsubscribeService.Service.unsubscribe>
) => {
  const { lines, layer } = capturedCloudLog();
  const exit = await Effect.runPromise(
    RpcTest.makeClient(EmailPreferencesRpcs).pipe(
      Effect.flatMap((client) =>
        client["EmailPreferences.unsubscribeOneClick"]({ token })
      ),
      Effect.exit,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          WorkspaceRpcHandlers.pipe(
            Layer.provide(
              Layer.mock(CampaignUnsubscribeService)({
                unsubscribe: () => outcome,
              })
            )
          ),
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(Layer.provideMerge(layer))
      )
    )
  );
  return { exit, lines: lines.filter((line) => line.includes('"ERROR"')) };
};

test("logs a crashed call's nested causes and still crashes it", async () => {
  const { exit, lines } = await unsubscribeOver(Effect.die(crash()));

  expect(exit).toMatchObject({
    _tag: "Failure",
    cause: { reasons: [{ _tag: "Die" }] },
  });
  const crashes = lines.filter((line) => line.includes("rpc_call_crashed"));
  expect(crashes).toHaveLength(1);
  expect(crashes[0]).toContain('"errorType":"TypeError"');
  expect(crashes[0]).toContain('"errorType":"RangeError"');
  expect(crashes[0]).toContain(
    '"rpcMethod":"EmailPreferences.unsubscribeOneClick"'
  );
  expectNothingPersonal(lines);
});

test("logs an email preferences call that couldn't be read once, with its causes", async () => {
  const { exit, lines } = await unsubscribeOver(Effect.fail(databaseFailure()));

  expect(exit).toMatchObject({
    _tag: "Failure",
    cause: { reasons: [{ _tag: "Die" }] },
  });
  expectFailureLogged(
    lines.filter((line) => !line.includes("rpc_outcome")),
    {
      rpc: "EmailPreferences.unsubscribeOneClick",
      answer: "EmailPreferencesUnavailable",
      causes: databaseFailureCauses,
    }
  );
});
