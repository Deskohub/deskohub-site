import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationAccessRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { WorkspaceSessionAuthority } from "../account/auth/rpc-session";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { AdministrationAccessRpcHandlers } from "./administration-access-rpc-handlers";
import { AccountRoleGrants } from "./backend/account-role-grants.service";

const sessionCookie = "__Secure-better-auth.session_token=synthetic-session";

type Scenario = {
  readonly cookie?: string;
  readonly emailVerified?: boolean;
  readonly deletionRequested?: boolean;
  readonly review?: boolean;
  readonly granted?: boolean;
  readonly stale?: boolean;
  readonly sessionFails?: boolean;
  readonly grantFails?: boolean;
  readonly grantCrashes?: boolean;
};

/**
 * Asks the handler who the caller acts as, over a session authority, review
 * flag, and grant read the scenario fixes. Records whether the grant was read.
 */
const currentAccess = ({
  cookie = sessionCookie,
  emailVerified = true,
  deletionRequested = false,
  review = false,
  granted = true,
  stale = false,
  sessionFails = false,
  grantFails = false,
  grantCrashes = false,
}: Scenario) => {
  const grantReads: string[] = [];
  const log = capturedCloudLog();
  let sessionReads = 0;
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => {
      sessionReads += 1;
      if (sessionFails) throw crash();
      if (stale) return null;
      return {
        user: {
          id: "synthetic-account",
          email: testEmailAddress("administration-request-access"),
          emailVerified,
          name: "Synthetic administrator",
          createdAt: new Date(0),
          updatedAt: new Date(0),
          deletionRequestedAt: deletionRequested ? new Date(0) : null,
        },
      };
    },
  });
  const reviewers = Layer.mock(ReviewAccounts)({
    isReviewAccount: () => Effect.succeed(review),
  });
  const grants = Layer.mock(AccountRoleGrants)({
    has: ({ accountId }) => {
      grantReads.push(accountId);
      if (grantCrashes) return Effect.die(crash());
      return grantFails
        ? Effect.fail(databaseFailure())
        : Effect.succeed(granted);
    },
  });
  const anonymous = {
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
  } as const;
  return Effect.runPromise(
    RpcTest.makeClient(AdministrationAccessRpcs).pipe(
      Effect.flatMap((client) =>
        Effect.result(client["AdminAccess.currentAccess"]())
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AdministrationAccessRpcHandlers.pipe(Layer.provide(grants)),
          CallerContextLive,
          layerCallerContextClient(
            cookie === "" ? anonymous : { ...anonymous, cookie }
          )
        ).pipe(
          Layer.provide(Layer.merge(session, reviewers)),
          Layer.merge(log.layer)
        )
      )
    )
  ).then((result) => ({
    result,
    grantReads,
    sessionReads,
    lines: log.lines,
  }));
};

test("answers signed-out without a session cookie or a grant read", async () => {
  const { result, grantReads } = await currentAccess({ cookie: "" });
  expect(result).toEqual(expect.objectContaining({ success: "signed-out" }));
  expect(grantReads).toEqual([]);
});

test("answers signed-out for an unverified email", async () => {
  const { result, grantReads } = await currentAccess({ emailVerified: false });
  expect(result).toEqual(expect.objectContaining({ success: "signed-out" }));
  expect(grantReads).toEqual([]);
});

test("admits an account holding the grant from one session read", async () => {
  const { result, grantReads, sessionReads } = await currentAccess({});
  expect(result).toEqual(expect.objectContaining({ success: "administrator" }));
  expect(grantReads).toEqual(["synthetic-account"]);
  expect(sessionReads).toBe(1);
});

test("answers signed-out for a stale session cookie", async () => {
  const { result, grantReads } = await currentAccess({ stale: true });
  expect(result).toEqual(expect.objectContaining({ success: "signed-out" }));
  expect(grantReads).toEqual([]);
});

// `RequireAdministrator` refuses review sessions before the grant; the page
// gate leaves that to the grant read, as the website's local read does.
test("leaves a review account's access to the grant read", async () => {
  const admitted = await currentAccess({ review: true });
  expect(admitted.result).toEqual(
    expect.objectContaining({ success: "administrator" })
  );
  expect(admitted.grantReads).toEqual(["synthetic-account"]);

  const refused = await currentAccess({ review: true, granted: false });
  expect(refused.result).toEqual(
    expect.objectContaining({ success: "not-administrator" })
  );
});

test("refuses an account without the grant", async () => {
  const { result } = await currentAccess({ granted: false });
  expect(result).toEqual(
    expect.objectContaining({ success: "not-administrator" })
  );
});

test("refuses a pending deletion before reading the grant", async () => {
  const { result, grantReads } = await currentAccess({
    deletionRequested: true,
  });
  expect(result).toEqual(
    expect.objectContaining({ success: "not-administrator" })
  );
  expect(grantReads).toEqual([]);
});

test.each([
  {
    name: "session",
    scenario: { sessionFails: true },
    answer: "CallerAuthenticationUnavailable",
    causes: ["UnknownError", ...crashCauses.slice(1)],
  },
  {
    name: "grant",
    scenario: { grantFails: true },
    answer: "AdministrationAccessUnavailable",
    causes: databaseFailureCauses,
  },
  {
    name: "crashing grant",
    scenario: { grantCrashes: true },
    answer: "AdministrationAccessUnavailable",
    causes: crashCauses,
  },
])(
  "fails closed when the $name read fails",
  async ({ scenario, answer, causes }) => {
    const { result, lines } = await currentAccess(scenario);
    expect(result).toEqual(
      expect.objectContaining({
        failure: expect.objectContaining({
          _tag: "AdministrationAccessUnavailable",
        }),
      })
    );
    // Logged where the read failed, and only there.
    expectFailureLogged(lines, {
      rpc: "AdminAccess.currentAccess",
      answer,
      causes,
    });
  }
);
