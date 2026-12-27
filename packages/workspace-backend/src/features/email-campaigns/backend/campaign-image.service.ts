import { CloudinaryPublicIdSchema } from "@deskohub/cloudinary";
import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import { nameChangedRecord } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  campaignImageFolder,
  campaignImageMaxWidth,
} from "@deskohub/workspace-domain/features/email-campaigns/campaign-image-storage";
import { Context, Effect, Layer, Schema } from "effect";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";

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
          Effect.tap(({ publicId }) => nameChangedRecord(publicId)),
          Effect.withSpan("CampaignImageService.authorizeUpload")
        );

        return { authorizeUpload } satisfies ICampaignImageService;
      })
    );

  /**
   * Uploads go to the folder of the deployment stage in configuration. A stage
   * no environment reads images from fails, so no image lands there.
   */
  static FromConfig = Layer.unwrap(
    Effect.map(deploymentStageConfig, (stage) => this.layerFor(stage))
  );
}
