import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { listPaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { getPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { Effect, Layer } from "effect";
import type { submitReservationRemotely } from "@/features/checkout/backend/checkout/reservation-payment-transport.server";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

mock.module("server-only", () => ({}));
await mockWorkspaceActionRequest();
const remote = mock<typeof submitReservationRemotely>(() =>
  Effect.succeed({ status: "in_progress" as const, message: "" })
);
mock.module(
  "@/features/checkout/backend/checkout/reservation-payment-transport.server",
  () => ({ submitReservationRemotely: remote })
);
/** What the renewal release answers, one entry per read; the last one stays. */
const decisions: boolean[] = [];
let reads = 0;
const renewalGate = await import(
  "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate"
);
mock.module(
  "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate",
  () => ({
    ...renewalGate,
    CoworkUnlimitedAutoRenewalReleaseGateForRun: Layer.unwrap(
      Effect.sync(() => {
        const open = decisions[Math.min(reads, decisions.length - 1)] ?? false;
        reads += 1;
        return renewalGate.CoworkUnlimitedAutoRenewalReleaseGate.fromDecision(
          open
        );
      })
    ),
  })
);

const { submitReservation } = await import("./submit-reservation");

const previousTransport = process.env.WORKSPACE_CHECKOUT_TRANSPORT;
process.env.WORKSPACE_CHECKOUT_TRANSPORT = "rpc";
afterAll(() => {
  if (previousTransport === undefined)
    delete process.env.WORKSPACE_CHECKOUT_TRANSPORT;
  else process.env.WORKSPACE_CHECKOUT_TRANSPORT = previousTransport;
});
beforeEach(() => {
  remote.mockClear();
  reads = 0;
});

const locale = "en-US";
const shown = (renewalOffered: boolean) =>
  listPaymentSubmitDocuments(
    getPublishedPaymentDocuments(locale, renewalOffered)
  ).map(({ key, hash }) => ({ key, hash }));
const submit = (acceptedDocuments?: ReturnType<typeof shown>) =>
  submitReservation({
    locale,
    payStateToken: "synthetic-pay-state",
    legalConsent: true,
    ...(acceptedDocuments && { acceptedDocuments }),
  });

test.each([true, false])(
  "a booking asks again when the terms changed while Pay was open (offered=%s)",
  async (offered) => {
    decisions.splice(0, decisions.length, offered);
    const result = await submit(shown(!offered));
    expect(result.data).toEqual({
      status: "terms_changed",
      documents: shown(offered),
    });
    expect(remote).not.toHaveBeenCalled();
  }
);

test.each([true, false])(
  "a booking records the versions it checked when the release moves meanwhile (offered=%s)",
  async (offered) => {
    decisions.splice(0, decisions.length, offered, !offered);
    const result = await submit(shown(offered));
    expect(result.data).toMatchObject({ status: "in_progress" });
    expect(remote.mock.calls[0]?.[1]).toEqual(
      getPublishedPaymentDocuments(locale, offered)
    );
    expect(reads).toBe(1);
  }
);

test("a Pay page opened before it sent its versions can still submit", async () => {
  decisions.splice(0, decisions.length, false);
  expect((await submit()).data).toMatchObject({ status: "in_progress" });
  expect(remote).toHaveBeenCalledTimes(1);
});
