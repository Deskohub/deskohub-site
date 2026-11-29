import { createCloudinaryCacheTags } from "@deskohub/cloudinary";
import {
  cloudinarySearchTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";

export const cloudinaryTags = {
  ...createCloudinaryCacheTags({ namespace: "workspace-cdn" }),
  search: cloudinarySearchTag,
};

/** Shared snapshots behind advisory reservation availability. */
export const availabilityTags = {
  tables: workspaceCacheTags.tables,
  reservations: workspaceCacheTags.reservations,
  calendar: workspaceCacheTags.calendar,
} as const;

/** Shared snapshots of the reservation details customers see. */
export const reservationRecordTags = {
  records: workspaceCacheTags.reservationRecords,
} as const;
