import { describe, expect, spyOn, test } from "bun:test";
import type { CnfExpression } from "@deskohub/cloudinary/expression";
import * as booking from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { makeRecordingCloudinary } from "@deskohub/workspace-backend/shared/preview-media.test-utils";
import { Effect } from "effect";
import {
  installedMedia,
  withInstalledCustomers,
} from "./preview-customer-pair.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";

const venueMedia = () => {
  const media = makeRecordingCloudinary("avatars");
  spyOn(media.service, "listTaggedAssets").mockImplementation((tags, options) =>
    Effect.sync(() => {
      expect<CnfExpression<string>>(tags).toEqual([["gallery"]]);
      expect(options?.maxResults).toBe(80);
      media.operations.push("gallery");
      return [...media.assets.values()];
    })
  );
  return media;
};

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Public photos on installed previews",
  () => {
    test("the same album and image ID show each site's own photos without sharing a cache entry", async () => {
      const { application, mediaFor } = installedMedia(booking, venueMedia);
      await withInstalledCustomers(
        application,
        async ({ one, two, withFrontend, cacheCalls }) => {
          const { loadInstalledPage } = await import(
            "./preview-checkout-page.test-utils"
          );
          const { default: GalleryPage } = await import(
            "@/app/[locale]/(site)/(full-header)/gallery/page"
          );
          const front = mediaFor(one.expected.deploymentId);
          const back = mediaFor(two.expected.deploymentId);
          const id = "venue/gallery/shared";
          const publish = (store: typeof front, caption: string) => {
            const image = store.stage(id);
            store.assets.set(image.public_id, {
              ...image,
              tags: ["gallery"],
              context: { custom: { "caption-en-US": caption } },
            });
          };
          publish(front, "Front room");
          publish(back, "Back room");
          const visit = (routes: PreviewRoutes, caption: string) =>
            Effect.gen(function* () {
              const album = yield* loadInstalledPage(
                routes.web(""),
                "en-US",
                async () => {
                  const boundary = (await GalleryPage()).props.children;
                  const photos = boundary.props.children.props.children;
                  return await photos.type(photos.props);
                }
              );
              expect(album.props.photos).toMatchObject([
                { publicId: id, caption, alt: caption },
              ]);
            });
          const before = cacheCalls.length;
          await withFrontend(one, ({ routes }) =>
            Effect.gen(function* () {
              yield* visit(routes, "Front room");
              yield* Effect.promise(() =>
                withFrontend(two, (other) => visit(other.routes, "Back room"))
              );
              publish(front, "Updated front room");
              yield* visit(routes, "Updated front room");
            })
          );
          expect(front.operations).toEqual(["gallery", "gallery"]);
          expect(back.operations).toEqual(["gallery"]);
          expect(cacheCalls).toHaveLength(before);
        }
      );
    }, 120_000);
  }
);
