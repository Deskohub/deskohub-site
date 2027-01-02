import { Context, Effect } from "effect";
import {
  CustomerAvatarRejectedError,
  type CustomerAvatarRejectionReason,
  customerAvatarOutputMaxDimension,
} from "./customer-avatar-storage";

/**
 * Avatar input policy (see docs/customer-account-avatars.md): the raw upload
 * is at most 2 MiB of JPEG, PNG or WebP, as the customer API contract states
 * (`customerAvatarMaxUploadBytes` and `customerAvatarMediaTypes` in
 * `@deskohub/workspace-customer-api`), and the normalized output is WebP
 * bounded to 512x512.
 *
 * Pixel-bomb cap: an input whose decoded dimensions exceed this bound is
 * rejected before any pixel data is decoded into memory.
 */
const customerAvatarMaxInputDimension = 10_000;

/**
 * Sharp is a native module that loads on the first upload, never at import,
 * so a host without it, such as the bundled Workspace API image, still
 * starts. A host that cannot load it fails the upload as a defect. A host
 * whose bundle can't resolve it beside itself supplies its own.
 */
export const AvatarImageLibrary = Context.Reference(
  "@deskohub/workspace-backend/AvatarImageLibrary",
  { defaultValue: () => Effect.promise(() => import("sharp")) }
);

const loadSharp = Effect.flatMap(AvatarImageLibrary, (load) => load).pipe(
  Effect.map((module) => module.default)
);

const allowedSharpFormats = new Set(["jpeg", "png", "webp"]);

const rejected = (reason: CustomerAvatarRejectionReason) =>
  Effect.fail(new CustomerAvatarRejectedError({ reason }));

const inputDimensionsTooLarge = (width: number, height: number) =>
  width > customerAvatarMaxInputDimension ||
  height > customerAvatarMaxInputDimension;

/**
 * Decodes the raw upload far enough to verify it is a genuinely decodable
 * JPEG, PNG, or WebP image within the pixel-bomb cap, then re-encodes it as
 * the normalized WebP avatar: at most 512x512, the customer's aspect ratio,
 * with all metadata stripped. The normalized bytes, never the customer's
 * original upload, are what reach storage.
 */
export const normalizeCustomerAvatar = (
  bytes: Uint8Array
): Effect.Effect<Uint8Array, CustomerAvatarRejectedError> =>
  Effect.gen(function* () {
    const sharp = yield* loadSharp;
    const probed = yield* Effect.tryPromise({
      try: () =>
        sharp(bytes, {
          failOn: "error",
          limitInputPixels:
            customerAvatarMaxInputDimension * customerAvatarMaxInputDimension,
        }).metadata(),
      catch: () =>
        new CustomerAvatarRejectedError({ reason: "undecodable-image" }),
    });

    if (!probed.format || !allowedSharpFormats.has(probed.format)) {
      return yield* rejected("unsupported-format");
    }

    if (!probed.width || !probed.height) {
      return yield* rejected("undecodable-image");
    }

    if (inputDimensionsTooLarge(probed.width, probed.height)) {
      return yield* rejected("image-dimensions-too-large");
    }

    return yield* Effect.tryPromise({
      try: async () => {
        const output = await sharp(bytes, {
          failOn: "error",
          limitInputPixels:
            customerAvatarMaxInputDimension * customerAvatarMaxInputDimension,
        })
          .rotate()
          .resize(
            customerAvatarOutputMaxDimension,
            customerAvatarOutputMaxDimension,
            {
              fit: "inside",
              withoutEnlargement: true,
            }
          )
          .webp()
          .toBuffer();
        return new Uint8Array(output);
      },
      catch: () =>
        new CustomerAvatarRejectedError({ reason: "undecodable-image" }),
    });
  });
