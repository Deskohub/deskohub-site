import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationActionRecord,
  AdministrationAssistantConnectionId,
  AdministrationAuthentication,
  type AdministrationChannel,
  CliMutationRejected,
  CliServiceUnavailable,
  CliSessionId,
  CurrentAdministrationCaller,
  WorkspaceAdminApi,
} from "@deskohub/workspace-admin-api";
import { PassChangeAdministration } from "@deskohub/workspace-backend/features/passes/admin/pass-change-administration.service";
import { PassWithdrawalAdministration } from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawal-administration.service";
import {
  nameChangedRecord,
  reportAnsweredFailure,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { NodeHttpServer } from "@effect/platform-node";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Exit, Layer, Option, type Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { type HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { StandaloneAccessCodeAdministration } from "@/features/access-codes";
import { InvoiceAdministrationService } from "@/features/accounting/admin/invoice-administration.service";
import { AdministrationService } from "@/features/administration/administration.service";
import { UnusedAdministrationCustomerDirectory } from "@/features/administration/customer-directory.test-utils";
import { ReservationAccessAdministration } from "@/features/administration/reservation-access-administration.service";
import { ReservationAdministrationService } from "@/features/administration/reservation-administration.service";
import {
  AdministratorRoster,
  LegacyAdministratorBackfill,
} from "@/features/administrators";
import { DiscountAdministration } from "@/features/discounts/admin/discount-administration.service";
import { DiscountMutationSettlement } from "@/features/discounts/admin/discount-operations.service";
import { CampaignOperations } from "@/features/email-campaigns/backend/campaign-operations.service";
import { ReservationProductDetailsBackfill } from "@/features/reservation/backend/reservation-product-details-backfill.service";
import { WithdrawalService } from "@/features/withdrawal/backend/withdrawal.service";
import { withdrawalIdSchema } from "@/features/withdrawal/withdrawal-identifiers";
import { withInstantSleeps } from "@/shared/testing/workspace-test-clock.test-utils";
import { CurrentAdministrationAction } from "./administration-action";
import {
  type AdministrationActionEnd,
  AdministrationActionLog,
} from "./administration-action-log.service";
import { AdministrationActionRecordLive } from "./administration-action-record.server";
import { AdministrationRequestLedger } from "./administration-request-ledger.service";
import {
  cliSessionAdministrator,
  GrantedAdministrator,
  UnusedCliSessionAuthentication,
} from "./cli-api.test-utils";
import { CliAuthentication } from "./cli-authentication.service";
import { CliAuthenticationAdmission } from "./cli-authentication-admission.service";
import { CliClientCompatibilityLive } from "./cli-client-version";
import { makeWorkspaceAdminApiLayer } from "./workspace-admin-api.server";

const sessionChannel: AdministrationChannel = {
  _tag: "CliSession",
  sessionId: CliSessionId.make("01980000-0000-7000-8000-0000000000d1"),
};
const assistantChannel: AdministrationChannel = {
  _tag: "AssistantConnection",
  connectionId: AdministrationAssistantConnectionId.make(
    "01980000-0000-7000-8000-0000000000d2"
  ),
  oauthClientId: "https://assistant.example/client.json",
};
const sessionPath = `/sessions/${sessionChannel.sessionId}`;

type ActionLogEvent =
  | {
      readonly event: "start";
      readonly operation: string;
      readonly changedRecordId: string | null;
      readonly channel: AdministrationChannel;
    }
  | { readonly event: "operation" }
  | {
      readonly event: "finish";
      readonly end: AdministrationActionEnd;
      readonly namedRecordId?: string;
    };

const makeActionLog = (
  options: {
    readonly startFails?: boolean;
    readonly finishDies?: boolean;
    readonly finishHangs?: boolean;
  } = {}
) => {
  const events: ActionLogEvent[] = [];
  const layer = Layer.succeed(AdministrationActionLog, {
    start: ({ operation, changedRecordId, caller }) =>
      options.startFails
        ? Effect.fail(
            new EffectDrizzleQueryError({
              query: "insert into administration actions",
              params: [],
              cause: new Error("write unavailable"),
            })
          )
        : Effect.sync(() => {
            events.push({
              event: "start",
              operation,
              changedRecordId,
              channel: caller.channel,
            });
            return "01980000-0000-7000-8000-0000000000e1";
          }),
    finish: (_id, end, namedRecordId) => {
      if (options.finishDies) {
        return Effect.die(new Error("The action log is unreachable."));
      }
      if (options.finishHangs) {
        return Effect.never;
      }
      return Effect.sync(() => {
        events.push({
          event: "finish",
          end,
          ...(namedRecordId !== undefined && { namedRecordId }),
        });
      });
    },
  });
  return { events, layer };
};

const callerAuthentication = (channel: AdministrationChannel) =>
  Layer.succeed(AdministrationAuthentication, {
    bearer: (httpEffect) =>
      Effect.provideService(httpEffect, CurrentAdministrationCaller, {
        actor: cliSessionAdministrator,
        channel,
      }),
  });

const serve = ({
  channel = sessionChannel,
  actionLog,
  authentication = {},
  idempotency = {},
  invoices = {},
  standalone = {},
  backfill = {},
  withdrawals = {},
}: {
  readonly channel?: AdministrationChannel;
  readonly actionLog: Layer.Layer<AdministrationActionLog>;
  readonly authentication?: Partial<CliAuthentication["Service"]>;
  readonly idempotency?: Partial<AdministrationRequestLedger["Service"]>;
  readonly invoices?: Partial<InvoiceAdministrationService["Service"]>;
  readonly standalone?: Partial<StandaloneAccessCodeAdministration["Service"]>;
  readonly backfill?: Partial<ReservationProductDetailsBackfill["Service"]>;
  readonly withdrawals?: Partial<WithdrawalService["Service"]>;
}) =>
  HttpRouter.toWebHandler(
    makeWorkspaceAdminApiLayer({
      authentication: callerAuthentication(channel),
      sessionAuthentication: UnusedCliSessionAuthentication,
      clientCompatibility: CliClientCompatibilityLive,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          actionLog,
          Layer.mock(CliAuthentication, authentication),
          Layer.mock(AdministrationRequestLedger, idempotency),
          Layer.mock(InvoiceAdministrationService, invoices),
          Layer.mock(StandaloneAccessCodeAdministration, standalone),
          Layer.mock(CliAuthenticationAdmission, {}),
          DiscountMutationSettlement.Live,
          Layer.mock(AdministrationService, {}),
          Layer.mock(ReservationAdministrationService, {}),
          Layer.mock(ReservationProductDetailsBackfill, backfill),
          Layer.mock(AdministratorRoster, {}),
          Layer.mock(LegacyAdministratorBackfill, {}),
          Layer.mock(ReservationAccessAdministration, {}),
          Layer.mock(DiscountAdministration, {}),
          GrantedAdministrator,
          UnusedAdministrationCustomerDirectory,
          Layer.mock(WithdrawalService, withdrawals),
          Layer.mock(PassWithdrawalAdministration, {}),
          Layer.mock(PassChangeAdministration, {}),
          Layer.mock(CampaignOperations, {}),
          NodeHttpServer.layerHttpServices
        )
      )
    ),
    { disableLogger: true }
  ).handler;

const call = (
  handler: (request: Request) => Promise<Response>,
  init: RequestInit & { readonly path: string }
) =>
  handler(
    new Request(`https://workspace.deskohub.test/api/v1/cli${init.path}`, {
      ...init,
      headers: {
        authorization: "Bearer synthetic",
        "content-type": "application/json",
      },
    })
  );

/** A service's answer that it renamed the session, as the live one gives it. */
const renamed = Effect.as(reportVerdict("changed"), true);

const renameSession = {
  path: sessionPath,
  method: "PATCH",
  body: JSON.stringify({ clientName: "Renamed" }),
};

describe("administration action record", () => {
  test.each([
    ["settled", { outcome: "succeeded" }],
    ["already_settled", { outcome: "replayed" }],
    ["in_progress", { outcome: "pending" }],
    ["failed", { outcome: "pending" }],
  ] as const)(
    "records a withdrawal retry that answers %s and returns the current settlement over HTTP",
    async (outcome, end) => {
      const { events, layer } = makeActionLog();
      const reservationId = "reservation-withdrawal-retry";
      const at = Temporal.Instant.from("2026-11-18T12:01:00Z");
      const retryAt = at.add({ hours: 1 });
      const noRetry = { attempts: 0, failureCode: null, retryAt: null };
      const payment = { value: 120_000, exponent: 2, currency: "CZK" };
      const handler = serve({
        actionLog: layer,
        withdrawals: {
          settleNow: (contract) =>
            Effect.sync(() => {
              expect(contract).toEqual({
                kind: "reservation",
                id: reservationId,
              });
              events.push({ event: "operation" });
              return Option.some({
                outcome,
                withdrawal: {
                  id: withdrawalIdSchema.make("withdrawal-api"),
                  contract,
                  accountId: cliSessionAdministrator.accountId,
                  locale: "en-US",
                  contractLabel: "Synthetic reservation",
                  submittedAt: at,
                  periodEndsAt: at.add({ hours: 14 * 24 }),
                  paidAmount: payment,
                  refundAmount: payment,
                  refundBasis: { kind: "full" },
                  receiptSentAt: at,
                  operatorNotifiedAt: at,
                  contractCancelledAt: null,
                  settledAt: null,
                  settlementClaimedAt: null,
                  stepRetries: {
                    receipt: noRetry,
                    operator_notice: noRetry,
                    contract_cancellation: {
                      attempts: 2,
                      failureCode: "reservation_dotypos_unavailable",
                      retryAt,
                    },
                  },
                },
              });
            }),
        },
      });

      const response = await call(handler, {
        path: `/reservations/${reservationId}/withdrawal/retry`,
        method: "POST",
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        outcome,
        withdrawal: {
          refundAmount: payment,
          settlement: "needs_attention",
          steps: [
            { step: "receipt", status: "done" },
            { step: "operator_notice", status: "done" },
            {
              step: "contract_cancellation",
              status: "failed",
              attempts: 2,
              failureCode: "reservation_dotypos_unavailable",
              retryAt: retryAt.toString(),
            },
          ],
        },
      });
      expect(events).toEqual([
        {
          event: "start",
          operation: "administration.retryReservationWithdrawal",
          changedRecordId: reservationId,
          channel: sessionChannel,
        },
        { event: "operation" },
        { event: "finish", end },
      ]);
    }
  );

  test("records a state-changing operation's caller before it runs and its outcome after", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({
      actionLog: layer,
      authentication: {
        renameSession: () =>
          Effect.andThen(
            Effect.sync(() => events.push({ event: "operation" })),
            renamed
          ),
      },
    });

    const response = await call(handler, renameSession);

    expect(response.status).toBe(200);
    expect(events).toEqual([
      {
        event: "start",
        operation: "administration.renameSession",
        changedRecordId: sessionChannel.sessionId,
        channel: sessionChannel,
      },
      { event: "operation" },
      { event: "finish", end: { outcome: "succeeded" } },
    ]);
  });

  test("leaves reads unrecorded", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({
      actionLog: layer,
      authentication: { listSessions: () => Effect.succeed([]) },
    });

    const response = await call(handler, { path: "/sessions" });

    expect(response.status).toBe(200);
    expect(events).toEqual([]);
  });

  describe("for an operation whose preview is its dry run", () => {
    const serveBackfill = () => {
      const { events, layer } = makeActionLog();
      const handler = serve({
        actionLog: layer,
        backfill: {
          runBatch: () =>
            Effect.sync(() => {
              events.push({ event: "operation" });
              return {
                updated: 1,
                alreadyComplete: 0,
                unresolved: [],
                nextCursor: null,
              };
            }).pipe(Effect.tap(() => reportVerdict("changed"))),
        },
      });
      const runBatch = (payload: Schema.Json) =>
        call(handler, {
          path: "/reservations/product-details-backfill",
          method: "POST",
          body: JSON.stringify(payload),
        });
      return { events, runBatch };
    };
    const startOf = {
      event: "start",
      operation: "administration.backfillReservationProductDetails",
      changedRecordId: null,
      channel: sessionChannel,
    } as const;

    test("leaves a dry run unrecorded, as it changes nothing", async () => {
      const { events, runBatch } = serveBackfill();

      const response = await runBatch({ dryRun: true, after: null });

      expect(response.status).toBe(200);
      expect(events).toEqual([{ event: "operation" }]);
    });

    test("records the run that writes", async () => {
      const { events, runBatch } = serveBackfill();

      const response = await runBatch({ dryRun: false, after: null });

      expect(response.status).toBe(200);
      expect(events).toEqual([
        startOf,
        { event: "operation" },
        { event: "finish", end: { outcome: "succeeded" } },
      ]);
    });

    test("records a request whose payload doesn't decode, whatever its dryRun", async () => {
      const { events, runBatch } = serveBackfill();

      const response = await runBatch({
        dryRun: true,
        after: null,
        limit: 10,
      });

      expect(response.status).toBe(400);
      expect(events[0]).toEqual(startOf);
      expect(events).not.toContainEqual({ event: "operation" });
    });
  });

  test("records a dryRun key an operation without a dry run doesn't declare", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({ actionLog: layer });

    await call(handler, {
      ...renameSession,
      body: JSON.stringify({ clientName: "Renamed", dryRun: true }),
    });

    expect(events[0]).toEqual({
      event: "start",
      operation: "administration.renameSession",
      changedRecordId: sessionChannel.sessionId,
      channel: sessionChannel,
    });
  });

  test("records a declared failure by its tag", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({
      actionLog: layer,
      authentication: { renameSession: () => Effect.succeed(false) },
    });

    const response = await call(handler, renameSession);

    expect(response.status).toBe(404);
    expect(events.at(-1)).toEqual({
      event: "finish",
      end: { outcome: "failed", failure: "CliResourceNotFound" },
    });
  });

  test("records a request that replayed a stored result as replayed", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({
      actionLog: layer,
      authentication: {
        renameSession: () =>
          Effect.serviceOption(CurrentAdministrationAction).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("No action is being recorded."),
                onSome: (action) => action.markReplayed,
              })
            ),
            Effect.as(true)
          ),
      },
    });

    const response = await call(handler, renameSession);

    expect(response.status).toBe(200);
    expect(events.at(-1)).toEqual({
      event: "finish",
      end: { outcome: "replayed" },
    });
  });

  test("records the record the operation named and a failure it answered", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({
      actionLog: layer,
      authentication: {
        renameSession: () =>
          nameChangedRecord("named-record").pipe(
            Effect.andThen(reportAnsweredFailure("SyntheticRefusal")),
            Effect.as(true)
          ),
      },
    });

    await call(handler, renameSession);

    expect(events.at(-1)).toEqual({
      event: "finish",
      end: { outcome: "failed", failure: "SyntheticRefusal" },
      namedRecordId: "named-record",
    });
  });

  test("records a change the server still makes as pending when its request fails", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({
      actionLog: layer,
      authentication: {
        renameSession: () =>
          Effect.andThen(
            reportVerdict("pending"),
            Effect.fail(new CliServiceUnavailable({ message: "Synthetic." }))
          ),
      },
    });

    const response = await call(handler, renameSession);

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(events.at(-1)).toEqual({
      event: "finish",
      end: { outcome: "pending" },
    });
  });

  test("leaves a change that reports no verdict without an end", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({
      actionLog: layer,
      authentication: { renameSession: () => Effect.succeed(true) },
    });

    const response = await call(handler, renameSession);

    expect(response.status).toBe(200);
    expect(events.map(({ event }) => event)).toEqual(["start"]);
  });

  test("records a defect", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({
      actionLog: layer,
      authentication: {
        renameSession: () => Effect.die(new Error("Synthetic defect")),
      },
    });

    const response = await call(handler, renameSession);

    expect(response.status).toBe(500);
    expect(events.at(-1)).toEqual({
      event: "finish",
      end: { outcome: "defect" },
    });
  });

  test("records the variant of a generic mutation", async () => {
    const { events, layer } = makeActionLog();
    const handler = serve({
      actionLog: layer,
      idempotency: {
        applyOnceWithEffects: () =>
          Effect.fail(
            new CliMutationRejected({ message: "This mutation was rejected." })
          ),
      },
    });
    const body = {
      requestId: "01980000-0000-7000-8000-0000000000b1",
      mutation: {
        kind: "delete-code",
        id: "01980000-0000-7000-8000-0000000000c1",
      },
    };

    const response = await call(handler, {
      path: "/discounts/mutations",
      method: "POST",
      body: JSON.stringify(body),
    });
    const undecodable = await call(handler, {
      path: "/discounts/mutations",
      method: "POST",
      body: JSON.stringify({ ...body, mutation: { kind: "unknown" } }),
    });

    expect(response.status).toBe(409);
    expect(undecodable.status).toBeGreaterThanOrEqual(400);
    expect(
      events.flatMap((event) =>
        event.event === "start"
          ? [[event.operation, event.changedRecordId]]
          : []
      )
    ).toEqual([
      ["administration.mutateDiscounts.delete-code", body.mutation.id],
      ["administration.mutateDiscounts", null],
    ]);
    expect(events[1]).toEqual({
      event: "finish",
      end: { outcome: "failed", failure: "CliMutationRejected" },
    });
  });

  test("refuses to run an operation it can't record", async () => {
    const { layer } = makeActionLog({ startFails: true });
    let renamed = false;
    const handler = serve({
      actionLog: layer,
      authentication: {
        renameSession: () =>
          Effect.sync(() => {
            renamed = true;
            return true;
          }),
      },
    });

    const response = await call(handler, renameSession);

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      _tag: "CliServiceUnavailable",
    });
    expect(renamed).toBe(false);
  });

  test("keeps the operation's response when its outcome can't be recorded", async () => {
    const { layer } = makeActionLog({ finishDies: true });
    const handler = serve({
      actionLog: layer,
      authentication: { renameSession: () => renamed },
    });

    const response = await call(handler, renameSession);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ changed: true });
  });

  test("records an assistant's channel and issues its records under the assistant source", async () => {
    const { events, layer } = makeActionLog();
    const issuers: unknown[] = [];
    const accessCodeSources: unknown[] = [];
    const handler = serve({
      channel: assistantChannel,
      actionLog: layer,
      idempotency: {
        applyOnceWithEffects: ({ apply }) => apply,
      },
      invoices: {
        create: (_input, issuer) =>
          Effect.sync(() => issuers.push(issuer)).pipe(
            Effect.andThen(Effect.die("Issuing is out of scope."))
          ),
      },
      standalone: {
        create: (input) =>
          Effect.sync(() => accessCodeSources.push(input.source)).pipe(
            Effect.andThen(Effect.die("Creating is out of scope."))
          ),
      },
    });

    await call(handler, {
      path: "/invoices",
      method: "POST",
      body: JSON.stringify({
        invoiceId: "01980000-0000-7000-8000-000000000009",
        customer: {
          kind: "new",
          details: {
            kind: "person",
            email: testEmailAddress("assistant-invoice"),
            firstName: "Synthetic",
            lastName: "Customer",
            address: {
              line1: "Test street 1",
              city: "Prague",
              postalCode: "100 00",
              country: "CZ",
            },
          },
        },
        locale: "cs-CZ",
        serviceDate: "2026-08-10",
        payment: { status: "due", date: "2026-08-24" },
        currency: "CZK",
        lines: [{ description: "Space rental", price: "1000" }],
      }),
    });
    await call(handler, {
      path: "/access-codes",
      method: "POST",
      body: JSON.stringify({
        attemptId: "01980000-0000-7000-8000-000000000042",
        input: {
          name: "Booth A",
          startsAt: "2026-09-10T10:00",
          endsAt: "2026-09-10T12:00",
        },
      }),
    });

    expect(issuers).toEqual([
      { source: "assistant", administrator: cliSessionAdministrator },
    ]);
    expect(accessCodeSources).toEqual(["assistant"]);
    expect(
      events.flatMap((event) => (event.event === "start" ? [event] : []))
    ).toEqual([
      {
        event: "start",
        operation: "administration.createInvoice",
        changedRecordId: "01980000-0000-7000-8000-000000000009",
        channel: assistantChannel,
      },
      {
        event: "start",
        operation: "administration.createStandaloneAccessCode",
        changedRecordId: "01980000-0000-7000-8000-000000000042",
        channel: assistantChannel,
      },
    ]);
  });

  describe("around the operation itself", () => {
    const administration = WorkspaceAdminApi.groups.administration;
    const endpoint: HttpApiEndpoint.Top =
      administration.endpoints.renameSession;
    const renameSessionEndpoint = {
      group: HttpApiGroup.make(administration.identifier)
        .add(endpoint)
        .annotateMerge(administration.annotations),
      endpoint,
    };
    const runRecorded = (
      actionLog: Layer.Layer<AdministrationActionLog>,
      operation: Effect.Effect<HttpServerResponse.HttpServerResponse>
    ) =>
      AdministrationActionRecord.pipe(
        Effect.flatMap((record) => record(operation, renameSessionEndpoint)),
        Effect.provideService(CurrentAdministrationCaller, {
          actor: cliSessionAdministrator,
          channel: sessionChannel,
        }),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("https://workspace.deskohub.test/", { method: "PATCH" })
          )
        ),
        Effect.provide(
          AdministrationActionRecordLive.pipe(Layer.provide(actionLog))
        ),
        Effect.exit
      );

    test("records an interrupted operation", async () => {
      const { events, layer } = makeActionLog();

      const exit = await Effect.runPromise(
        runRecorded(layer, Effect.interrupt)
      );

      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(events.at(-1)).toEqual({
        event: "finish",
        end: { outcome: "interrupted" },
      });
    });

    test("returns the response when recording the outcome stalls", async () => {
      const { layer } = makeActionLog({ finishHangs: true });

      const exit = await Effect.runPromise(
        withInstantSleeps(
          runRecorded(
            layer,
            Effect.as(reportVerdict("changed"), HttpServerResponse.empty())
          )
        )
      );

      expect(Exit.isSuccess(exit)).toBe(true);
    });
  });
});
