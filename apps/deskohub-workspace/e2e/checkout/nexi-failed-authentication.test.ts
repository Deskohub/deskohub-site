import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  expectFailedAuthenticationStatus,
  readLoggedFailure,
} from "./nexi-failed-authentication";

const providerOrderId = "DSYNTHETICORDER00000000001";
const previewLogs = {
  baseUrl: "https://deskohub-workspace-site-synthetic.vercel.app",
  expectedHost: "deskohub-workspace-site-synthetic.vercel.app",
  vercelProjectId: "workspace-preview-project",
  vercelToken: "synthetic-token",
};
const rejected = [
  "200 GET https://xpaysandbox.nexigroup.com/authorization-stub/ui/threeds/one/synthetic/auth",
  "200 POST https://xpaysandbox.nexigroup.com/npg-be-authorization-stub/api/public/threeds/one/synthetic/auth/reject",
].join("\n");

test("reads Nexi's own result for exactly this order from the app's log", () => {
  const line = (orderId: string) =>
    `level=Debug message="Nexi selected payment operations" message="{\\"executedOperationResult\\":undefined,\\"failedOperationResult\\":\\"FAILED\\"}" orderId=${orderId} amount=1`;

  expect(readLoggedFailure(line(providerOrderId), providerOrderId)).toBe(
    "FAILED"
  );
  expect(readLoggedFailure(line("DOTHER"), providerOrderId)).toBeUndefined();
  expect(
    readLoggedFailure(
      line(providerOrderId).replace("selected", "other"),
      providerOrderId
    )
  ).toBeUndefined();
});

const expectStatus = (
  stored: string | null,
  answer: string | undefined,
  { log = rejected, readable = true } = {}
) =>
  Effect.runPromise(
    expectFailedAuthenticationStatus(
      { previewLogs: readable ? previewLogs : undefined },
      {
        last_provider_status: stored,
        payment_attempt_created_at: Temporal.Instant.from(
          "2026-11-02T10:00:00Z"
        ),
        provider_order_id: providerOrderId,
      },
      log,
      () => Effect.succeed(answer)
    )
  );

test("accepts a technical failure only as Nexi's own answer to a rejection it took", async () => {
  expect(await expectStatus("FAILED", "FAILED")).toBe("FAILED");
});

test.each([
  ["Nexi answered as documented", "FAILED", "THREEDS_FAILED", {}],
  ["Nexi's answer isn't known", "FAILED", undefined, {}],
  ["the log can't be read", "FAILED", "FAILED", { readable: false }],
  ["Nexi took no rejection", "FAILED", "FAILED", { log: "" }],
  ["another decline was stored", "DECLINED", "DECLINED", {}],
  ["nothing was stored", null, "FAILED", {}],
  ["the documented status was stored", "THREEDS_FAILED", "FAILED", {}],
] as const)(
  "expects the documented status when %s",
  async (_case, stored, answer, options) => {
    expect(await expectStatus(stored, answer, options)).toBe("THREEDS_FAILED");
  }
);
