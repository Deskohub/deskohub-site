import "server-only";

import {
  type CloudinaryAsset,
  normalizeExpression,
  type SearchOptions,
  type UnnormalizedLogicalExpression,
} from "@deskohub/cloudinary";
import type { CnfExpression } from "@deskohub/cloudinary/expression";
import type { GalleryTagTerm } from "@deskohub/workspace-rpc/gallery";
import { cacheLife } from "next/cache";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { cloudinaryTags } from "@/shared/utils/cache-tags";
import { readGalleryImagesWithTransport } from "./gallery-transport.server";

/**
 * Gallery lists come from Cloudinary's CDN tag lists, which Cloudinary
 * regenerates at most once a minute. The Cloudinary webhook revalidates the
 * cache tags as soon as an asset changes, but a refetch inside that minute can
 * still read the previous list. A bounded revalidation period lets the next
 * background refresh pick up the regenerated list, so a tag change shows up
 * within about six minutes even when the webhook refresh raced the CDN. Tag
 * list requests spend no Admin API quota, so periodic refreshes are free of
 * rate-limit risk.
 */
const cloudinaryGalleryCacheLife = {
  stale: 300,
  revalidate: 300,
  expire: 86_400,
} as const;

const cloudinaryFailureCacheLife = {
  stale: 30,
  revalidate: 60,
  expire: 300,
} as const;

interface GetCloudinaryImagesOptions extends SearchOptions {
  tags: UnnormalizedLogicalExpression<GalleryTagTerm>;
}

const galleryLoad = "gallery.images.load";
const galleryLoadFailure = {
  code: "gallery.images.load_failed",
  fallback: (): readonly CloudinaryAsset[] => [],
};

// Tag lists cannot answer empty or negative-only groups: they need a
// positive tag to list from.
const isListable = (expression: CnfExpression<GalleryTagTerm>) =>
  expression.length > 0 &&
  expression.every((group) => group.some((tag) => !tag.startsWith("!")));

/**
 * The photos matching `tags`, or none when the gallery is unavailable.
 *
 * An installed preview reads its own API on every request. The shared cache
 * must not serve it: a hit answers before the transport can check the
 * installation, and Next.js runs a miss outside the request's async context.
 * A closed preview request stays out as well, so it shows no photos rather
 * than the website's.
 */
export async function getCloudinaryImages(
  options: GetCloudinaryImagesOptions
): Promise<readonly CloudinaryAsset[]> {
  if (currentPreviewFrontendRequest() === undefined) {
    return await sharedCloudinaryImages(options);
  }

  const { tags, ...search } = options;
  const expression = normalizeExpression(tags);
  if (!isListable(expression)) return [];
  return await readGalleryImagesWithTransport({
    expression,
    options: search,
  }).pipe(
    runWorkspaceEffectOrElse(galleryLoad, {
      failureCode: galleryLoadFailure.code,
      orElse: galleryLoadFailure.fallback,
    })
  );
}

async function sharedCloudinaryImages({
  tags,
  maxResults,
  sortBy,
  sortDirection,
}: GetCloudinaryImagesOptions): Promise<readonly CloudinaryAsset[]> {
  // Shared across server instances, so cold starts reuse the cached list
  // instead of refetching it from Cloudinary.
  "use cache: remote";
  const expression = normalizeExpression(tags);
  if (!isListable(expression)) {
    cacheLife(cloudinaryGalleryCacheLife);
    return [];
  }

  const galleryTags = [
    cloudinaryTags.all(),
    cloudinaryTags.search(tags, maxResults ?? 50),
  ];

  // A Cloudinary outage, a rejected tag list request, or a Workspace runtime
  // that cannot start must not fail the page: under Cache Components a
  // throwing "use cache" function fails the prerender even when the caller
  // catches it. Serve no photos and refresh soon. The expiry stays at the
  // 5-minute prerender threshold so callers without a Suspense boundary
  // remain part of the static shell instead of becoming dynamic holes.
  // The provider logs the lookup failure; the reader logs the served
  // fallback under a stable code.
  return await readSharedSnapshot(
    galleryLoad,
    readGalleryImagesWithTransport({
      expression,
      options: { maxResults, sortBy, sortDirection },
    }),
    {
      complete: { lifetime: cloudinaryGalleryCacheLife, tags: galleryTags },
      failure: {
        failureCode: galleryLoadFailure.code,
        fallback: galleryLoadFailure.fallback,
        lifetime: cloudinaryFailureCacheLife,
        tags: galleryTags,
      },
    }
  );
}
