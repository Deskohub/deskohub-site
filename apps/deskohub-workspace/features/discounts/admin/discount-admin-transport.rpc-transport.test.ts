import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import {
  AdminDiscountMutationRefused,
  AdminDiscountsUnavailable,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import {
  discountCodeIdSchema,
  storedDiscountIdSchema,
} from "../persistence-contracts";

let transport: "local" | "rpc" = "rpc";
const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.sync(() => ({
    transport,
    preview: undefined,
  })),
}));

const discountId = storedDiscountIdSchema.make(
  "00000000-0000-4000-8000-000000000004"
);
const codeId = discountCodeIdSchema.make("code-synthetic");
const customerId = DotyposCustomerIdSchema.make("customer-synthetic");
const labels = { "en-US": "Synthetic sale", "cs-CZ": "Synteticka sleva" };
const wireDiscount = {
  id: discountId,
  labels,
  adjustment: { kind: "percentage", basisPoints: 1500 },
  products: [
    { kind: "entry-pack" },
    { kind: "entry-pack", tier: "open-space", size: 5 },
    { kind: "cowork" },
  ],
  codeCount: 0,
  createdAt: "2026-09-01T08:00:00Z",
  updatedAt: "2026-09-02T08:00:00.5Z",
} as const;
const localDiscount = {
  ...wireDiscount,
  createdAt: Temporal.Instant.from(wireDiscount.createdAt),
  updatedAt: Temporal.Instant.from(wireDiscount.updatedAt),
};

// Local reads run over a discount administration this test substitutes.
const { DiscountAdministration } = await import(
  "@deskohub/workspace-backend/features/discounts/admin/discount-administration.service"
);
const { DiscountAdminNotFoundError } = await import(
  "@deskohub/workspace-backend/features/discounts/admin/discount-administration-errors"
);
const originalAdministration = DiscountAdministration.Live;
const localCalls: unknown[] = [];
DiscountAdministration.Live = Layer.mock(DiscountAdministration)({
  loadCodesPage: () =>
    Effect.sync(() => {
      localCalls.push("loadCodesPage");
      return { codes: [], discounts: [localDiscount] };
    }),
  loadCodeDetail: ({ codeId: id }) =>
    Effect.sync(() => localCalls.push({ loadCodeDetail: id })).pipe(
      Effect.andThen(
        Effect.fail(
          new DiscountAdminNotFoundError({
            resource: { kind: "discount code", id },
            message: "Discount code not found.",
          })
        )
      )
    ),
});
const { DiscountOperations } = await import("./discount-operations.service");
const originalOperations = DiscountOperations.Live;
DiscountOperations.Live = Layer.mock(DiscountOperations)({
  invoke: (name, input) =>
    Effect.sync(() => {
      localCalls.push({ invoke: name, input });
      return {
        kind: input.kind,
        createdDiscountId: null,
        createdCodeId: null,
        createdVoucherId: null,
      };
    }),
});

const updateTag = mock((_tag: string) => undefined);
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, updateTag }));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type DiscountsClient = Pick<
  RpcClient,
  | "getAdministrationDiscountCodesPage"
  | "getAdministrationDiscountCode"
  | "mutateAdministrationDiscounts"
>;
const remoteCalls: unknown[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const answer =
  (name: string) =>
  <P>(payload?: P) => {
    remoteCalls.push({ name, payload });
    return remoteResult;
  };
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: DiscountsClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      getAdministrationDiscountCodesPage: answer(
        "getAdministrationDiscountCodesPage"
      ),
      getAdministrationDiscountCode: answer("getAdministrationDiscountCode"),
      mutateAdministrationDiscounts: answer("mutateAdministrationDiscounts"),
    }),
}));

const requestContext = await import(
  "@/shared/backend/workspace-request-context"
);
mock.module("@/shared/backend/workspace-request-context", () => ({
  ...requestContext,
  currentRequestHeaders: Effect.succeed(new Headers()),
}));

