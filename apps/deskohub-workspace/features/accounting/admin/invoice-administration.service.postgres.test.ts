import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  type DotyposCustomer,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposService,
  FindCustomerResult,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationInvoiceCreateInput,
  type AdministrationInvoiceCreateInputType,
  administrationInputParseOptions,
} from "@deskohub/workspace-admin-api";
import { Cause, Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceLocks } from "@/db/workspace-locks";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { makeTestManualInvoiceDocument } from "@/features/accounting/invoice.test-utils";
import { invoiceIdSchema } from "@/features/accounting/manual-invoice";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { waitForAdvisoryLockWaiter } from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type Invoice,
  InvoiceRepository,
  type ManualInvoiceIssuance,
} from "../backend/invoice.repository";
import { makeInvoiceCancellationTestKit } from "../backend/invoice-cancellation.test-utils";
import {
  type InvoiceDeliverySummary,
  InvoiceEmailDeliveryRepository,
} from "../backend/invoice-email-delivery.repository";
import {
  type InvoiceEmailDeliveryResult,
  InvoiceEmailDeliveryService,
} from "../backend/invoice-email-delivery.service";
import { InvoiceAdministrationService } from "./invoice-administration.service";
import {
  liveInvoiceCancellationFakes,
  liveInvoiceStanding,
} from "./invoice-administration.service.test-utils";
import { ManualInvoiceCreationRequests } from "./manual-invoice-creation-requests.service";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const input = Schema.decodeUnknownSync(
  AdministrationInvoiceCreateInput,
  administrationInputParseOptions
)({
  invoiceId: "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb23",
  customer: {
    kind: "new",
    details: {
      kind: "person",
      email: testEmailAddress("synthetic"),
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
  serviceDate: "2026-08-18",
  payment: { status: "due", date: "2026-09-01" },
  currency: "CZK",
  lines: [{ description: "Space rental", price: "1000" }],
});

const issuer = {
  source: "admin-ui",
  administrator: {
    accountId: customerAccountIdSchema.make(crypto.randomUUID()),
    email: testEmailAddress("invoice-administrator"),
  },
} as const;

const deliveredEverywhere: InvoiceDeliverySummary = {
  customer: "accepted",
  internal: "accepted",
  needsAttention: false,
};

const deliveryLedger = (
  summaryOf: (invoiceId: string) => InvoiceDeliverySummary = () =>
    deliveredEverywhere
) =>
  Layer.mock(InvoiceEmailDeliveryRepository, {
    status: (invoiceIds) =>
      Effect.succeed(
        new Map(invoiceIds.map((id) => [id, summaryOf(id)] as const))
      ),
  });

const dotyposCustomer = (
  id: string,
  fields: Partial<Omit<DotyposCustomer, "id" | "_cloudId">> = {}
): DotyposCustomer => ({
  id: DotyposCustomerIdSchema.make(id),
  _cloudId: DotyposCloudIdSchema.make("cloud-1"),
  points: null,
  flags: "0",
  display: true,
  deleted: false,
  ...fields,
});

test.skipIf(!testDatabase)(
  "enriches the admin invoice list using the recorded issuer's linked profile",
  async () => {
    const database = requireTestDatabase(testDatabase);
    const fixtures = workspaceFixtures(database.db);
    const profileId = syntheticDotyposCustomerId();
    const administrator = await Effect.runPromise(
      fixtures.account("invoice-list-issuer", { linkedCustomer: profileId })
    );
    const kit = makeInvoiceCancellationTestKit(database);
    const invoice = await kit.issueManualInvoice({
      source: "admin-ui",
      administrator,
    });
    const profile: DotyposCustomer = {
      firstName: " Ada ",
      lastName: " Novak ",
      companyName: "Synthetic Issuer Company",
    };
    const getCustomersByIds = mock((ids: readonly DotyposCustomerId[]) =>
      Effect.succeed(
        new Map(ids.includes(profileId) ? [[profileId, profile]] : [])
      )
    );
    const repository = Layer.effect(
      InvoiceRepository,
      Effect.map(InvoiceRepository, (stored) => ({
        ...stored,
        listWithUnreadable: () =>
          Effect.succeed({ readable: [invoice], unreadable: [] }),
      }))
    ).pipe(Layer.provide(kit.layer()));
    const layer = InvoiceAdministrationService.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          database.layer,
          repository,
          Layer.mock(DotyposService, { getCustomersByIds }),
          deliveryLedger(),
          liveInvoiceCancellationFakes,
          Layer.mock(InvoiceEmailDeliveryService, {}),
          Layer.mock(ManualInvoiceCreationRequests, {})
        )
      )
    );
    const list = Effect.flatMap(InvoiceAdministrationService, (service) =>
      service.listWithUnreadable()
    ).pipe(Effect.provide(layer));

    expect((await Effect.runPromise(list)).items).toMatchObject([
      {
        actor: administrator.email,
        actorName: "Ada Novak",
        source: "admin-ui",
      },
    ]);
    expect(getCustomersByIds).toHaveBeenCalledWith(
      [profileId],
      expect.anything()
    );

    await Effect.runPromise(fixtures.deleteAccounts([administrator]));
    expect((await Effect.runPromise(list)).items).toMatchObject([
      { actor: administrator.email, actorName: null, source: "admin-ui" },
    ]);
    expect(getCustomersByIds).toHaveBeenCalledTimes(1);
  }
);

