import { expect } from "bun:test";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  dhwVersionHeader,
  digestCliAuthenticationSecret,
  makeCliAuthenticationSecret,
} from "@deskohub/workspace-admin-api";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { NodeCrypto } from "@effect/platform-node";
import { Effect, Redacted } from "effect";
import {
  cliSessions,
  contractWithdrawals,
  passPurchases,
  workspaceReservations,
} from "@/db/schema";
import {
  quoteContractWithdrawal,
  withdrawFromContract,
} from "@/features/account/withdrawal-actions";
import { formatMoney, type Money } from "@/shared/money/money";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import type { WorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  checkInstalledStatusPage,
  runCheckoutAction,
} from "./preview-checkout-page.test-utils";
import type { appAccount } from "./preview-frontend-application.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";

type Website = ReturnType<PreviewRoutes["web"]>;
type App = ReturnType<typeof appAccount>;
type Contract =
  | { kind: "reservation"; orderId: WorkspaceReservationId }
  | { kind: "unlimited-pass" | "entry-pack"; orderId: OrderId };

const cliVersion = "1.0.0";
const operatorSession = Effect.fnUntraced(function* (
  database: WorkspacePostgresSuiteDatabase,
  isAdmin: boolean
) {
  const { db } = database;
  const actor = yield* workspaceFixtures(db).account(crypto.randomUUID(), {
    roles: isAdmin ? ["administrator"] : [],
  });
  const credential = yield* makeCliAuthenticationSecret();
  yield* db.insert(cliSessions).values({
    approvedByAccountId: actor.accountId,
    approvedByAccountEmail: actor.email,
    tokenHash: yield* digestCliAuthenticationSecret(credential),
    clientName: "Synthetic operator",
    cliVersion,
    buildTarget: "development",
  });
  return Redacted.make(credential);
}, Effect.provide(NodeCrypto.layer));

interface Administration {
  readonly routes: PreviewRoutes;
  readonly origin: string;
  readonly siblingDatabase: WorkspacePostgresSuiteDatabase;
}
const retryUnlimited = Effect.fnUntraced(function* (
  { routes, origin, siblingDatabase }: Administration,
  database: WorkspacePostgresSuiteDatabase,
  orderId: OrderId,
  refundAmount: Money
) {
  const { db } = database;
  const admin = yield* operatorSession(database, true);
  const withoutGrant = yield* operatorSession(database, false);
  const sibling = yield* operatorSession(siblingDatabase, true);
  const call = (
    session: Redacted.Redacted<string> | undefined,
    operation: "list" | "retry"
  ) =>
    Effect.promise(async () => {
      const path =
        operation === "list"
          ? "held-withdrawals"
          : `${orderId}/withdrawal/retry`;
      const headers = new Headers({
        [dhwVersionHeader]: cliVersion,
        accept: "application/json",
      });
      if (session)
        headers.set("authorization", `Bearer ${Redacted.value(session)}`);
      const res = await routes.cli(
        new Request(new URL(`/api/v1/cli/passes/${path}`, origin), {
          method: operation === "list" ? "GET" : "POST",
          headers,
        })
      );
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      return res;
    });
  const held = yield* call(admin, "list");
  expect(held.status).toBe(200);
  const prior = yield* Effect.promise(() => held.json());
  // A newly requested withdrawal is still inside the retry window.
  expect(prior).toEqual({ total: 0, withdrawals: [] });
  for (const session of [undefined, sibling, withoutGrant]) {
    const refused = yield* call(session, "retry");
    expect(refused.status).toBe(401);
  }
  expect(
    yield* db
      .select({
        code: contractWithdrawals.cancellationFailureCode,
        failures: contractWithdrawals.cancellationAttempts,
        cancelled: contractWithdrawals.contractCancelledAt,
        settled: contractWithdrawals.settledAt,
      })
      .from(contractWithdrawals)
  ).toEqual([
    {
      code: "unlimited_pass_release_pending",
      failures: 1,
      cancelled: null,
      settled: null,
    },
  ]);
  const dates = () =>
    db
      .select({
        pass: workspaceReservations.passId,
        state: workspaceReservations.reservationState,
      })
      .from(workspaceReservations);
  const heldDates = yield* dates();
  expect(heldDates.length).toBeGreaterThan(0);
  for (const day of heldDates)
    expect(day).toEqual({ pass: orderId, state: "confirmed" });
  const done = yield* call(admin, "retry");
  expect(done.status).toBe(200);
  expect(yield* Effect.promise(() => done.json())).toMatchObject({
    outcome: "settled",
    withdrawal: {
      passId: orderId,
      product: "unlimited",
      settlement: "settled",
      refundAmount,
    },
  });
  const freed = yield* dates();
  expect(freed).toHaveLength(heldDates.length);
  for (const day of freed)
    expect(day).toEqual({ pass: orderId, state: "cancelled" });
  expect(
    yield* siblingDatabase.db
      .select({ id: contractWithdrawals.id })
      .from(contractWithdrawals)
  ).toEqual([]);
});

