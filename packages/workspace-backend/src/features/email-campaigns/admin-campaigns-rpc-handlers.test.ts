import { expect, mock, test } from "bun:test";
import {
  DotyposDiscountGroupSchema,
  DotyposRejected,
  type DotyposService,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type AdministrationOperationError,
  type CampaignOperationName,
  EmailId,
  OperationConflict,
  OperationUnavailable,
} from "@deskohub/workspace-admin-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import type { AdministratorAccountActor } from "@deskohub/workspace-domain/features/administrators/account-role";
import {
  AdminCampaignsRpcs,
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
  expectNothingPersonal,
  personal,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { CurrentAdministrator } from "../administrators/backend/current-administrator";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { adminCampaignsRpcHandlersWith } from "./admin-campaigns-rpc-handlers";
import { PublishedCampaignEmails } from "./backend/campaign-composer-options";
import type { CampaignOperationAnswers } from "./backend/campaign-operation-wire";
import {
  CampaignOperations,
  type ICampaignOperations,
} from "./backend/campaign-operations.service";
import { OperationRequestLedger } from "./backend/operation-request-ledger.service";

/** The handlers over the services each test provides. */
const AdminCampaignsRpcHandlersOver = Layer.unwrap(
  Effect.map(
    Effect.context<
      | CampaignOperations
      | OperationRequestLedger
      | DotyposService
      | PublishedCampaignEmails
    >(),
    (port) =>
      adminCampaignsRpcHandlersWith((effect) => Effect.provide(effect, port))
  )
);

const actionLog = inMemoryAdministrationActionLog();

const administrator = {
  id: Schema.decodeSync(customerAccountIdSchema)("synthetic-admin"),
  email: testEmailAddress("admin-campaigns-rpc"),
};

type Invoke = ICampaignOperations["invoke"];

const caller = {
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
  cookie: "__Secure-better-auth.session_token=synthetic-session",
} as const;

type Session = "signed-out" | "customer" | "administrator";
const makeClient = () => RpcTest.makeClient(AdminCampaignsRpcs);
type Client = Effect.Success<ReturnType<typeof makeClient>>;

/** The handlers behind the real session gate, which reads the role grant. */
let discountGroups: ReturnType<DotyposService["Service"]["getDiscountGroups"]> =
  Effect.succeed([]);

let publishedEmails: PublishedCampaignEmails["Service"]["list"] =
  Effect.succeed([]);

const handlersAs = (session: Session, invoke: Invoke) =>
  Layer.mergeAll(
    AdminCampaignsRpcHandlersOver.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CampaignOperations, { invoke }),
          OperationRequestLedger.unscoped,
          DotyposServiceMock({ getDiscountGroups: () => discountGroups }),
          Layer.succeed(PublishedCampaignEmails, { list: publishedEmails })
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

type Responses = {
  readonly [Name in CampaignOperationName]?: Effect.Effect<
    CampaignOperationAnswers[Name],
    AdministrationOperationError
  >;
};

/** Calls `runOperation` as the session over a port that answers `responses`. */
const runAs = (
  session: Session,
  request: { readonly operation: string; readonly input: Schema.Json },
  responses: Responses = {
    listCampaignAudiences: Effect.succeed([]),
  }
) => {
  const log = capturedCloudLog();
  const calls = mock(
    (_invocation: {
      readonly name: CampaignOperationName;
      readonly actor: AdministratorAccountActor;
    }) => undefined
  );
  const invoke: Invoke = (name) =>
    CurrentAdministrator.pipe(
      Effect.tap((actor) => Effect.sync(() => calls({ name, actor }))),
      Effect.flatMap(() => responses[name] ?? Effect.die(`unexpected ${name}`))
    );
  const result = Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) =>
        client["AdminCampaigns.runOperation"](request).pipe(Effect.result)
      ),
      Effect.scoped,
      Effect.provide(Layer.merge(handlersAs(session, invoke), log.layer))
    )
  );
  return { result, calls, lines: log.lines };
};

const audiences = { operation: "listCampaignAudiences", input: {} };

test("runs the operation as the granted administrator and encodes its output", async () => {
  const { result, calls } = runAs("administrator", audiences);
  expect(await result).toMatchObject({
    success: {
      _tag: "Success",
      output: [],
    },
  });
  expect(calls).toHaveBeenCalledWith({
    name: "listCampaignAudiences",
    actor: { accountId: administrator.id, email: administrator.email },
  });
});

test("answers a port failure as data the Admin UI words", async () => {
  const { result } = runAs(
    "administrator",
    { operation: "pauseAutomation", input: { campaignId: "campaign-1" } },
    {
      pauseAutomation: Effect.fail(
        new OperationConflict({
          code: "automation-not-active",
          message: "The automation isn't active.",
        })
      ),
    }
  );
  expect(await result).toMatchObject({
    success: {
      _tag: "Failure",
      error: {
        _tag: "OperationConflict",
        code: "automation-not-active",
        message: "The automation isn't active.",
      },
    },
  });
});

test("refuses an unknown operation before reaching the port", async () => {
  const { result, calls } = runAs("administrator", {
    operation: "dropTables",
    input: {},
  });
  expect(await result).toMatchObject({
    success: { _tag: "Failure", error: { _tag: "OperationInputInvalid" } },
  });
  expect(calls).not.toHaveBeenCalled();
});

