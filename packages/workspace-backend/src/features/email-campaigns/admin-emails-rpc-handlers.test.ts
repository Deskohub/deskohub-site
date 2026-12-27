import { expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { EmailId } from "@deskohub/workspace-admin-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  AdminEmailsRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { inMemoryAdministrationActionLog } from "../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { EmailLibrary } from "../emails/backend/email-library";
import {
  EmailNotFound,
  EmailPublicationInvalid,
} from "../emails/backend/email-persistence.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { adminEmailsRpcHandlersWith } from "./admin-emails-rpc-handlers";
import { CampaignImageService } from "./backend/campaign-image.service";

/** The handlers over the services each test provides. */
const AdminEmailsRpcHandlersOver = Layer.unwrap(
  Effect.map(CampaignImageService, (images) =>
    adminEmailsRpcHandlersWith((effect) =>
      Effect.provideService(effect, CampaignImageService, images)
    )
  )
);

const actionLog = inMemoryAdministrationActionLog();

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

type Session = "signed-out" | "customer" | "administrator";
type LibraryStub = Partial<EmailLibrary["Service"]>;
const makeClient = () => RpcTest.makeClient(AdminEmailsRpcs);
type Client = Effect.Success<ReturnType<typeof makeClient>>;

/** The handlers behind the real session gate, which reads the role grant. */
const handlersAs = (
  session: Session,
  signings: () => typeof authorization,
  library: LibraryStub
) =>
  Layer.mergeAll(
    AdminEmailsRpcHandlersOver.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(CampaignImageService, {
            authorizeUpload: Effect.sync(signings),
          }),
          Layer.mock(EmailLibrary)(library)
        )
      )
    ),
    RequireAdministratorLive.pipe(
      Layer.provide(
        Layer.merge(
          Layer.mock(AccountRoleGrants)({
            has: () => Effect.succeed(session === "administrator"),
          }),
          actionLog.layer
        )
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
  );

/** Calls one email administration RPC as the session. */
const callAs = <A, E>(
  session: Session,
  call: (client: Client) => Effect.Effect<A, E>,
  library: LibraryStub = {},
  sign = () => authorization
) => {
  const signings = mock(sign);
  const log = capturedCloudLog();
  const result = Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => call(client).pipe(Effect.result)),
      Effect.scoped,
      Effect.provide(
        Layer.merge(handlersAs(session, signings, library), log.layer)
      )
    )
  );
  return { result, signings, lines: log.lines };
};

const authorizeAs = (session: Session) =>
  callAs(session, (client) => client["AdminEmails.authorizeImageUpload"]());

test("signs an upload for a granted administrator", async () => {
  const { result, signings } = authorizeAs("administrator");
  expect(await result).toMatchObject({ success: authorization });
  expect(signings).toHaveBeenCalledTimes(1);
});

test("answers a crash while signing as an unavailable upload", async () => {
  const { result, lines } = callAs(
    "administrator",
    (client) => client["AdminEmails.authorizeImageUpload"](),
    {},
    () => {
      throw crash();
    }
  );
  expect(await result).toMatchObject({
    failure: { _tag: "AdminEmailImageUploadUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminEmails.authorizeImageUpload",
    answer: "AdminEmailImageUploadUnavailable",
    causes: crashCauses,
  });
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

const emailId = "019a7c1e-5b2d-7f3a-9c4e-2d8b6a1f0e37";

test("answers a missing reusable email as missing", async () => {
  const { result } = callAs(
    "administrator",
    (client) =>
      client["AdminEmails.getReusableEmail"]({ emailId, locale: "cs-CZ" }),
    { read: () => Effect.succeedNone }
  );
  expect(await result).toMatchObject({ success: { kind: "missing" } });
});

test("sends a reusable email's draft encoded and leaves out an absent image account", async () => {
  const { result } = callAs(
    "administrator",
    (client) =>
      client["AdminEmails.getReusableEmail"]({ emailId, locale: "cs-CZ" }),
    {
      read: (id) =>
        Effect.succeedSome({
          emailId: id,
          title: "Synthetic newsletter",
          draft: { purpose: "marketing", templateKey: "workspace" },
          publishedVersion: 1,
          publishedImageSources: [],
          discounts: [],
          imageCloudName: undefined,
        }),
    }
  );
  const answer = await result;
  expect(answer).toMatchObject({
    success: {
      kind: "found",
      email: {
        emailId,
        draft: { purpose: "marketing", templateKey: "workspace" },
        publishedVersion: 1,
      },
    },
  });
  expect(JSON.stringify(answer)).not.toContain("imageCloudName");
});

test("answers a publication the policy refuses as invalid", async () => {
  const write = mock(() =>
    Effect.fail(new EmailPublicationInvalid({ emailId: EmailId.make(emailId) }))
  );
  const { result } = callAs(
    "administrator",
    (client) =>
      client["AdminEmails.writeReusableEmail"]({
        emailId,
        draft: { purpose: "marketing" },
        publish: true,
      }),
    { write }
  );
  expect(await result).toMatchObject({
    failure: { _tag: "AdminEmailPublicationInvalid" },
  });
  expect(write).toHaveBeenCalledTimes(1);
});

test("answers a write to a missing email as not found", async () => {
  const { result } = callAs(
    "administrator",
    (client) =>
      client["AdminEmails.writeReusableEmail"]({
        emailId,
        draft: {},
        publish: false,
      }),
    {
      write: () =>
        Effect.fail(new EmailNotFound({ emailId: EmailId.make(emailId) })),
    }
  );
  expect(await result).toMatchObject({
    failure: { _tag: "AdminEmailNotFound" },
  });
});

test("answers a library read failure as unavailable", async () => {
  const { result, lines } = callAs(
    "administrator",
    (client) => client["AdminEmails.listLibrary"](),
    { list: () => Effect.fail(databaseFailure()) }
  );
  expect(await result).toMatchObject({
    failure: { _tag: "AdminEmailsUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminEmails.listLibrary",
    answer: "AdminEmailsUnavailable",
    causes: databaseFailureCauses,
  });
});

test("answers a library write failure as unavailable", async () => {
  const { result, lines } = callAs(
    "administrator",
    (client) =>
      client["AdminEmails.writeReusableEmail"]({
        emailId,
        draft: {},
        publish: false,
      }),
    { write: () => Effect.fail(databaseFailure()) }
  );
  expect(await result).toMatchObject({
    failure: { _tag: "AdminEmailsUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminEmails.writeReusableEmail",
    answer: "AdminEmailsUnavailable",
    causes: databaseFailureCauses,
  });
});

test("refuses a customer before reading the library", async () => {
  const list = mock(() => Effect.succeed([]));
  const { result } = callAs(
    "customer",
    (client) => client["AdminEmails.listLibrary"](),
    { list }
  );
  expect(await result).toMatchObject({ failure: { _tag: "CallerForbidden" } });
  expect(list).not.toHaveBeenCalled();
});

test("creates a reusable email as a mutation", async () => {
  const { result } = callAs(
    "administrator",
    (client) =>
      client["AdminEmails.createReusableEmail"]({ title: "Synthetic" }),
    {
      create: () => Effect.succeed({ emailId: EmailId.make(emailId) }),
    }
  );
  expect(await result).toMatchObject({
    success: { result: { emailId }, invalidated: [] },
  });
});
