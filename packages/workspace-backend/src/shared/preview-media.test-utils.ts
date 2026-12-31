import type { CloudinaryPublicId } from "@deskohub/cloudinary";
import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import { Effect, Layer } from "effect";

/** A separate media account for each installation. Only cleanup is expected. */
export const makeRecordingCloudinary = () => {
  const assets = new Set<string>();
  const destroyed: CloudinaryPublicId[] = [];
  const deletedPrefixes: string[] = [];
  const unexpected = () =>
    Effect.die(new Error("Unexpected media operation during account deletion"));
  const layer = Layer.succeed(CloudinaryService, {
    getByPublicId: unexpected,
    searchByFolder: unexpected,
    listFolderAssets: unexpected,
    searchAll: unexpected,
    searchByExpression: unexpected,
    listTaggedAssets: unexpected,
    uploadImage: unexpected,
    signImageUpload: unexpected,
    renameAsset: unexpected,
    destroyAsset: (publicId) =>
      Effect.sync(() => {
        destroyed.push(publicId);
        return assets.delete(publicId)
          ? ("destroyed" as const)
          : ("not-found" as const);
      }),
    deleteResourcesByPublicIdPrefix: (prefix) =>
      Effect.sync(() => {
        deletedPrefixes.push(prefix);
        for (const id of assets) {
          if (id.startsWith(prefix)) assets.delete(id);
        }
      }),
  });
  return { assets, destroyed, deletedPrefixes, layer };
};
