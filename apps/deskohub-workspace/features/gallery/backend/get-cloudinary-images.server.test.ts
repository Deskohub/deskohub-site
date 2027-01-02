import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  type CloudinaryAsset,
  CloudinaryAssetSchema,
} from "@deskohub/cloudinary";
import { WorkspaceRpcSerialization } from "@deskohub/workspace-rpc";
import {
  type GalleryImagesRequest,
  GalleryRpcs,
  GalleryUnavailable,
} from "@deskohub/workspace-rpc/gallery";
import { Effect, Layer, Schema } from "effect";
import { RpcServer } from "effect/rpc";
import { makeGate } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { previewCallerLayer } from "@/shared/rpc/preview-frontend-startup.test-utils";
import {
  publicApiPreviews,
  runInInstalledPreview,
  runInStalePreviewContinuation,
} from "@/shared/rpc/preview-public-inventory.test-utils";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";
import { cloudinaryTags } from "@/shared/utils/cache-tags";

type GalleryRequest = typeof GalleryImagesRequest.Type;

const photo = (id: string): CloudinaryAsset =>
  Schema.decodeSync(CloudinaryAssetSchema)({
    public_id: id,
    secure_url: `https://media.example.test/${id}.jpg`,
    url: `http://media.example.test/${id}.jpg`,
    width: 1600,
    height: 1200,
    format: "jpg",
    resource_type: "image",
    created_at: "2026-01-01T00:00:00Z",
    context: { custom: { alt: `${id} alt`, "alt-cs-CZ": `${id} popis` } },
  });

const websitePhotos = [photo("website-two"), photo("website-one")];
let websiteFails = false;
const readWebsiteGallery = mock((_request: GalleryRequest) =>
  websiteFails
    ? Effect.fail(new GalleryUnavailable())
    : Effect.succeed(websitePhotos)
);
mock.module(
  "@deskohub/workspace-backend/features/gallery/gallery-images",
  () => ({ readGalleryImages: readWebsiteGallery })
);
const nextCache = recordNextCache();
mock.module("next/cache", () => nextCache.module);
const { getCloudinaryImages } = await import("./get-cloudinary-images.server");

const galleryLife = { stale: 300, revalidate: 300, expire: 86_400 };
const failureLife = { stale: 30, revalidate: 60, expire: 300 };
const unlistableTags = [
  { tags: [] },
  { tags: ["!gallery"] },
  { tags: ["gallery", ["!workspace"]] },
] as const;

beforeEach(() => {
  websiteFails = false;
  readWebsiteGallery.mockClear();
  nextCache.clear();
});

describe("the website's shared gallery", () => {
  test("shares the ordered photos of a normalized search under its tags", async () => {
    const tags = [["workspace", "!ttrpg-room"], "gallery"] as const;

    await expect(
      getCloudinaryImages({
        tags,
        maxResults: 7,
        sortBy: "public_id",
        sortDirection: "desc",
      })
    ).resolves.toEqual(websitePhotos);

    expect(readWebsiteGallery.mock.calls).toEqual([
      [
        {
          expression: [["!ttrpg-room", "workspace"], ["gallery"]],
          options: {
            maxResults: 7,
            sortBy: "public_id",
            sortDirection: "desc",
          },
        },
      ],
    ]);
    expect(nextCache.calls).toEqual([
      { cacheLife: galleryLife },
      { cacheTag: [cloudinaryTags.all(), cloudinaryTags.search(tags, 7)] },
    ]);
  });

  test("shares no photos briefly when the gallery is unavailable", async () => {
    websiteFails = true;

    await expect(getCloudinaryImages({ tags: "gallery" })).resolves.toEqual([]);

    expect(nextCache.calls).toEqual([
      { cacheLife: failureLife },
      {
        cacheTag: [cloudinaryTags.all(), cloudinaryTags.search("gallery", 50)],
      },
    ]);
  });

  test.each(unlistableTags)(
    "shares no photos for $tags without a lookup",
    async ({ tags }) => {
      await expect(getCloudinaryImages({ tags })).resolves.toEqual([]);

      expect(readWebsiteGallery).not.toHaveBeenCalled();
      expect(nextCache.calls).toEqual([{ cacheLife: galleryLife }]);
    }
  );
});

