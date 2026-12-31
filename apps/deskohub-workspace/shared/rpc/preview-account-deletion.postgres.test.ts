import "@/shared/testing/workspace-test-env";
import { describe, expect, test } from "bun:test";
import { getSavedCardCustomerReference } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-customer-reference";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { makeRecordingCloudinary } from "@deskohub/workspace-backend/shared/preview-media.test-utils";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { customerAccounts } from "@/db/schema";
import { authUser } from "@/db/schema/auth";
import {
  type InstalledCustomers,
  withInstalledCustomers,
} from "./preview-customer-pair.test-utils";

const installedMedia = () => {
  const hosts = new Map<string, ReturnType<typeof makeRecordingCloudinary>>();
  const mediaFor = (deploymentId: string) => {
    const media = hosts.get(deploymentId);
    if (!media) throw new Error("Missing synthetic media installation");
    return media;
  };
  const application = {
    ...backend,
    previewProviders: (
      ...args: Parameters<typeof backend.previewProviders>
    ) => {
      const [expected] = args;
      const media = makeRecordingCloudinary();
      hosts.set(expected.deploymentId, media);
      const cloudinary = media.layer;
      return { ...backend.previewProviders(...args), cloudinary };
    },
  };
  return { application, mediaFor };
};

const checkOtherAccount = ({
  two,
  withFrontend,
  firstCustomer,
  secondCustomer,
}: InstalledCustomers) =>
  withFrontend(two, ({ routes, origin }) =>
    Effect.gen(function* () {
      expect(
        yield* firstCustomer.app(routes.app, origin).recheckSession("native")
      ).toBeNull();
      expect(
        (yield* secondCustomer.app(routes.app, origin).recheckSession("pwa"))
          ?.accountId
      ).toBe(secondCustomer.accountId);
    })
  );

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "account erasure on installed previews",
  () => {
    test.each(["web RPC", "website action", "native", "pwa"] as const)(
      "deletes only the signed-in customer on %s",
      async (platform) => {
        const { application, mediaFor } = installedMedia();
        await withInstalledCustomers(application, async (pair) => {
          const {
            one,
            two,
            firstSuite,
            firstCustomer,
            secondCustomer,
            firstBystander,
            firstBookingCustomerId,
            firstDotypos,
            withFrontend,
          } = pair;
          const appPlatform = platform === "native" ? "native" : "pwa";
          const { db } = firstSuite.database;
          const owner = firstCustomer.accountId;
          const media = mediaFor(one.expected.deploymentId);
          const otherMedia = mediaFor(two.expected.deploymentId);
          const base = `avatars/preview/${one.expected.commitSha}`;
          const avatar = `${base}/${owner}`;
          const staging = `${base}-staging/${owner}/`;
          const otherAvatar = `${base}/${firstBystander.accountId}`;
          const otherStaging = `${base}-staging/${firstBystander.accountId}/pending`;
          const assets = [
            avatar,
            `${staging}photo`,
            `${staging}older`,
            otherAvatar,
            otherStaging,
          ];
          // Matching IDs in both stores expose a cross-installation cleanup.
          for (const id of assets) {
            media.assets.add(id);
            otherMedia.assets.add(id);
          }
          const ownerRows = () =>
            db
              .select({ deletedAt: customerAccounts.deletedAt })
              .from(customerAccounts)
              .where(eq(customerAccounts.id, owner));
          await withFrontend(one, ({ routes, origin, session }) =>
            Effect.gen(function* () {
              const app = firstCustomer.app(routes.app, origin);
              const bystander = firstBystander.app(routes.app, origin);
              expect((yield* app.recheckSession(appPlatform))?.accountId).toBe(
                owner
              );
              expect((yield* ownerRows()).at(0)?.deletedAt).toBeNull();
              expect(
                yield* secondCustomer
                  .app(routes.app, origin)
                  .recheckSession(appPlatform)
              ).toBeNull();
              if (platform === "website action") {
                const { runCheckoutAction } = yield* Effect.promise(
                  () => import("./preview-checkout-page.test-utils")
                );
                const { deleteCustomerAccount } = yield* Effect.promise(
                  () => import("@/features/account/actions")
                );
                const response = yield* runCheckoutAction(
                  firstCustomer.web(routes),
                  "en-US",
                  () => deleteCustomerAccount({ confirmed: true })
                );
                expect(response.data).toEqual({ status: "deleted" });
                expect(pair.revalidatedPaths).toEqual([
                  ["/en-US/account", "layout"],
                ]);
              } else if (platform === "web RPC") {
                const answer = yield* firstCustomer.withClient(
                  session,
                  "en-US",
                  (client) => client.deleteAccount()
                );
                expect(answer.result.deletion.status).toBe("deleted");
                expect(answer.result.personAnonymisation?.accountId).toBe(
                  owner
                );
                expect(answer.result.setCookies.length).toBeGreaterThan(0);
              } else {
                const result = yield* app.requestDeletion(platform);
                expect(result.status).toBe("deleted");
              }
              expect(yield* app.recheckSession(appPlatform)).toBeNull();
              expect(
                (yield* bystander.recheckSession(appPlatform))?.accountId
              ).toBe(firstBystander.accountId);
              const after = yield* ownerRows();
              expect(after).toHaveLength(1);
              expect(after[0]?.deletedAt).toBeTruthy();
              expect(
                yield* db
                  .select({ id: authUser.id })
                  .from(authUser)
                  .where(eq(authUser.id, owner))
              ).toHaveLength(0);
              expect(
                firstDotypos.customers.get(firstBookingCustomerId)?.expireDate
              ).toBeTruthy();
            })
          );
          expect(media.destroyed.map(String)).toEqual([avatar]);
          expect(media.deletedPrefixes).toEqual([staging]);
          expect([...media.assets]).toEqual([otherAvatar, otherStaging]);
          expect(otherMedia.destroyed).toEqual([]);
          expect(otherMedia.deletedPrefixes).toEqual([]);
          expect([...otherMedia.assets]).toEqual(assets);
          await checkOtherAccount(pair);
        });
      },
      120_000
    );
    test.each(["active card", "missing media"] as const)(
      "keeps the identity and refuses to confirm deletion with %s",
      async (obstacle) => {
        const { application, mediaFor } = installedMedia();
        await withInstalledCustomers(
          obstacle === "active card" ? application : backend,
          async (pair) => {
            const {
              one,
              firstSuite,
              firstCustomer,
              firstBystander,
              firstDotypos,
              firstBookingCustomerId,
              withFrontend,
            } = pair;
            const { pool, db } = firstSuite.database;
            const owner = firstCustomer.accountId;
            const contract = `dh${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
            if (obstacle === "active card") {
              await pool.query(
                "insert into customer_card_contracts (customer_account_id, provider_customer_id, provider_contract_id) values ($1, $2, $3)",
                [owner, getSavedCardCustomerReference(owner), contract]
              );
            }
            await withFrontend(one, ({ routes, origin, session }) =>
              Effect.gen(function* () {
                const app = firstCustomer.app(routes.app, origin);
                const web = yield* firstCustomer.withClient(
                  session,
                  "en-US",
                  (client) => client.deleteAccount()
                );
                expect(web.result.deletion.status).toBe("failed");
                expect(web.result.personAnonymisation).toBeNull();
                expect(web.result.setCookies).toHaveLength(0);
                for (const platform of ["pwa", "native"] as const) {
                  expect((yield* app.requestDeletion(platform)).status).toBe(
                    "failed"
                  );
                  expect((yield* app.recheckSession(platform))?.accountId).toBe(
                    owner
                  );
                }
                expect(
                  (yield* firstBystander
                    .app(routes.app, origin)
                    .recheckSession("native"))?.accountId
                ).toBe(firstBystander.accountId);
                const [row] = yield* db
                  .select({ deletedAt: customerAccounts.deletedAt })
                  .from(customerAccounts)
                  .where(eq(customerAccounts.id, owner));
                expect(row?.deletedAt).toBeNull();
                expect(
                  yield* db
                    .select({ id: authUser.id })
                    .from(authUser)
                    .where(eq(authUser.id, owner))
                ).toHaveLength(1);
              })
            );
            expect(
              firstDotypos.customers.get(firstBookingCustomerId)?.expireDate
            ).toBeFalsy();
            if (obstacle === "active card") {
              const media = mediaFor(one.expected.deploymentId);
              expect(media.destroyed).toEqual([]);
              expect(media.deletedPrefixes).toEqual([]);
              const result = await pool.query<{ state: string }>(
                "select state from customer_card_contracts where customer_account_id = $1 and provider_contract_id = $2",
                [owner, contract]
              );
              expect(result.rows).toEqual([{ state: "active" }]);
            }
            await checkOtherAccount(pair);
          }
        );
      },
      120_000
    );
  }
);
