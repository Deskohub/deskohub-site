import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import {
  dhwVersionHeader,
  digestCliAuthenticationSecret,
  makeCliAuthenticationSecret,
} from "@deskohub/workspace-admin-api";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { ContainerAuthGateway } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { AdminApiGatewayContainer } from "@deskohub/workspace-backend/features/admin-cli/admin-api-container";
import { AdminApiGateway } from "@deskohub/workspace-backend/features/admin-cli/admin-api-gateway";
import { minimumDhwVersions } from "@deskohub/workspace-backend/features/admin-cli/cli-client-version";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import { makePreviewHarness } from "@deskohub/workspace-backend/shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { NodeCrypto } from "@effect/platform-node";
import { Effect, Layer, Redacted } from "effect";
import { cliSessions, emailCampaignAudiences } from "@/db/schema";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const publicOrigin = "https://workspace.example.test";

const openAdministration = async (
  database: WorkspacePostgresSuiteDatabase,
  prNumber: number,
  title: string
) => {
  const session = await Effect.gen(function* () {
    const actor = yield* workspaceFixtures(database.db).account(title, {
      roles: ["administrator"],
    });
    const secret = yield* makeCliAuthenticationSecret();
    yield* database.db.insert(cliSessions).values({
      approvedByAccountId: actor.accountId,
      approvedByAccountEmail: actor.email,
      tokenHash: yield* digestCliAuthenticationSecret(secret),
      clientName: "Local administration",
      cliVersion: "1.0.0",
      buildTarget: "development",
    });
    yield* database.db.insert(emailCampaignAudiences).values({
      title,
      filter: { _tag: "Group", operator: "and", filters: [] },
    });
    return Redacted.make(secret);
  }).pipe(Effect.provide(NodeCrypto.layer), Effect.runPromise);

  const runtime = runtimeFor(prNumber);
  const preview = makePreviewHarness(title);
  const host = Layer.mergeAll(
    database.layer,
    WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
    Layer.mock(ReviewAccounts)({}),
    Layer.succeed(ContainerAuthGateway, {
      publicOrigin,
      handler: async () => new Response(null, { status: 404 }),
      isTrustedOrigin: async () => false,
    }),
    configured({
      ...runtimeSettingsFor(runtime),
      CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
      IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "device",
      NEXI_API_ORIGIN: "https://nexi.example.test",
      NEXI_API_KEY: "synthetic-nexi-key",
    }),
    previewExternalProviders({
      role: "api",
      binding: bindingFor(runtime),
      dotypos: preview.dotypos,
      calendar: preview.calendar,
      calendarResources: preview.calendarResources,
    })
  );
  const gateway = await Effect.runPromise(
    AdminApiGateway.pipe(
      Effect.provide(AdminApiGatewayContainer.pipe(Layer.provide(host)))
    )
  );
  if (!gateway) throw new Error("Missing administration gateway");

  const version = minimumDhwVersions["campaigns.listCampaignAudiences"];
  if (!version) throw new Error("Missing campaign audience version");
  const list = async (credential?: typeof session) => {
    const headers = new Headers({ [dhwVersionHeader]: version });
    if (credential) {
      headers.set("authorization", `Bearer ${Redacted.value(credential)}`);
    }
    const response = await gateway(
      new Request(`${publicOrigin}/api/v1/cli/campaign-audiences`, { headers })
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    if (credential === session) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([
        expect.objectContaining({ title }),
      ]);
    } else {
      expect(response.status).toBe(401);
    }
  };
  return { session, list };
};

test.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "parallel administration gateways authenticate each request and list only their own campaign audiences",
  async () => {
    const left = requireTestDatabase(
      await createWorkspacePostgresSuiteDatabase("preview_admin_left")
    );
    try {
      const right = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("preview_admin_right")
      );
      try {
        const [alpha, beta] = await Promise.all([
          openAdministration(left, 1878, "alpha"),
          openAdministration(right, 18780, "beta"),
        ]);
        await Promise.all([alpha.list(alpha.session), beta.list(beta.session)]);
        await Promise.all([beta.list(), alpha.list()]);
        await Promise.all([alpha.list(beta.session), beta.list(alpha.session)]);
        await Promise.all([beta.list(beta.session), alpha.list(alpha.session)]);
      } finally {
        await right.close();
      }
    } finally {
      await left.close();
    }
  },
  30_000
);