test("answers unavailable when the port fails unexpectedly", async () => {
  const { result, lines } = runAs("administrator", audiences, {
    listCampaignAudiences: Effect.die(crash()),
  });
  expect(await result).toMatchObject({
    failure: { _tag: "AdminCampaignsUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminCampaigns.runOperation",
    answer: "AdminCampaignsUnavailable",
    causes: crashCauses,
  });
});

test("logs the cause of an unavailable port, which its answer leaves out", async () => {
  const { result, lines } = runAs("administrator", audiences, {
    listCampaignAudiences: Effect.fail(
      new OperationUnavailable({
        code: "campaigns-unavailable",
        message: "Campaigns are unavailable.",
        cause: databaseFailure(),
      })
    ),
  });
  const answer = await result;
  expect(answer).toMatchObject({
    success: { _tag: "Failure", error: { _tag: "OperationUnavailable" } },
  });
  expectNothingPersonal([JSON.stringify(answer)]);
  expectFailureLogged(lines, {
    rpc: "AdminCampaigns.runOperation",
    answer: "OperationUnavailable",
    causes: databaseFailureCauses,
  });
});

test("refuses a customer without an administrator grant", async () => {
  const { result, calls } = runAs("customer", audiences);
  expect(await result).toMatchObject({ failure: { _tag: "CallerForbidden" } });
  expect(calls).not.toHaveBeenCalled();
});

test("refuses a signed-out caller", async () => {
  const { result, calls } = runAs("signed-out", audiences);
  expect(await result).toMatchObject({
    failure: { _tag: "CallerUnauthenticated" },
  });
  expect(calls).not.toHaveBeenCalled();
});

/** Calls one of the audience lookups as the session. */
const lookUpAs = <A, E>(
  session: Session,
  call: (client: Client) => Effect.Effect<A, E>,
  log = capturedCloudLog()
) =>
  Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => call(client).pipe(Effect.result)),
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          handlersAs(session, () => Effect.die("no operation expected")),
          log.layer
        )
      )
    )
  );

test("lists Dotypos discount groups for a granted administrator", async () => {
  discountGroups = Effect.succeed(
    Schema.decodeUnknownSync(Schema.Array(DotyposDiscountGroupSchema))([
      { id: "10", name: " Zulu ", deleted: false, discountPercent: "10" },
      { id: "2", name: "   ", deleted: false, discountPercent: null },
      { id: "4", name: "Deleted", deleted: true, discountPercent: "2" },
    ])
  );

  expect(
    await lookUpAs("administrator", (client) =>
      client["AdminCampaigns.listDiscountGroups"]()
    )
  ).toMatchObject({
    success: [
      { id: "10", name: "Zulu" },
      { id: "2", name: null },
    ],
  });
});

test("answers unavailable when Dotypos refuses the discount groups", async () => {
  discountGroups = Effect.fail(
    new DotyposRejected({
      operation: "getDiscountGroups",
      reason: "invalid-response",
      cause: { error: `Unknown group for ${personal.name}`, code: 502 },
    })
  );
  const log = capturedCloudLog();

  expect(
    await lookUpAs(
      "administrator",
      (client) => client["AdminCampaigns.listDiscountGroups"](),
      log
    )
  ).toMatchObject({ failure: { _tag: "AdminCampaignsUnavailable" } });
  expectFailureLogged(log.lines, {
    rpc: "AdminCampaigns.listDiscountGroups",
    answer: "AdminCampaignsUnavailable",
    causes: ["DotyposRejected"],
  });
});

test("lists the published emails the composer offers", async () => {
  publishedEmails = Effect.succeed([
    {
      emailId: EmailId.make("email-1"),
      title: "Synthetic newsletter",
      purpose: "marketing",
      locales: ["cs-CZ"],
      compatibleWithOnce: true,
      compatibleWithAutomated: false,
      requiredTriggers: ["entry-pack-expiring"],
    },
  ]);

  expect(
    await lookUpAs("administrator", (client) =>
      client["AdminCampaigns.listPublishedEmails"]()
    )
  ).toMatchObject({
    success: [
      { emailId: "email-1", requiredTriggers: ["entry-pack-expiring"] },
    ],
  });
});

test("answers unavailable when the published emails can't be read", async () => {
  publishedEmails = Effect.die(databaseFailure());
  const log = capturedCloudLog();
  expect(
    await lookUpAs(
      "administrator",
      (client) => client["AdminCampaigns.listPublishedEmails"](),
      log
    )
  ).toMatchObject({ failure: { _tag: "AdminCampaignsUnavailable" } });
  expectFailureLogged(log.lines, {
    rpc: "AdminCampaigns.listPublishedEmails",
    answer: "AdminCampaignsUnavailable",
    causes: databaseFailureCauses,
  });
});

test("refuses the audience lookups to a customer without the grant", async () => {
  expect(
    await lookUpAs("customer", (client) =>
      client["AdminCampaigns.listDiscountGroups"]()
    )
  ).toMatchObject({ failure: { _tag: "CallerForbidden" } });
});
