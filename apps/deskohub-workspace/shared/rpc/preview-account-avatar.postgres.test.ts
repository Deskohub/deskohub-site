import { describe, expect, test } from "bun:test";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { makeRecordingCloudinary } from "@deskohub/workspace-backend/shared/preview-media.test-utils";
import { Effect } from "effect";
import sharp from "sharp";
import {
  installedMedia,
  withInstalledCustomers,
} from "./preview-customer-pair.test-utils";

import { withPublicMcpClient } from "./preview-mcp-client.test-utils";

const profileLinks = (
  origin: string,
  send: Parameters<typeof withPublicMcpClient>[1]
) =>
  withPublicMcpClient(origin, send, async (client, signal) => {
    for (const operation of ["profile.uploadAvatar", "profile.removeAvatar"]) {
      const reply = await client.callTool(
        {
          name: "open_account_action",
          arguments: { operation, locale: "en-US" },
        },
        { signal }
      );
      expect(reply.isError).toBeFalsy();
      expect(reply.structuredContent).toMatchObject({
        status: "customer_action_required",
        customer_url: new URL("/en-US/account/profile", origin).href,
      });
    }
  });

const profile = { account_avatars: true };
const enabled = { website: profile, first: profile, second: profile };

const tinyImage = async () => {
  const bytes = await sharp({
    create: { width: 16, height: 16, channels: 3, background: "#504234" },
  })
    .png()
    .toBuffer();
  return new File([new Uint8Array(bytes)], "photo.png", { type: "image/png" });
};

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "profile photos on installed previews",
  () => {
    test.each(["website", "native", "pwa"] as const)(
      "uploads, reads and removes only the signed-in customer's photo on %s",
      async (platform) => {
        const { application, mediaFor } = installedMedia(backend, () =>
          makeRecordingCloudinary("avatars")
        );
        await withInstalledCustomers(
          application,
          async (pair) => {
            const {
              one,
              two,
              firstCustomer,
              secondCustomer,
              firstBystander,
              withFrontend,
            } = pair;
            const media = mediaFor(one.expected.deploymentId);
            const sibling = mediaFor(two.expected.deploymentId);
            const namespace = `avatars/preview/${one.expected.commitSha}`;
            const id = `${namespace}/${firstCustomer.accountId}`;
            // The same public ID in both stores makes a wrong media binding visible.
            const shadow = sibling.stage(id);
            const other = sibling.stage(
              `${namespace}/${secondCustomer.accountId}`
            );
            const web = platform === "website";
            const device = web ? "pwa" : platform;
            await withFrontend(one, ({ routes, origin }) =>
              Effect.gen(function* () {
                const app = firstCustomer.app(routes.app, origin);
                const browser = firstCustomer.web(routes);
                const { runCheckoutAction, loadInstalledPage } =
                  yield* Effect.promise(
                    () => import("./preview-checkout-page.test-utils")
                  );
                const { loadCustomerAccountPage } = yield* Effect.promise(
                  () => import("@/features/account/page-data.server")
                );
                const actions = yield* Effect.promise(
                  () => import("@/features/account/avatar-actions")
                );
                const read = () =>
                  loadInstalledPage(browser, "en-US", loadCustomerAccountPage);
                if (web) yield* profileLinks(origin, routes.mcp);
                const initial = yield* read();
                expect(initial).toMatchObject({
                  kind: "linked",
                  avatar: {
                    kind: "available",
                    avatar: null,
                    directUpload: true,
                  },
                });
                expect(yield* app.account(device)).toMatchObject({
                  kind: "linked",
                  avatar: { kind: "available", avatar: null },
                });
                const foreign = secondCustomer.app(routes.app, origin);
                expect(
                  yield* Effect.flip(foreign.removeAvatar(device))
                ).toMatchObject({
                  _tag: "CustomerSessionRequired",
                });
                expect(media.destroyed).toEqual([]);

                if (web) {
                  const { data } = yield* runCheckoutAction(
                    browser,
                    "en-US",
                    () => actions.prepareCustomerAvatarUpload(undefined)
                  );
                  if (!data)
                    throw new Error("Missing direct upload instructions");
                  const staged = `${namespace}-staging/${firstCustomer.accountId}/${data.token}`;
                  expect(data.fields.public_id).toBe(data.token);
                  expect(data.fields.folder).toBe(
                    `${namespace}-staging/${firstCustomer.accountId}`
                  );
                  expect(media.signed).toEqual([staged]);
                  // The browser stores a transformed image at the signed location.
                  media.stage(staged);
                  const result = yield* runCheckoutAction(
                    browser,
                    "en-US",
                    () =>
                      actions.commitCustomerAvatarUpload({ token: data.token })
                  );
                  expect(result.data).toMatchObject({ status: "uploaded" });
                  expect(media.uploaded).toHaveLength(0);
                } else {
                  const file = yield* Effect.promise(tinyImage);
                  const result = yield* app.uploadAvatar(device, file);
                  expect(result.version).toBe(media.assets.get(id)?.version);
                  expect(media.uploaded).toHaveLength(1);
                  const image = yield* Effect.promise(() =>
                    sharp(media.uploaded[0]).metadata()
                  );
                  expect(image.format).toBe("webp");
                  expect(media.signed).toHaveLength(0);
                }
                expect([...media.assets.keys()]).toEqual([id]);
                const stored = media.assets.get(id);
                if (!stored?.version)
                  throw new Error("Missing live profile photo");
                const avatar = {
                  version: stored.version,
                  url: `https://res.cloudinary.invalid/synthetic/image/upload/v${stored.version}/${id}.webp`,
                };
                expect(yield* read()).toMatchObject({
                  avatar: { kind: "available", directUpload: true, avatar },
                });
                expect(yield* app.account(device)).toMatchObject({
                  avatar: { kind: "available", avatar },
                });
                const bystander = firstBystander.app(routes.app, origin);
                const unlinked = yield* bystander.account(device);
                expect(unlinked.kind).toBe("completion-required");
                expect(unlinked).not.toHaveProperty("avatar");
                expect(
                  yield* Effect.flip(bystander.removeAvatar(device))
                ).toMatchObject({
                  _tag: "CustomerAccountLinkRequired",
                });
                expect(media.assets.get(id)).toBe(stored);
                if (web) {
                  const result = yield* runCheckoutAction(
                    browser,
                    "en-US",
                    () => actions.removeCustomerAvatar(undefined)
                  );
                  expect(result.data).toEqual({ status: "removed" });
                } else {
                  yield* app.removeAvatar(device);
                }
                expect(media.destroyed.map(String)).toEqual([id]);
                expect(media.assets.size).toBe(0);
                expect(yield* read()).toMatchObject({
                  avatar: {
                    kind: "available",
                    avatar: null,
                    directUpload: true,
                  },
                });
                expect(yield* app.account(device)).toMatchObject({
                  avatar: { kind: "available", avatar: null },
                });
              })
            );
            expect([...sibling.assets.values()]).toEqual([shadow, other]);
            expect(sibling.destroyed).toEqual([]);
            expect(sibling.signed).toEqual([]);
            expect(sibling.uploaded).toEqual([]);
            await withFrontend(two, ({ routes, origin }) =>
              Effect.gen(function* () {
                if (web) yield* profileLinks(origin, routes.mcp);
                const app = secondCustomer.app(routes.app, origin);
                expect(yield* app.account(device)).toMatchObject({
                  avatar: {
                    kind: "available",
                    avatar: { version: other.version },
                  },
                });
              })
            );
          },
          enabled
        );
      },
      120_000
    );
    test.each(["withheld release", "missing media"] as const)(
      "keeps account reads available and refuses all photo changes with %s",
      async (obstacle) => {
        const withheld = obstacle === "withheld release";
        const { application, mediaFor } = installedMedia(backend, () =>
          makeRecordingCloudinary("avatars")
        );
        await withInstalledCustomers(
          withheld ? application : backend,
          async ({ one, two, firstCustomer, secondCustomer, withFrontend }) => {
            const presentation = withheld
              ? { kind: "hidden" }
              : { kind: "available", avatar: null };
            const error = withheld
              ? "CustomerFeatureUnavailable"
              : "CustomerServiceUnavailable";
            await withFrontend(one, ({ routes, origin }) =>
              Effect.gen(function* () {
                const browser = firstCustomer.web(routes);
                const { runCheckoutAction, loadInstalledPage } =
                  yield* Effect.promise(
                    () => import("./preview-checkout-page.test-utils")
                  );
                const { loadCustomerAccountPage } = yield* Effect.promise(
                  () => import("@/features/account/page-data.server")
                );
                const actions = yield* Effect.promise(
                  () => import("@/features/account/avatar-actions")
                );
                const account = yield* loadInstalledPage(
                  browser,
                  "en-US",
                  loadCustomerAccountPage
                );
                expect(account.kind).toBe("linked");
                if (account.kind !== "linked")
                  throw new Error("Missing linked customer account");
                expect(account.avatar).toEqual(
                  withheld
                    ? { kind: "hidden" }
                    : { kind: "available", avatar: null, directUpload: true }
                );
                for (const change of [
                  () =>
                    actions
                      .prepareCustomerAvatarUpload(undefined)
                      .then((r) => r.serverError),
                  () =>
                    actions
                      .removeCustomerAvatar(undefined)
                      .then((r) => r.serverError),
                ]) {
                  expect(
                    yield* runCheckoutAction(browser, "en-US", change)
                  ).toBeTruthy();
                }
                const app = firstCustomer.app(routes.app, origin);
                for (const device of ["native", "pwa"] as const) {
                  expect(yield* app.account(device)).toMatchObject({
                    kind: "linked",
                    avatar: presentation,
                  });
                  const file = yield* Effect.promise(tinyImage);
                  expect(
                    yield* Effect.flip(app.uploadAvatar(device, file))
                  ).toMatchObject({ _tag: error });
                  expect(
                    yield* Effect.flip(app.removeAvatar(device))
                  ).toMatchObject({ _tag: error });
                }
              })
            );
            await withFrontend(two, ({ routes, origin }) =>
              Effect.gen(function* () {
                const app = secondCustomer.app(routes.app, origin);
                expect(yield* app.account("native")).toMatchObject({
                  kind: "linked",
                  avatar: { kind: "available", avatar: null },
                });
              })
            );
            if (withheld) {
              const media = mediaFor(one.expected.deploymentId);
              expect(media.signed).toEqual([]);
              expect(media.uploaded).toEqual([]);
              expect(media.deletedPrefixes).toEqual([]);
              expect(media.destroyed).toEqual([]);
              expect(media.assets.size).toBe(0);
            }
          },
          withheld
            ? {
                website: profile,
                first: { account_avatars: false },
                second: profile,
              }
            : enabled
        );
      },
      120_000
    );
  }
);
