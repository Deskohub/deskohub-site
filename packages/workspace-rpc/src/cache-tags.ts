import { Schema } from "effect";

export const workspaceCacheTags = {
  tables: "workspace-availability-tables",
  reservations: "workspace-availability-reservations",
  calendar: "workspace-availability-calendar",
  reservationRecords: "workspace-reservation-records",
  calendarDiscounts: "workspace-calendar-discounts",
  cloudinary: "workspace-cdn:all",
} as const;

const cloudinaryTag = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(
    /^workspace-cdn:(?:img:[^\r\n]+|search(?::tags:[0-9a-z]{1,7})?(?::limit:[1-9][0-9]*)?)$/u
  )
);

export const WorkspaceCacheTag = Schema.Union([
  Schema.Literals(Object.values(workspaceCacheTags)),
  cloudinaryTag,
]).pipe(Schema.brand("WorkspaceCacheTag"));
export type WorkspaceCacheTag = typeof WorkspaceCacheTag.Type;

export const WorkspaceCacheTagBatch = Schema.NonEmptyArray(
  WorkspaceCacheTag
).check(Schema.isMaxLength(128), Schema.isUnique());

export const CacheInvalidationRequest = Schema.Struct({
  tags: WorkspaceCacheTagBatch,
});

export const workspaceCacheTag = Schema.decodeUnknownSync(WorkspaceCacheTag);

export const cloudinaryImageTag = (publicId: string) =>
  workspaceCacheTag(`workspace-cdn:img:${publicId}`);

export const cloudinarySearchTag = (tagHash?: string, limit?: number) =>
  workspaceCacheTag(
    `workspace-cdn:search${tagHash === undefined ? "" : `:tags:${tagHash}`}${limit === undefined ? "" : `:limit:${limit}`}`
  );

export const Mutation = <T extends Schema.Constraint>(result: T) =>
  Schema.Struct({ result, invalidated: Schema.Array(WorkspaceCacheTag) });
