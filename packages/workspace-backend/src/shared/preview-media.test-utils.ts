import {
  type CloudinaryAsset,
  type CloudinaryPublicId,
  CloudinaryPublicIdSchema,
  CloudinarySearchError,
} from "@deskohub/cloudinary";
import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import { Effect, Layer, Schema } from "effect";

/** One synthetic media store per installation, including staged uploads. */
export const makeRecordingCloudinary = (
  mode: "cleanup" | "avatars" = "cleanup",
  label = "synthetic"
) => {
  const assets = new Map<string, CloudinaryAsset>();
  const destroyed: CloudinaryPublicId[] = [];
  const deletedPrefixes: string[] = [];
  const uploaded: Uint8Array[] = [];
  const operations: string[] = [];
  const signed: string[] = [];
  let version = 0;
  const unexpected = () =>
    Effect.die(new Error("Unexpected gallery operation during avatar change"));
  const delivery = (id: string) => ({
    secure_url: `https://res.cloudinary.invalid/${label}/image/upload/${id}.webp`,
    url: `http://res.cloudinary.invalid/${label}/image/upload/${id}.webp`,
  });
  const stage = (id: string, revision = version + 1) => {
    version = Math.max(version, revision);
    const asset: CloudinaryAsset = {
      public_id: Schema.decodeSync(CloudinaryPublicIdSchema)(id),
      ...delivery(id),
      asset_id: crypto.randomUUID(),
      width: 16,
      height: 16,
      format: "webp",
      resource_type: "image",
      version: revision,
      created_at: "2026-01-01T00:00:00Z",
    };
    assets.set(id, asset);
    return asset;
  };
  const avatars: CloudinaryService["Service"] = {
    getByPublicId: (id) => {
      operations.push(`get:${label}:${id}`);
      const asset = assets.get(id);
      return asset
        ? Effect.succeed(asset)
        : Effect.fail(
            new CloudinarySearchError({
              message: "Synthetic image missing",
              expression: "public_id",
              httpCode: 404,
            })
          );
    },
    listFolderAssets: (folder) =>
      Effect.succeed(
        [...assets.values()].filter((item) =>
          item.public_id.startsWith(`${folder}/`)
        )
      ),
    searchByFolder: unexpected,
    searchAll: unexpected,
    searchByExpression: unexpected,
    listTaggedAssets: unexpected,
    uploadImage: ({ bytes, folder, publicId }) =>
      Effect.sync(() => {
        uploaded.push(bytes);
        return stage(`${folder}/${publicId}`);
      }),
    signImageUpload: ({
      folder,
      publicId,
      transformation,
      allowedFormats,
      fallbackFormat,
    }) =>
      Effect.sync(() => {
        operations.push(`sign:${label}:${folder}/${publicId}`);
        signed.push(`${folder}/${publicId}`);
        return {
          url: `https://cloudinary.invalid/${label}/image/upload`,
          fields: {
            folder,
            public_id: publicId,
            transformation,
            format: fallbackFormat,
            allowed_formats: allowedFormats.join(","),
          },
        };
      }),
    renameAsset: (from, to, options) =>
      Effect.sync(() => {
        operations.push(`rename:${label}:${from}->${to}`);
        const original = assets.get(from);
        if (!original || (!options?.overwrite && assets.has(to))) {
          throw new Error("Unexpected avatar promotion");
        }
        const promoted = {
          ...original,
          ...delivery(to),
          public_id: to,
          version: ++version,
        };
        assets.delete(from);
        assets.set(to, promoted);
        return promoted;
      }),
    destroyAsset: (publicId) =>
      Effect.sync(() => {
        operations.push(`destroy:${label}:${publicId}`);
        destroyed.push(publicId);
        return assets.delete(publicId)
          ? ("destroyed" as const)
          : ("not-found" as const);
      }),
    deleteResourcesByPublicIdPrefix: (prefix) =>
      Effect.sync(() => {
        operations.push(`delete-prefix:${label}:${prefix}`);
        deletedPrefixes.push(prefix);
        for (const id of assets.keys()) {
          if (id.startsWith(prefix)) assets.delete(id);
        }
      }),
  };
  const layer = Layer.succeed(
    CloudinaryService,
    mode === "avatars"
      ? avatars
      : {
          ...avatars,
          getByPublicId: unexpected,
          listFolderAssets: unexpected,
          uploadImage: unexpected,
          signImageUpload: unexpected,
          renameAsset: unexpected,
        }
  );
  return {
    assets,
    stage,
    destroyed,
    deletedPrefixes,
    signed,
    uploaded,
    operations,
    layer,
    service: avatars,
  };
};
