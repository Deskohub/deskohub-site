import { expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  discountCodeIdSchema,
  storedDiscountIdSchema,
} from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import {
  AdminDiscountsRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { inMemoryAdministrationActionLog } from "../../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../../account/auth/rpc-session";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { adminDiscountsRpcHandlersOver } from "./admin-discounts-rpc-handlers";
import {
  type AdminDiscount,
  DiscountAdminConflictError,
  DiscountAdministration,
} from "./discount-administration.service";
import { DiscountAdminNotFoundError } from "./discount-administration-errors";

const actionLog = inMemoryAdministrationActionLog();

const discountId = storedDiscountIdSchema.make(
  "00000000-0000-4000-8000-000000000004"
);
const codeId = discountCodeIdSchema.make("code-synthetic");
const customerId = DotyposCustomerIdSchema.make("customer-synthetic");

// Instants are built per test: modules here make no Temporal calls at load.
const makeDiscount = (): AdminDiscount => ({
  id: discountId,
  labels: { "en-US": "Synthetic sale", "cs-CZ": "Synteticka sleva" },
  adjustment: { kind: "percentage", basisPoints: 1500 },
  products: [{ kind: "entry-pack" }, { kind: "unlimited", tier: "open-space" }],
  codeCount: 0,
  createdAt: Temporal.Instant.from("2026-09-01T08:00:00Z"),
  updatedAt: Temporal.Instant.from("2026-09-02T08:00:00.5Z"),
});

const makeClient = () =>
  RpcTest.makeClient(AdminDiscountsRpcs, { flatten: true });

const run = (
  caller: "administrator" | "customer",
  administration: Partial<DiscountAdministration["Service"]>,
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>,
  log = capturedCloudLog()
) => {
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: customerAccountIdSchema.make("synthetic-actor"),
        email: testEmailAddress("discounts-rpc-actor"),
        emailVerified: true,
        name: "Synthetic administrator",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        deletionRequestedAt: null,
      },
    }),
  });
  const layer = Layer.mergeAll(
    adminDiscountsRpcHandlersOver(
      Layer.mock(DiscountAdministration)(administration)
    ),
    RequireAdministratorLive.pipe(
      Layer.provide(
        Layer.merge(
          Layer.mock(AccountRoleGrants)({
            has: () => Effect.succeed(caller === "administrator"),
          }),
          actionLog.layer
        )
      )
    ),
    CallerContextLive.pipe(
      Layer.provide(
        Layer.merge(
          session,
          Layer.mock(ReviewAccounts)({
            isReviewAccount: () => Effect.succeed(false),
          })
        )
      )
    ),
    layerCallerContextClient({
      correlationId: crypto.randomUUID(),
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
      cookie: "__Secure-better-auth.session_token=synthetic-session",
    })
  );
  return Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => Effect.result(call(client))),
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  );
};

test("sends a page's instants as ISO strings and keeps whole-kind pass targets", async () => {
  const discount = makeDiscount();
  const result = await run(
    "administrator",
    {
      loadCodesPage: () => Effect.succeed({ codes: [], discounts: [discount] }),
    },
    (client) => client("AdminDiscounts.codesPage", {})
  );
  expect(result).toEqual(
    Result.succeed({
      codes: [],
      discounts: [
        {
          ...discount,
          createdAt: "2026-09-01T08:00:00Z",
          updatedAt: "2026-09-02T08:00:00.5Z",
        },
      ],
    })
  );
});

test("answers a missing code as absent", async () => {
  const result = await run(
    "administrator",
    {
      loadCodeDetail: () =>
        Effect.fail(
          new DiscountAdminNotFoundError({
            resource: { kind: "discount code", id: codeId },
            message: "Discount code not found.",
          })
        ),
    },
    (client) => client("AdminDiscounts.getCode", { codeId })
  );
  expect(result).toEqual(Result.succeed({ kind: "absent" }));
});

test("reads failures as discounts being unavailable", async () => {
  const log = capturedCloudLog();
  const result = await run(
    "administrator",
    { loadDashboard: () => Effect.die(crash()) },
    (client) => client("AdminDiscounts.dashboard", {}),
    log
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminDiscountsUnavailable" },
  });
  expectFailureLogged(log.lines, {
    rpc: "AdminDiscounts.dashboard",
    answer: "AdminDiscountsUnavailable",
    causes: crashCauses,
  });
});

test("reads a failed mutation as discounts being unavailable", async () => {
  const log = capturedCloudLog();
  const result = await run(
    "administrator",
    { deleteDiscount: () => Effect.fail(databaseFailure()) },
    (client) =>
      client("AdminDiscounts.mutate", {
        mutation: { kind: "delete-discount", id: discountId },
      }),
    log
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminDiscountsUnavailable" },
  });
  expectFailureLogged(log.lines, {
    rpc: "AdminDiscounts.mutate",
    answer: "AdminDiscountsUnavailable",
    causes: databaseFailureCauses,
  });
});

test("applies a mutation that targets passes", async () => {
  const discount = makeDiscount();
  const result = await run(
    "administrator",
    { createDiscount: () => Effect.succeed(discountId) },
    (client) =>
      client("AdminDiscounts.mutate", {
        mutation: {
          kind: "create-discount",
          discount: {
            labels: discount.labels,
            adjustment: discount.adjustment,
            products: [{ kind: "entry-pack", tier: "open-space", size: 5 }],
          },
        },
      })
  );
  expect(result).toEqual(
    Result.succeed({
      result: {
        kind: "create-discount",
        createdDiscountId: discountId,
        createdCodeId: null,
        createdVoucherId: null,
      },
      invalidated: [],
    })
  );
});

test("answers a refused mutation with its stable code", async () => {
  const result = await run(
    "administrator",
    {
      deleteDiscount: () =>
        Effect.fail(
          new DiscountAdminConflictError({
            reason: "discount-referenced",
            message: "The discount is still referenced.",
          })
        ),
    },
    (client) =>
      client("AdminDiscounts.mutate", {
        mutation: { kind: "delete-discount", id: discountId },
      })
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "AdminDiscountMutationRefused",
      kind: "conflict",
      code: "discount-referenced",
    },
  });
});

test("answers an audience change for a missing customer as not found", async () => {
  const result = await run(
    "administrator",
    {
      addCodeCustomer: () =>
        Effect.fail(
          new DiscountAdminNotFoundError({
            resource: { kind: "Dotypos customer", id: customerId },
            message: "Dotypos customer not found.",
          })
        ),
    },
    (client) =>
      client("AdminDiscounts.mutate", {
        mutation: { kind: "add-code-customer", codeId, customerId },
      })
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "AdminDiscountMutationRefused",
      kind: "not-found",
      code: "dotypos-customer-not-found",
    },
  });
});

test("refuses a caller without an administrator grant", async () => {
  const result = await run(
    "customer",
    { loadDashboard: () => Effect.die(new Error("unreachable")) },
    (client) => client("AdminDiscounts.dashboard", {})
  );
  expect(Result.isFailure(result)).toBe(true);
});