// The site may already advertise the feature when the API does not.
export const checkWithheldWithdrawal = Effect.fnUntraced(function* (
  web: Website,
  locale: SupportedLocale,
  contract: Exclude<Contract, { kind: "reservation" }>,
  database: WorkspacePostgresSuiteDatabase
) {
  yield* checkInstalledStatusPage(web, locale, contract.orderId, "pass-closed");
  const offer = yield* runCheckoutAction(web, locale, () =>
    quoteContractWithdrawal({ contract })
  );
  expect(offer.data).toBeUndefined();
  expect(offer.serverError).toBeDefined();
  const attempt = yield* runCheckoutAction(web, locale, () =>
    withdrawFromContract({ contract, refundTermsKey: "synthetic-terms" })
  );
  expect(attempt.data).toBeUndefined();
  expect(attempt.serverError).toBeDefined();
  expect(
    yield* database.db
      .select({ id: contractWithdrawals.id })
      .from(contractWithdrawals)
  ).toEqual([]);
});

export const checkInstalledWithdrawal = Effect.fnUntraced(function* ({
  locale,
  contract,
  accountId,
  web,
  bystander,
  paid,
  database,
  app,
  admin,
}: {
  locale: SupportedLocale;
  contract: Contract;
  accountId: CustomerAccountId;
  web: Website;
  bystander: Website;
  paid: Money;
  database: WorkspacePostgresSuiteDatabase;
  admin?: Administration;
  app?: {
    owner: App;
    bystander: App;
    sibling: App;
    platform: "native" | "pwa";
  };
}) {
  const { orderId } = contract;
  const { db } = database;
  yield* checkInstalledStatusPage(
    web,
    locale,
    orderId,
    contract.kind === "reservation" ? "reservation-offered" : "pass-offered"
  );
  const quote = (browser: Website) =>
    runCheckoutAction(browser, locale, () =>
      quoteContractWithdrawal({ contract })
    );
  const offer = yield* quote(web);
  if (offer.data?.status !== "available")
    throw new Error("Expected an offer for the buyer");
  const { refundTermsKey, refundAmount } = offer.data.quote;
  expect(refundAmount).toEqual(paid);
  const submit = (browser: Website) =>
    runCheckoutAction(browser, locale, () =>
      withdrawFromContract({ contract, refundTermsKey })
    );
  const foreign = yield* submit(bystander);
  expect(foreign.data?.status).toBe("refused");
  expect(
    yield* db.select({ id: contractWithdrawals.id }).from(contractWithdrawals)
  ).toEqual([]);
  if (app && contract.kind === "reservation") {
    const { platform, owner, sibling } = app;
    const id = contract.orderId;
    expect(
      yield* app.bystander
        .withdrawalQuote(id, locale, platform)
        .pipe(Effect.flip)
    ).toMatchObject({ _tag: "CustomerReservationNotFound" });
    expect(
      yield* sibling
        .withdraw(id, locale, platform, refundTermsKey)
        .pipe(Effect.flip)
    ).toMatchObject({ _tag: "CustomerSessionRequired" });
    expect(yield* owner.withdrawalQuote(id, locale, platform)).toMatchObject({
      refundAmount,
      refundTermsKey,
    });
    const receipt = yield* owner.withdraw(id, locale, platform, refundTermsKey);
    expect(receipt.refundAmount).toEqual(refundAmount);
    expect(yield* owner.withdraw(id, locale, platform, refundTermsKey)).toEqual(
      receipt
    );
  } else {
    const first = yield* submit(web);
    expect(first.data).toMatchObject({
      status: "withdrawn",
      receipt: { refundAmount },
    });
    expect((yield* submit(web)).data).toEqual(first.data);
  }
  expect((yield* quote(web)).data).toEqual({
    status: "refused",
    reason: "already_withdrawn",
  });
  if (contract.kind === "unlimited-pass") {
    if (!admin) throw new Error("Missing administration client");
    yield* retryUnlimited(admin, database, contract.orderId, refundAmount);
  }
  const [receipt, ...others] = yield* db
    .select({
      accountId: contractWithdrawals.customerAccountId,
      contract: contractWithdrawals.contractId,
      kind: contractWithdrawals.contractKind,
      amount: contractWithdrawals.refundAmountValue,
      receiptSentAt: contractWithdrawals.receiptSentAt,
      operatorNotifiedAt: contractWithdrawals.operatorNotifiedAt,
      cancelledAt: contractWithdrawals.contractCancelledAt,
      settledAt: contractWithdrawals.settledAt,
    })
    .from(contractWithdrawals);
  expect(others).toEqual([]);
  expect(receipt).toMatchObject({
    accountId,
    contract: orderId,
    kind: contract.kind,
    amount: refundAmount.value,
    receiptSentAt: expect.anything(),
    operatorNotifiedAt: expect.anything(),
    cancelledAt: expect.anything(),
    settledAt: expect.anything(),
  });
  if (contract.kind === "reservation") {
    expect(
      yield* db
        .select({
          id: workspaceReservations.id,
          cancelled: workspaceReservations.reservationCancelledAt,
        })
        .from(workspaceReservations)
    ).toEqual([{ id: contract.orderId, cancelled: expect.anything() }]);
  } else {
    expect(
      yield* db
        .select({ id: passPurchases.id, status: passPurchases.status })
        .from(passPurchases)
    ).toEqual([{ id: contract.orderId, status: "withdrawn" }]);
  }
  yield* checkInstalledStatusPage(
    web,
    locale,
    orderId,
    contract.kind === "reservation"
      ? "reservation-withdrawn"
      : "refund-pending",
    formatMoney(refundAmount, locale)
  );
});
