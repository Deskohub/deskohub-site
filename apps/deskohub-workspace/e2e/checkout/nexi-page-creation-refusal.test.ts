import { beforeEach, describe, expect, test } from "bun:test";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { makeRecordingWorkspaceDatabase } from "@/shared/testing/workspace-recording-database.test-utils";
import { withInstantSleeps } from "@/shared/testing/workspace-test-clock.test-utils";
import { E2EDatabase } from "../integrations/database.service";
import {
  classifyPageCreationFailure,
  explainMissingPaymentPage,
  findPageCreationFailure,
} from "./nexi-page-creation-refusal";

const attemptId = paymentAttemptIdSchema.make(
  "019f7082-1bec-7ab4-8fcd-2f0fdfd9dd72"
);
const otherAttemptId = "019f7082-1bec-7ab4-8fcd-2f0fdfd9dd73";
const orderId = "019f7082-1bec-7ab4-8fcd-2f0fdfd9dd71";
const access = {
  expectedHost: "deskohub-workspace-site-synthetic.vercel.app",
  vercelProjectId: "workspace-preview-project",
  vercelToken: "synthetic-token",
};
const previewLogs = { ...access, baseUrl: `https://${access.expectedHost}` };

// The app's log line, as the preview's runtime log returns it.
const failureLine = (
  error: Record<string, unknown>,
  attempt: string = attemptId
) =>
  `timestamp=2026-11-02T10:00:01.000Z level=Error fiber=#1 message="Nexi hosted payment page request failed" message="${JSON.stringify(
    { error: { _tag: "ExternalAPIError", ...error } }
  ).replaceAll(
    '"',
    '\\"'
  )}" boundary=action paymentAttemptId=${attempt} paymentAttemptState=created`;

test.each([
  [{ statusCode: 503 }, "nexi_payment_session_unavailable"],
  [{ statusCode: 500 }, "nexi_payment_session_unavailable"],
  [{ statusCode: 500, errorCode: "GW0001" }, "nexi_payment_session_refused"],
  [
    { statusCode: 503, unrecognizedErrorCode: "XY0001" },
    "nexi_payment_session_refused",
  ],
  // A reason names something wrong with the request, whatever the code.
  [
    { statusCode: 500, reason: "invalid.merchant-url" },
    "nexi_payment_session_refused",
  ],
  [{ statusCode: 421 }, "nexi_payment_session_refused"],
  [{ _tag: "NetworkError" }, undefined],
] as const)("explains a page creation that failed with %p", (error, code) => {
  expect(classifyPageCreationFailure(failureLine(error), attemptId)).toBe(code);
  expect(
    classifyPageCreationFailure(failureLine(error, otherAttemptId), attemptId)
  ).toBeUndefined();
});

test("takes no other failure for a refused page", () => {
  expect(
    classifyPageCreationFailure(
      failureLine({ statusCode: 503 }).replace(
        "Nexi hosted payment page request failed",
        "Workspace checkout submission failed"
      ),
      attemptId
    )
  ).toBeUndefined();
});

describe("the preview's runtime log", () => {
  let answers: Response[] = [];
  let searched: (string | null)[] = [];
  beforeEach(() => {
    searched = [];
  });
  const http = FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(
        FetchHttpClient.Fetch,
        Object.assign(
          async (input: URL | RequestInfo) => {
            const url = new URL(
              input instanceof Request ? input.url : String(input)
            );
            if (url.hostname === "api.vercel.com") {
              return Response.json({
                id: "dpl-synthetic",
                ownerId: "team-synthetic",
                projectId: access.vercelProjectId,
              });
            }
            searched.push(url.searchParams.get("search"));
            return answers.shift() ?? logPage();
          },
          { preconnect: () => {} }
        )
      )
    )
  );
  const logPage = (...messages: readonly string[]) =>
    Response.json({
      hasMoreRows: false,
      rows:
        messages.length === 0
          ? []
          : [
              {
                deploymentId: "dpl-synthetic",
                logs: messages.map((message) => ({ message })),
                requestId: "request-synthetic",
                timestamp: "2026-11-02T10:00:01.000Z",
              },
            ],
    });
  const find = (waitMs?: number) =>
    Effect.runPromise(
      findPageCreationFailure(
        access,
        {
          payment_attempt_created_at: Temporal.Instant.from(
            "2026-11-02T10:00:00Z"
          ),
          payment_attempt_id: attemptId,
        },
        waitMs
      ).pipe(withInstantSleeps, Effect.provide(http))
    );

  test("is read until it names the attempt's failure", async () => {
    answers = [
      logPage(),
      new Response(null, { status: 503 }),
      logPage("synthetic other line", failureLine({ statusCode: 503 })),
    ];

    expect(await find()).toBe("nexi_payment_session_unavailable");
    expect(searched).toEqual([attemptId, attemptId, attemptId]);
  });

  test("proves nothing when it can't be read", async () => {
    answers = Array.from(
      { length: 50 },
      () => new Response(null, { status: 403 })
    );

    expect(await find(50)).toBeUndefined();
  });
});

describe("a payment that did not start", () => {
  const explain = async (attempt: readonly unknown[] | undefined) => {
    const database = await makeRecordingWorkspaceDatabase();
    database.setRows([attempt ? [attempt] : []]);
    let asked = 0;
    const code = await Effect.runPromise(
      explainMissingPaymentPage({ previewLogs }, orderId, () =>
        Effect.sync(() => {
          asked += 1;
          return "nexi_payment_session_unavailable" as const;
        })
      ).pipe(Effect.provide(Layer.succeed(E2EDatabase, { db: database.db })))
    );
    return { asked, code };
  };
  const createdAt = "2026-11-02 10:00:00+00";

  test("is explained by the log of its Nexi attempt without a page", async () => {
    expect(
      await explain([attemptId, createdAt, "nexi", null, "created"])
    ).toEqual({ asked: 1, code: "nexi_payment_session_unavailable" });
  });

  test.each([
    ["there is no attempt", undefined],
    [
      "the provider isn't Nexi",
      [attemptId, createdAt, "mock", null, "created"],
    ],
    ["it has a page", [attemptId, createdAt, "nexi", "token", "created"]],
    ["it ended", [attemptId, createdAt, "nexi", null, "failed"]],
  ] as const)("is the app's own failure when %s", async (_case, attempt) => {
    expect(await explain(attempt)).toEqual({
      asked: 0,
      code: "checkout_payment_not_started",
    });
  });
});
