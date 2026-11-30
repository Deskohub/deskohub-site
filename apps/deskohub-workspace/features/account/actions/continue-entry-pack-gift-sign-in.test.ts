import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Layer } from "effect";
import type { CustomerAccountSession } from "@/features/account/backend/customer-authentication.service";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { getAccountSectionPath } from "@/features/account/routes";
import type { SupportedLocale } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import type { WorkspaceActionOptions } from "@/shared/backend/workspace-action";

mock.module("server-only", () => ({}));

const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const holderAccountId = customerAccountIdSchema.make("synthetic-holder");
const email = testEmailAddress("gift-sign-in-action");
const secret = "a".repeat(43);

type Invitation = {
  readonly orderId: typeof orderId;
  readonly email: string;
  readonly holderAccountId: typeof holderAccountId;
};

let invitation: Invitation | undefined;
let signedIn: CustomerAccountSession | null = null;
const transportCalls: Array<{ locale: SupportedLocale; secret: string }> = [];

const transport = await import(
  "@/features/passes/backend/passes-transport.server"
);
mock.module("@/features/passes/backend/passes-transport.server", () => ({
  ...transport,
  entryPackGiftInvitationWithTransport: (input: {
    readonly locale: SupportedLocale;
    readonly secret: string;
  }) =>
    Effect.sync(() => {
      transportCalls.push(input);
      return invitation;
    }),
}));

const authentication = await import(
  "@/features/account/backend/customer-authentication.service"
);
const stubAuthentication = Layer.mock(authentication.CustomerAuthentication, {
  currentUser: Effect.suspend(() => Effect.succeed(signedIn)),
});
mock.module(
  "@/features/account/backend/customer-authentication.service",
  () => ({
    ...authentication,
    CustomerAuthentication: Object.assign(
      Object.create(authentication.CustomerAuthentication),
      { Default: stubAuthentication }
    ),
  })
);

type Handler = (
  input: { readonly secret: string },
  context: { readonly locale: SupportedLocale }
) => Effect.Effect<unknown, unknown>;
const workspaceAction = await import("@/shared/backend/workspace-action");
mock.module("@/shared/backend/workspace-action", () => ({
  ...workspaceAction,
  defineWorkspaceAction: (
    _options: WorkspaceActionOptions<never>,
    handler: Handler
  ) => {
    return (input: { readonly secret: string }) =>
      Effect.runPromise(handler(input, { locale: "en-US" }));
  },
}));

const { continueEntryPackGiftSignIn } = await import(
  "./continue-entry-pack-gift-sign-in"
);

const session = (
  overrides: Partial<CustomerAccountSession>
): CustomerAccountSession => ({
  accountId: holderAccountId,
  email,
  deletionRequested: false,
  displayName: null,
  accountCreatedAt: Temporal.Instant.from("2026-06-01T08:00:00Z"),
  accountUpdatedAt: Temporal.Instant.from("2026-06-01T08:00:00Z"),
  ...overrides,
});

describe("continueEntryPackGiftSignIn", () => {
  beforeEach(() => {
    invitation = { orderId, email, holderAccountId };
    signedIn = null;
    transportCalls.length = 0;
  });

  test("resolves the link through the passes transport for the action locale", async () => {
    const result = await continueEntryPackGiftSignIn({ secret });

    expect(transportCalls).toEqual([{ locale: "en-US", secret }]);
    expect(result).toEqual({
      email,
      returnTo: `${getAccountSectionPath("en-US", "passes")}?pass=${orderId}`,
      alreadySignedIn: false,
    });
  });

  test("an unusable link continues nowhere", async () => {
    invitation = undefined;

    expect(await continueEntryPackGiftSignIn({ secret })).toBeUndefined();
  });

  test("the holder already signed in continues to their passes", async () => {
    signedIn = session({});

    expect(await continueEntryPackGiftSignIn({ secret })).toEqual(
      expect.objectContaining({ alreadySignedIn: true })
    );
  });

  test.each([
    {
      name: "another account",
      overrides: { accountId: customerAccountIdSchema.make("synthetic-other") },
    },
    {
      name: "a holder pending deletion",
      overrides: { deletionRequested: true },
    },
  ])("$name signed in continues nowhere", async ({ overrides }) => {
    signedIn = session(overrides);

    expect(await continueEntryPackGiftSignIn({ secret })).toBeUndefined();
  });
});
