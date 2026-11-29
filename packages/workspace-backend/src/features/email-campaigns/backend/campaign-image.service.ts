import { CloudinaryPublicIdSchema } from "@deskohub/cloudinary";
import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import {
  campaignImageFolder,
  campaignImageMaxWidth,
} from "@deskohub/workspace-domain/features/email-campaigns/campaign-image-storage";
import { Config, Context, Effect, Layer, Schema } from "effect";

/**
 * What Cloudinary does to a body image before it stores it, keeping only the
 * result: it narrows the picture to `campaignImageMaxWidth`, turns it upright
 * as its EXIF orientation says, strips its metadata (camera details and GPS
 * position; the colour profile stays), and recompresses it at quality 85.
 * `fl_lossy` stores a PNG without an alpha channel as a JPEG, usually far
 * smaller, and recompresses GIF frames, keeping an animation.
 */
export const campaignImageTransformation = `c_limit,fl_force_strip.lossy,q_85,w_${campaignImageMaxWidth}`;

/**
 * Formats every email client shows, stored as they are. An image in any other
 * format, such as WebP or HEIC, becomes a PNG, which `fl_lossy` turns into a
 * JPEG when it has no alpha channel.
 */
const campaignImageFormats = ["gif", "jpg", "png"];
const campaignImageFallbackFormat = "png";

/**
 * Lets the admin's browser upload one body image straight to Cloudinary,
 * which stores it as `publicId`. The signature covers the folder, the public
 * ID and the transformation, so the browser can't change them.
 */
export interface CampaignImageUploadAuthorization {
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly publicId: string;
}

interface ICampaignImageService {
  /** Authorizes the upload of one body image under a fresh public ID. */
  readonly authorizeUpload: Effect.Effect<CampaignImageUploadAuthorization>;
}

/**
 * The stage whose folder campaign images go to: `WORKSPACE_DEPLOYMENT_STAGE`
 * where the host sets it, such as a Cloud Run revision, else Vercel's
 * `VERCEL_ENV`. Any other stage, such as the sandbox, fails, so no image
 * lands in a folder no environment reads.
 */
export const campaignImageStage = Effect.gen(function* () {
  const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  );
  const vercelStage = yield* Config.String("VERCEL_ENV").pipe(
    Config.withDefault("")
  );
  return yield* Schema.decodeUnknownEffect(
    Schema.Literals(["production", "preview", "development"])
  )(stage || vercelStage);
});

/** Campaign body images in the Deskohub Cloudinary account. */
export class CampaignImageService extends Context.Service<
  CampaignImageService,
  ICampaignImageService
>()("@deskohub/workspace-backend/email-campaigns/CampaignImageService") {
  /** Uploads go to the folder of the stage `environment`. */
  static layerFor = (environment: string) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const cloudinary = yield* CloudinaryService;
        const folder = campaignImageFolder(environment);

        const authorizeUpload = Effect.Do.pipe(
          // A UUID is never empty, so it is always a public ID.
          Effect.bind("publicId", () =>
            Schema.decodeEffect(CloudinaryPublicIdSchema)(
              crypto.randomUUID()
            ).pipe(Effect.orDie)
          ),
          Effect.bind("upload", ({ publicId }) =>
            cloudinary.signImageUpload({
              publicId,
              folder,
              transformation: campaignImageTransformation,
              allowedFormats: campaignImageFormats,
              fallbackFormat: campaignImageFallbackFormat,
            })
          ),
          Effect.map(({ publicId, upload }) => ({
            ...upload,
            publicId: `${folder}/${publicId}`,
          })),
          Effect.withSpan("CampaignImageService.authorizeUpload")
        );

        return { authorizeUpload } satisfies ICampaignImageService;
      })
    );

  /** Uploads go to the folder of the deployment stage in configuration. */
  static FromConfig = Layer.unwrap(
    Effect.map(campaignImageStage, (stage) => this.layerFor(stage))
  );
}