const { mutateDiscounts, readDiscountCode, readDiscountCodesPage } =
  await import("./discount-admin-transport.server");

const mutation = {
  kind: "add-code-customer",
  codeId,
  customerId,
} as const;

afterAll(() => {
  DiscountAdministration.Live = originalAdministration;
  DiscountOperations.Live = originalOperations;
});

beforeEach(() => {
  updateTag.mockClear();
  localCalls.length = 0;
  remoteCalls.length = 0;
});

describe("discount administration over the Workspace backend", () => {
  beforeEach(() => {
    transport = "rpc";
  });

  test("reads a page's instants and pass targets back as the local page has them", async () => {
    remoteResult = Effect.succeed({ codes: [], discounts: [wireDiscount] });

    expect(await Effect.runPromise(readDiscountCodesPage("cs-CZ"))).toEqual({
      codes: [],
      discounts: [localDiscount],
    });
    expect(remoteCalls).toEqual([
      { name: "getAdministrationDiscountCodesPage", payload: undefined },
    ]);
    expect(localCalls).toEqual([]);
  });

  test("reads an absent code as none", async () => {
    remoteResult = Effect.succeed({ kind: "absent" });

    expect(await Effect.runPromise(readDiscountCode("en-US", codeId))).toEqual(
      Option.none()
    );
    expect(remoteCalls).toEqual([
      { name: "getAdministrationDiscountCode", payload: { codeId } },
    ]);
  });

  test("mutates remotely and updates the tags the backend invalidated", async () => {
    const result = {
      kind: mutation.kind,
      createdDiscountId: null,
      createdCodeId: null,
      createdVoucherId: null,
    };
    remoteResult = Effect.succeed({
      result,
      invalidated: [workspaceCacheTags.calendarDiscounts],
    });

    expect(await Effect.runPromise(mutateDiscounts("en-US", mutation))).toEqual(
      result
    );
    expect(updateTag.mock.calls).toEqual([
      [workspaceCacheTags.calendarDiscounts],
    ]);
  });

  test("answers a refused mutation as the port's error with its code", async () => {
    remoteResult = Effect.fail(
      new AdminDiscountMutationRefused({
        kind: "not-found",
        code: "dotypos-customer-not-found",
        message: "Dotypos customer not found.",
      })
    );

    const failure = await Effect.runPromise(
      Effect.flip(mutateDiscounts("en-US", mutation))
    );
    expect(failure).toMatchObject({
      _tag: "OperationNotFound",
      code: "dotypos-customer-not-found",
    });
    expect(updateTag).not.toHaveBeenCalled();
    expect(remoteCalls).toEqual([
      { name: "mutateAdministrationDiscounts", payload: { mutation } },
    ]);
  });

  test("answers an unavailable backend as an unavailable operation", async () => {
    remoteResult = Effect.fail(new AdminDiscountsUnavailable());

    const failure = await Effect.runPromise(
      Effect.flip(mutateDiscounts("en-US", mutation))
    );
    expect(failure).toMatchObject({
      _tag: "OperationUnavailable",
      code: "service-unavailable",
    });
  });
});

describe("discount administration in process", () => {
  beforeEach(() => {
    transport = "local";
  });

  test("reads and mutates locally without calling the backend", async () => {
    expect(await Effect.runPromise(readDiscountCodesPage("en-US"))).toEqual({
      codes: [],
      discounts: [localDiscount],
    });
    expect(await Effect.runPromise(readDiscountCode("en-US", codeId))).toEqual(
      Option.none()
    );
    expect(
      await Effect.runPromise(mutateDiscounts("en-US", mutation))
    ).toMatchObject({ kind: "add-code-customer" });

    expect(localCalls).toEqual([
      "loadCodesPage",
      { loadCodeDetail: codeId },
      { invoke: "mutateDiscounts", input: mutation },
    ]);
    expect(remoteCalls).toEqual([]);
  });
});