describe("an installed preview's gallery", () => {
  const open = publicApiPreviews();
  const openGallery = async (
    target: typeof own,
    answer: () => Effect.Effect<readonly CloudinaryAsset[], GalleryUnavailable>
  ) => {
    const requests: GalleryRequest[] = [];
    const preview = await open(target, (path) =>
      RpcServer.layerHttp({
        group: GalleryRpcs,
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            previewCallerLayer,
            GalleryRpcs.toLayer({
              "Gallery.images": (request) => {
                requests.push(request);
                return answer();
              },
            }),
            WorkspaceRpcSerialization
          )
        )
      )
    );
    return { ...preview, requests };
  };
  type Preview = Awaited<ReturnType<typeof openGallery>>;
  const loadGallery = () =>
    getCloudinaryImages({ tags: ["gallery"], maxResults: 80 });
  const load = (preview: Preview, run = loadGallery) =>
    runInInstalledPreview(preview, "/en-US/gallery", run);
  const expectNothingShared = () => {
    expect(readWebsiteGallery).not.toHaveBeenCalled();
    expect(nextCache.calls).toEqual([]);
  };

  test("keeps the photos of concurrent previews and the website apart", async () => {
    const alpha = [photo("alpha-two"), photo("alpha-one")];
    const beta = [photo("beta")];
    let alphaPhotos = alpha;
    const bothArrived = makeGate();
    const a = await openGallery(own, () => Effect.succeed(alphaPhotos));
    const b = await openGallery(sibling, () => Effect.succeed(beta));
    await expect(loadGallery()).resolves.toEqual(websitePhotos);
    readWebsiteGallery.mockClear();
    nextCache.clear();

    const loadTogether = async () => {
      await bothArrived();
      return await loadGallery();
    };
    expect(
      await Promise.all([load(a, loadTogether), load(b, loadTogether)])
    ).toEqual([alpha, beta]);

    alphaPhotos = [photo("alpha-new")];
    expect(await load(a)).toEqual(alphaPhotos);
    expect(a.requests).toHaveLength(2);
    expect(b.requests).toHaveLength(1);
    expectNothingShared();

    await expect(loadGallery()).resolves.toEqual(websitePhotos);
    expect(nextCache.calls).toContainEqual({ cacheLife: galleryLife });
  });

  test("asks its own API for the same normalized search", async () => {
    const preview = await openGallery(own, () => Effect.succeed([]));

    await load(preview, () =>
      getCloudinaryImages({
        tags: [["workspace", "!ttrpg-room"], "gallery"],
        maxResults: 7,
        sortBy: "public_id",
        sortDirection: "asc",
      })
    );

    expect(preview.requests).toEqual([
      {
        expression: [["!ttrpg-room", "workspace"], ["gallery"]],
        options: { maxResults: 7, sortBy: "public_id", sortDirection: "asc" },
      },
    ]);
    expectNothingShared();
  });

  test.each(unlistableTags)(
    "shows no photos for $tags without a lookup",
    async ({ tags }) => {
      const preview = await openGallery(own, () =>
        Effect.succeed([photo("unexpected")])
      );

      expect(await load(preview, () => getCloudinaryImages({ tags }))).toEqual(
        []
      );

      expect(preview.requests).toEqual([]);
      expectNothingShared();
    }
  );

  test("shows no photos, never the website's, while its API fails and recovers at once", async () => {
    const recovered = [photo("recovered")];
    let available = false;
    const preview = await openGallery(own, () =>
      available
        ? Effect.succeed(recovered)
        : Effect.fail(new GalleryUnavailable())
    );

    expect(await load(preview)).toEqual([]);
    available = true;
    expect(await load(preview)).toEqual(recovered);
    expectNothingShared();
  });

  test("shows no photos to work that outlives its request or its preview", async () => {
    const preview = await openGallery(own, () =>
      Effect.succeed([photo("unexpected")])
    );

    expect(
      await runInStalePreviewContinuation(
        preview,
        "/en-US/gallery",
        loadGallery
      )
    ).toEqual([]);
    await load(preview, async () => {
      await preview.close();
      const photos = await loadGallery();
      expect(photos).toEqual([]);
      return photos;
    });

    expect(preview.requests).toEqual([]);
    expectNothingShared();
  });
});