describe.skipIf(!testDatabase)(
  "InvoiceAdministrationService creation locks on disposable Postgres",
  () => {
    test("serializes a stale identical claim before creating a Dotypos customer", async () => {
      const document = makeTestManualInvoiceDocument("cs-CZ", "1000");
      let completed = false;
      let stored: ManualInvoiceIssuance["invoice"] | null = null;
      const createCustomer = mock(() =>
        Effect.sleep("10 millis").pipe(
          Effect.as(dotyposCustomer("dotypos-customer-manual"))
        )
      );
      const issueManual = mock(
        (
          invoiceInput: Parameters<
            InvoiceRepository["Service"]["issueManual"]
          >[0]
        ) =>
          Effect.sync(() => {
            const changed = stored === null;
            stored ??= {
              id: invoiceInput.invoiceId,
              workspaceReservationId: null,
              paymentAttemptId: null,
              dotyposCustomerId: invoiceInput.dotyposCustomerId,
              invoiceNumber: document.invoiceNumber,
              issuedAt: Temporal.Instant.from(document.issuedAt),
              document,
              ...liveInvoiceStanding,
            };
            return {
              invoice: stored,
              changed,
            } satisfies ManualInvoiceIssuance;
          })
      );
      const layer = InvoiceAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(DotyposService, {
              findCustomer: () =>
                Effect.succeed(FindCustomerResult.NotFound({ matches: [] })),
              createCustomer,
            }),
            Layer.mock(InvoiceRepository, {
              findById: () => Effect.succeed(stored),
              issueManual,
            }),
            deliveryLedger(),
            Layer.mock(InvoiceEmailDeliveryService, {
              deliverByInvoiceId: () =>
                Effect.succeed({
                  status: "delivered",
                  changed: true,
                } satisfies InvoiceEmailDeliveryResult),
            }),
            Layer.mock(ManualInvoiceCreationRequests, {
              claim: () =>
                Effect.succeed(
                  completed
                    ? ({ kind: "completed" } as const)
                    : ({ kind: "claimed" } as const)
                ),
              complete: () =>
                Effect.sync(() => {
                  completed = true;
                }),
            }),
            liveInvoiceCancellationFakes,
            requireTestDatabase(testDatabase).layer
          )
        )
      );

      const results = await Effect.gen(function* () {
        const service = yield* InvoiceAdministrationService;
        return yield* Effect.all(
          [create(service, input), create(service, input)],
          { concurrency: "unbounded" }
        );
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(results).toHaveLength(2);
      expect(createCustomer).toHaveBeenCalledTimes(1);
      expect(issueManual).toHaveBeenCalledTimes(2);
      expect(issueManual).toHaveBeenCalledWith(
        expect.objectContaining({
          provenance: {
            source: "admin-ui",
            actor: issuer.administrator.email,
          },
          issuedBy: issuer.administrator,
        })
      );
    });

    test("serializes new customer resolution by email across invoice ids", async () => {
      const document = makeTestManualInvoiceDocument("cs-CZ", "1000");
      const stored = new Map<string, Invoice>();
      let customer: DotyposCustomer | null = null;
      const createCustomer = mock(() =>
        Effect.sleep("10 millis").pipe(
          Effect.andThen(
            Effect.sync(() => {
              customer = dotyposCustomer("dotypos-customer-manual");
              return customer;
            })
          )
        )
      );
      const secondInput = Schema.decodeUnknownSync(
        AdministrationInvoiceCreateInput,
        administrationInputParseOptions
      )({
        ...input,
        invoiceId: "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb24",
        customer: {
          ...input.customer,
          details: {
            ...input.customer.details,
            email: ` ${input.customer.details.email} `,
          },
        },
      });
      const layer = InvoiceAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(DotyposService, {
              findCustomer: () =>
                Effect.succeed(
                  customer
                    ? FindCustomerResult.Matched({
                        customer,
                        matches: [customer],
                      })
                    : FindCustomerResult.NotFound({ matches: [] })
                ),
              createCustomer,
              updateCustomerDetails: () =>
                Effect.succeed(
                  customer ?? dotyposCustomer("dotypos-customer-manual")
                ),
            }),
            Layer.mock(InvoiceRepository, {
              findById: (invoiceId) =>
                Effect.succeed(stored.get(invoiceId) ?? null),
              issueManual: (invoiceInput) =>
                Effect.sync(() => {
                  const invoice = {
                    id: invoiceInput.invoiceId,
                    workspaceReservationId: null,
                    paymentAttemptId: null,
                    dotyposCustomerId: invoiceInput.dotyposCustomerId,
                    invoiceNumber: document.invoiceNumber,
                    issuedAt: Temporal.Instant.from(document.issuedAt),
                    document,
                    ...liveInvoiceStanding,
                  } satisfies Invoice;
                  stored.set(invoice.id, invoice);
                  return {
                    invoice: {
                      ...invoice,
                      workspaceReservationId: null,
                      paymentAttemptId: null,
                      document,
                    },
                    changed: true,
                  } satisfies ManualInvoiceIssuance;
                }),
            }),
            deliveryLedger(),
            Layer.mock(InvoiceEmailDeliveryService, {
              deliverByInvoiceId: () =>
                Effect.succeed({
                  status: "delivered",
                  changed: true,
                } satisfies InvoiceEmailDeliveryResult),
            }),
            Layer.mock(ManualInvoiceCreationRequests, {
              claim: () => Effect.succeed({ kind: "claimed" } as const),
              complete: () => Effect.void,
            }),
            liveInvoiceCancellationFakes,
            requireTestDatabase(testDatabase).layer
          )
        )
      );

      const results = await Effect.gen(function* () {
        const service = yield* InvoiceAdministrationService;
        return yield* Effect.all(
          [create(service, input), create(service, secondInput)],
          { concurrency: "unbounded" }
        );
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(results).toHaveLength(2);
      expect(createCustomer).toHaveBeenCalledTimes(1);
    });

    describe("creation claims", () => {
      const document = makeTestManualInvoiceDocument("cs-CZ", "1000");
      const storedInvoice = (
        dotyposCustomerId: string
      ): ManualInvoiceIssuance["invoice"] => ({
        id: invoiceIdSchema.make(input.invoiceId),
        workspaceReservationId: null,
        paymentAttemptId: null,
        dotyposCustomerId,
        invoiceNumber: document.invoiceNumber,
        issuedAt: Temporal.Instant.from(document.issuedAt),
        document,
        ...liveInvoiceStanding,
      });
      const existingCustomerInput = Schema.decodeUnknownSync(
        AdministrationInvoiceCreateInput,
        administrationInputParseOptions
      )({
        ...input,
        customer: {
          kind: "existing",
          customerId: "dotypos-customer-selected",
          details: input.customer.details,
        },
      });

      const claimLayer = (
        claim: "claimed" | "completed" | "in-progress" | "mismatch",
        stored: Invoice | null
      ) => {
        const calls = {
          findById: mock(() => Effect.succeed(stored)),
          issueManual: mock(
            (
              invoiceInput: Parameters<
                InvoiceRepository["Service"]["issueManual"]
              >[0]
            ) =>
              Effect.succeed({
                invoice: storedInvoice(invoiceInput.dotyposCustomerId),
                changed: stored === null,
              } satisfies ManualInvoiceIssuance)
          ),
          complete: mock(() => Effect.void),
          getCustomer: mock(() =>
            Effect.succeed(
              Option.some(dotyposCustomer("dotypos-customer-selected"))
            )
          ),
          updateCustomerDetails: mock(() =>
            Effect.succeed(dotyposCustomer("dotypos-customer-selected"))
          ),
          createCustomer: mock(() =>
            Effect.succeed(dotyposCustomer("dotypos-customer-created"))
          ),
        };
        const layer = InvoiceAdministrationService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(DotyposService, {
                findCustomer: () =>
                  Effect.succeed(FindCustomerResult.NotFound({ matches: [] })),
                getCustomer: calls.getCustomer,
                updateCustomerDetails: calls.updateCustomerDetails,
                createCustomer: calls.createCustomer,
              }),
              Layer.mock(InvoiceRepository, {
                findById: calls.findById,
                issueManual: calls.issueManual,
              }),
              deliveryLedger(),
              Layer.mock(InvoiceEmailDeliveryService, {
                deliverByInvoiceId: () =>
                  Effect.succeed({
                    status: "delivered",
                    changed: false,
                  } satisfies InvoiceEmailDeliveryResult),
              }),
              Layer.mock(ManualInvoiceCreationRequests, {
                claim: () => Effect.succeed({ kind: claim } as const),
                complete: calls.complete,
              }),
              liveInvoiceCancellationFakes,
              requireTestDatabase(testDatabase).layer
            )
          )
        );
        return { calls, layer };
      };

      const createWith = (
        layer: ReturnType<typeof claimLayer>["layer"],
        invoice: AdministrationInvoiceCreateInputType = input
      ) =>
        Effect.gen(function* () {
          const service = yield* InvoiceAdministrationService;
          return yield* create(service, invoice);
        }).pipe(Effect.provide(layer), Effect.flip, Effect.runPromise);

      test("refuses a reused invoice id before reading the invoice", async () => {
        const { calls, layer } = claimLayer("mismatch", null);

        const error = await createWith(layer);

        expect(error).toMatchObject({
          _tag: "InvoiceAdministrationCustomerError",
          reason: "invoice-id-reused",
        });
        expect(calls.findById).not.toHaveBeenCalled();
        expect(calls.issueManual).not.toHaveBeenCalled();
      });

      test("asks to retry while the same invoice is still being created", async () => {
        const { calls, layer } = claimLayer("in-progress", null);

        const error = await createWith(layer);

        expect(error).toMatchObject({
          _tag: "InvoiceAdministrationInProgressError",
          invoiceId: input.invoiceId,
        });
        expect(calls.findById).not.toHaveBeenCalled();
        expect(calls.issueManual).not.toHaveBeenCalled();
      });

      test("fails a completed request whose invoice is gone", async () => {
        const { calls, layer } = claimLayer("completed", null);

        const error = await createWith(layer);

        expect(error).toMatchObject({
          _tag: "ManualInvoiceCreationRequestError",
        });
        expect(calls.issueManual).not.toHaveBeenCalled();
        expect(calls.complete).not.toHaveBeenCalled();
      });

      test("reissues a completed request to the stored invoice's customer without resolving one", async () => {
        const { calls, layer } = claimLayer(
          "completed",
          storedInvoice("dotypos-customer-stored")
        );

        const result = await Effect.gen(function* () {
          const service = yield* InvoiceAdministrationService;
          return yield* create(service, input);
        }).pipe(Effect.provide(layer), Effect.runPromise);

        expect(result).toMatchObject({
          invoiceId: input.invoiceId,
          changed: false,
        });
        expect(calls.issueManual).toHaveBeenCalledWith(
          expect.objectContaining({
            dotyposCustomerId: "dotypos-customer-stored",
          })
        );
        expect(calls.createCustomer).not.toHaveBeenCalled();
        expect(calls.getCustomer).not.toHaveBeenCalled();
        expect(calls.complete).not.toHaveBeenCalled();
      });

      test("reissues a completed request to the customer it selects", async () => {
        const { calls, layer } = claimLayer(
          "completed",
          storedInvoice("dotypos-customer-stored")
        );

        await Effect.gen(function* () {
          const service = yield* InvoiceAdministrationService;
          return yield* create(service, existingCustomerInput);
        }).pipe(Effect.provide(layer), Effect.runPromise);

        expect(calls.issueManual).toHaveBeenCalledWith(
          expect.objectContaining({
            dotyposCustomerId: "dotypos-customer-selected",
          })
        );
        expect(calls.getCustomer).not.toHaveBeenCalled();
        expect(calls.updateCustomerDetails).not.toHaveBeenCalled();
      });

      test("issues a claimed request to its selected existing customer and completes the claim", async () => {
        const { calls, layer } = claimLayer("claimed", null);

        const result = await Effect.gen(function* () {
          const service = yield* InvoiceAdministrationService;
          return yield* create(service, existingCustomerInput);
        }).pipe(Effect.provide(layer), Effect.runPromise);

        expect(result).toMatchObject({ changed: true });
        expect(calls.getCustomer).toHaveBeenCalledTimes(1);
        expect(calls.updateCustomerDetails).toHaveBeenCalledTimes(1);
        expect(calls.updateCustomerDetails).toHaveBeenCalledWith(
          "dotypos-customer-selected",
          {
            firstName: "Synthetic",
            lastName: "Customer",
            email: testEmailAddress("synthetic"),
            phone: undefined,
            addressLine1: "Test street 1",
            addressLine2: "",
            city: "Prague",
            zip: "100 00",
            country: "CZ",
            companyName: "",
            companyId: "",
            vatId: "",
          }
        );
        expect(calls.createCustomer).not.toHaveBeenCalled();
        expect(calls.issueManual).toHaveBeenCalledWith(
          expect.objectContaining({
            dotyposCustomerId: "dotypos-customer-selected",
          })
        );
        expect(calls.complete).toHaveBeenCalledTimes(1);
      });

      test.each([
        {
          label: "the phone number its phone text holds",
          phone: " 777 000 000 ",
          written: "+420777000000",
        },
        {
          label: "no phone when its phone text holds no phone number",
          phone: "call reception",
          written: undefined,
        },
      ])(
        "updates a selected customer with $label",
        async ({ phone, written }) => {
          const { calls, layer } = claimLayer("claimed", null);
          const withPhone = Schema.decodeUnknownSync(
            AdministrationInvoiceCreateInput,
            administrationInputParseOptions
          )({
            ...existingCustomerInput,
            customer: {
              ...existingCustomerInput.customer,
              details: { ...input.customer.details, phone },
            },
          });

          await Effect.gen(function* () {
            const service = yield* InvoiceAdministrationService;
            return yield* create(service, withPhone);
          }).pipe(Effect.provide(layer), Effect.runPromise);

          expect(calls.updateCustomerDetails).toHaveBeenCalledWith(
            "dotypos-customer-selected",
            expect.objectContaining({ phone: written })
          );
        }
      );
    });

    describe("customer lifecycle", () => {
      const email = input.customer.details.email;
      const expired = "2020-01-01T00:00:00Z";
      const selectedInput = Schema.decodeUnknownSync(
        AdministrationInvoiceCreateInput
      )({
        ...input,
        customer: {
          kind: "existing",
          customerId: "dotypos-customer-selected",
          details: input.customer.details,
        },
      });
      const deletedCustomer = dotyposCustomer("dotypos-customer-deleted", {
        email,
        deleted: true,
      });
      const expiredCustomer = dotyposCustomer("dotypos-customer-expired", {
        email,
        expireDate: expired,
      });
      const activeCustomer = dotyposCustomer("dotypos-customer-active", {
        email,
      });

      const lifecycleLayer = (dotyposCustomers: {
        readonly selected?: Option.Option<DotyposCustomer>;
        readonly found?: FindCustomerResult;
      }) => {
        const document = makeTestManualInvoiceDocument("cs-CZ", "1000");
        const calls = {
          issueManual: mock(
            (
              invoiceInput: Parameters<
                InvoiceRepository["Service"]["issueManual"]
              >[0]
            ) =>
              Effect.succeed({
                invoice: {
                  id: invoiceInput.invoiceId,
                  workspaceReservationId: null,
                  paymentAttemptId: null,
                  dotyposCustomerId: invoiceInput.dotyposCustomerId,
                  invoiceNumber: document.invoiceNumber,
                  issuedAt: Temporal.Instant.from(document.issuedAt),
                  document,
                  ...liveInvoiceStanding,
                },
                changed: true,
              } satisfies ManualInvoiceIssuance)
          ),
          updateCustomerDetails: mock((customerId: string) =>
            Effect.succeed(dotyposCustomer(customerId))
          ),
          createCustomer: mock(() =>
            Effect.succeed(dotyposCustomer("dotypos-customer-created"))
          ),
        };
        const layer = InvoiceAdministrationService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(DotyposService, {
                getCustomer: () =>
                  Effect.succeed(dotyposCustomers.selected ?? Option.none()),
                findCustomer: () =>
                  Effect.succeed(
                    dotyposCustomers.found ??
                      FindCustomerResult.NotFound({ matches: [] })
                  ),
                updateCustomerDetails: calls.updateCustomerDetails,
                createCustomer: calls.createCustomer,
              }),
              Layer.mock(InvoiceRepository, {
                findById: () => Effect.succeed(null),
                issueManual: calls.issueManual,
              }),
              deliveryLedger(),
              Layer.mock(InvoiceEmailDeliveryService, {
                deliverByInvoiceId: () =>
                  Effect.succeed({
                    status: "delivered",
                    changed: true,
                  } satisfies InvoiceEmailDeliveryResult),
              }),
              Layer.mock(ManualInvoiceCreationRequests, {
                claim: () => Effect.succeed({ kind: "claimed" } as const),
                complete: () => Effect.void,
              }),
              liveInvoiceCancellationFakes,
              requireTestDatabase(testDatabase).layer
            )
          )
        );
        const createWith = (invoice: AdministrationInvoiceCreateInputType) =>
          Effect.gen(function* () {
            const service = yield* InvoiceAdministrationService;
            return yield* create(service, invoice);
          }).pipe(Effect.provide(layer), Effect.runPromiseExit);
        return { calls, createWith };
      };

      const expectRefusedAsDeleted = (
        exit: Awaited<
          ReturnType<ReturnType<typeof lifecycleLayer>["createWith"]>
        >,
        calls: ReturnType<typeof lifecycleLayer>["calls"]
      ) => {
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure")
          expect(Cause.squash(exit.cause)).toMatchObject({
            _tag: "InvoiceAdministrationCustomerError",
            reason: "customer-deleted",
          });
        expect(calls.updateCustomerDetails).not.toHaveBeenCalled();
        expect(calls.createCustomer).not.toHaveBeenCalled();
        expect(calls.issueManual).not.toHaveBeenCalled();
      };

      test.each([
        { lifecycle: "missing", selected: Option.none<never>() },
        { lifecycle: "deleted", selected: Option.some(deletedCustomer) },
        { lifecycle: "expired", selected: Option.some(expiredCustomer) },
      ])(
        "refuses a selected $lifecycle customer before updating its details",
        async ({ selected }) => {
          const { calls, createWith } = lifecycleLayer({ selected });

          expectRefusedAsDeleted(await createWith(selectedInput), calls);
        }
      );

      test("updates a selected customer whose expiry is still ahead", async () => {
        const { calls, createWith } = lifecycleLayer({
          selected: Option.some(
            dotyposCustomer("dotypos-customer-selected", {
              email,
              expireDate: "2999-01-01T00:00:00Z",
            })
          ),
        });

        expect((await createWith(selectedInput))._tag).toBe("Success");
        expect(calls.updateCustomerDetails).toHaveBeenCalledWith(
          "dotypos-customer-selected",
          expect.anything()
        );
      });

      test.each([
        {
          lifecycle: "deleted",
          found: FindCustomerResult.Deleted({ matches: [deletedCustomer] }),
        },
        {
          lifecycle: "expired",
          found: FindCustomerResult.Matched({
            customer: expiredCustomer,
            matches: [expiredCustomer],
          }),
        },
        {
          lifecycle: "deleted or expired",
          found: FindCustomerResult.Deleted({
            matches: [deletedCustomer, expiredCustomer],
          }),
        },
      ])(
        "refuses an email held only by a $lifecycle customer without creating one",
        async ({ found }) => {
          const { calls, createWith } = lifecycleLayer({ found });

          expectRefusedAsDeleted(await createWith(input), calls);
        }
      );

      test("matches an email's active customer alone beside an expired one", async () => {
        const { calls, createWith } = lifecycleLayer({
          found: FindCustomerResult.Ambiguous({
            matches: [expiredCustomer, activeCustomer],
          }),
        });

        expect((await createWith(input))._tag).toBe("Success");
        expect(calls.updateCustomerDetails).toHaveBeenCalledTimes(1);
        expect(calls.updateCustomerDetails).toHaveBeenCalledWith(
          "dotypos-customer-active",
          expect.anything()
        );
        expect(calls.createCustomer).not.toHaveBeenCalled();
        expect(calls.issueManual).toHaveBeenCalledWith(
          expect.objectContaining({
            dotyposCustomerId: "dotypos-customer-active",
          })
        );
      });

      test("refuses an email two active customers share", async () => {
        const { calls, createWith } = lifecycleLayer({
          found: FindCustomerResult.Ambiguous({
            matches: [
              activeCustomer,
              dotyposCustomer("dotypos-customer-other", { email }),
            ],
          }),
        });

        const exit = await createWith(input);

        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure")
          expect(Cause.squash(exit.cause)).toMatchObject({
            reason: "customer-email-ambiguous",
          });
        expect(calls.updateCustomerDetails).not.toHaveBeenCalled();
        expect(calls.createCustomer).not.toHaveBeenCalled();
      });

      test("creates a customer for an email no customer holds", async () => {
        const { calls, createWith } = lifecycleLayer({});

        expect((await createWith(input))._tag).toBe("Success");
        expect(calls.createCustomer).toHaveBeenCalledTimes(1);
        expect(calls.issueManual).toHaveBeenCalledWith(
          expect.objectContaining({
            dotyposCustomerId: "dotypos-customer-created",
          })
        );
      });
    });

    test("the creation lock serializes creation per invoice ID", async () => {
      const invoiceId = invoiceIdSchema.make(crypto.randomUUID());
      const withCreationLock = <A, E, R>(
        id: string,
        effect: Effect.Effect<A, E, R>
      ) =>
        Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
          transaction(
            WorkspaceLocks.manualInvoiceCreation(id).pipe(
              Effect.andThen(effect)
            )
          )
        );
      const events: string[] = [];

      await Effect.runPromise(
        Effect.gen(function* () {
          const acquired = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            withCreationLock(
              invoiceId,
              Deferred.succeed(acquired, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.sync(() => events.push("holder")))
              )
            )
          );
          yield* Deferred.await(acquired);
          const contender = yield* Effect.forkChild(
            withCreationLock(
              invoiceId,
              Effect.sync(() => events.push("contender"))
            )
          );
          yield* Effect.promise(() =>
            waitForAdvisoryLockWaiter(requireTestDatabase(testDatabase).pool, [
              "manual-invoice-creation",
              invoiceId,
            ])
          );

          yield* withCreationLock(
            invoiceIdSchema.make(crypto.randomUUID()),
            Effect.sync(() => events.push("other invoice"))
          );
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          yield* Fiber.join(contender);
        }).pipe(Effect.provide(requireTestDatabase(testDatabase).layer))
      );

      expect(events).toEqual(["other invoice", "holder", "contender"]);
    });

    test("creation, new-customer and issue locks nest in rank order", async () => {
      const invoiceId = invoiceIdSchema.make(crypto.randomUUID());
      // Creation holds its lock while it resolves a new customer under the
      // new-customer lock and then issues under the issue lock; the ledger
      // dies under bun test if that nesting breaks rank order.
      const nested = Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
        transaction(
          WorkspaceLocks.manualInvoiceCreation(invoiceId).pipe(
            Effect.andThen(
              transaction(
                WorkspaceLocks.customerEmail(testEmailAddress("lock-order"))
              )
            ),
            Effect.andThen(
              transaction(WorkspaceLocks.manualInvoiceIssue(invoiceId))
            )
          )
        )
      );

      const exit = await Effect.runPromiseExit(
        nested.pipe(Effect.provide(requireTestDatabase(testDatabase).layer))
      );

      expect(exit._tag).toBe("Success");
    });
  }
);

const create = (
  service: InvoiceAdministrationService["Service"],
  invoice: AdministrationInvoiceCreateInputType
) => service.create(invoice, issuer);
