import { expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  AdminEmailsRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { AdminEmailsRpcHandlersOver } from "./admin-emails-rpc-handlers";
import { CampaignImageService } from "./backend/campaign-image.service";

const administrator = {
  id: Schema.decodeSync(customerAccountIdSchema)("synthetic-admin"),
  email: testEmailAddress("admin-emails-rpc"),
};

const authorization = {
  url: "https://api.cloudinary.invalid/v1_1/synthetic-cloud/image/upload",
  fields: { signature: "synthetic-signature" },
  publicId: "email-campaigns/preview/4f1c0b9e",
};

const caller = {
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
  cookie: "__Secure-better-auth.session_token=synthetic-session",
} as const;

/** Calls through the real session gate, which reads the role grant. */
const authorizeAs = (session: "signed-out" | "customer" | "administrator") => {
  const signings = mock(() => authorization);
  const result = Effect.runPromise(
    RpcTest.makeClient(AdminEmailsRpcs).pipe(
      Effect.flatMap((client) =>
        client["AdminEmails.authorizeImageUpload"]().pipe(Effect.result)
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AdminEmailsRpcHandlersOver.pipe(
            Layer.provide(
              Layer.succeed(CampaignImageService, {
                authorizeUpload: Effect.sync(signings),
              })
            )
          ),
          RequireAdministratorLive.pipe(
            Layer.provide(
              Layer.mock(AccountRoleGrants)({
                has: () => Effect.succeed(session === "administrator"),
              })
            )
          ),
          CallerContextLive.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(WorkspaceSessionAuthority, {
                  getSession: async () =>
                    session === "signed-out"
                      ? null
                      : {
                          user: {
                            ...administrator,
                            emailVerified: true,
                            name: "Synthetic administrator",
                            createdAt: new Date(0),
                            updatedAt: new Date(0),
                            deletionRequestedAt: null,
                          },
                        },
                }),
                Layer.mock(ReviewAccounts)({
                  isReviewAccount: () => Effect.succeed(false),
                })
              )
            )
          ),
          layerCallerContextClient(caller)
        )
      )
    )
  );
  return { result, signings };
};

test("signs an upload for a granted administrator", async () => {
  const { result, signings } = authorizeAs("administrator");
  expect(await result).toMatchObject({ success: authorization });
  expect(signings).toHaveBeenCalledTimes(1);
});

test("refuses a signed-out caller without signing anything", async () => {
  const { result, signings } = authorizeAs("signed-out");
  expect(await result).toMatchObject({
    failure: { _tag: "CallerUnauthenticated" },
  });
  expect(signings).not.toHaveBeenCalled();
});

test("refuses a customer without an administrator grant", async () => {
  const { result, signings } = authorizeAs("customer");
  expect(await result).toMatchObject({ failure: { _tag: "CallerForbidden" } });
  expect(signings).not.toHaveBeenCalled();
});
