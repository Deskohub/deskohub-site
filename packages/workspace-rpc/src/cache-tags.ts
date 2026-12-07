import { createStableHash } from "@deskohub/cache-tag-hash";
import { Schema } from "effect";

export const workspaceCacheTags = {
  tables: "workspace-availability-tables",
  reservations: "workspace-availability-reservations",
  calendar: "workspace-availability-calendar",
  reservationRecords: "workspace-reservation-records",
  calendarDiscounts: "workspace-calendar-discounts",
  cloudinary: "workspace-cdn:all",
} as const;

const utf8 = new TextEncoder();

const staticTags = new Set<string>(Object.values(workspaceCacheTags));
const cloudinaryTag =
  /^workspace-cdn:(?:img:[^\p{Cc}\p{Cs}]+|search(?::tags:[0-9a-z]{1,7})?(?::limit:[1-9][0-9]*)?)$/u;

export const WorkspaceCacheTag = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.makeFilter(
    (tag: string) =>
      staticTags.has(tag) ||
      cloudinaryTag.test(tag) ||
      "Unknown Workspace cache tag"
  ),
  Schema.makeFilter(
    (tag: string) =>
      utf8.encode(JSON.stringify(tag)).byteLength <= 512 ||
      "Cache tag exceeds its JSON byte budget"
  )
).pipe(Schema.brand("WorkspaceCacheTag"));
export type WorkspaceCacheTag = typeof WorkspaceCacheTag.Type;

export const WorkspaceCacheTagBatch = Schema.NonEmptyArray(
  WorkspaceCacheTag
).check(Schema.isMaxLength(128), Schema.isUnique());

/** A site-relative pathname for `revalidatePath`, such as `/en-US/faq`. */
const WorkspaceCachePath = Schema.String.check(
  Schema.isMaxLength(1024),
  Schema.makeFilter(
    (path: string) =>
      /^\/(?!\/)[^\p{Cc}\p{Cs}\s?#\\]*$/u.test(path) ||
      "Cache path must be a site-relative pathname"
  )
);

const WorkspaceCachePathBatch = Schema.NonEmptyArray(WorkspaceCachePath).check(
  Schema.isMaxLength(64),
  Schema.isUnique()
);

/** Tags to expire and paths to revalidate; a request carries at least one. */
export const CacheInvalidationRequest = Schema.Struct({
  tags: Schema.optionalKey(WorkspaceCacheTagBatch),
  paths: Schema.optionalKey(WorkspaceCachePathBatch),
}).check(
  Schema.makeFilter(
    (request) =>
      request.tags !== undefined ||
      request.paths !== undefined ||
      "Cache invalidation request needs tags or paths"
  )
);

export const workspaceCacheTag = Schema.decodeUnknownSync(WorkspaceCacheTag);

export const cloudinaryImageTag = (publicId: string) =>
  workspaceCacheTag(`workspace-cdn:img:${publicId}`);

export const cloudinarySearchTag = <Tags>(tags?: Tags, limit?: number) =>
  workspaceCacheTag(
    `workspace-cdn:search${tags ? `:tags:${createStableHash(tags)}` : ""}${limit ? `:limit:${limit}` : ""}`
  );

export const Mutation = <T extends Schema.Constraint>(result: T) =>
  Schema.Struct({ result, invalidated: Schema.Array(WorkspaceCacheTag) });
