import { createStableHash } from "@deskohub/cache-tag-hash";
import type { CloudinaryPublicId } from "./schema";

export { createStableHash };

export function createCloudinaryCacheTags({
  namespace,
}: {
  namespace: string;
}) {
  return {
    all: () => `${namespace}:all`,
    image: (publicId: CloudinaryPublicId) => `${namespace}:img:${publicId}`,
    search: <Tags>(tags?: Tags, maxResults?: number) => {
      const parts = [`${namespace}:search`];

      if (tags) {
        parts.push(`tags:${createStableHash(tags)}`);
      }

      if (maxResults) {
        parts.push(`limit:${maxResults}`);
      }

      return parts.join(":");
    },
    getTags: (publicId?: CloudinaryPublicId) => {
      const tags = [`${namespace}:all`];

      if (publicId) {
        tags.push(`${namespace}:img:${publicId}`);
      }

      return tags;
    },
  };
}
