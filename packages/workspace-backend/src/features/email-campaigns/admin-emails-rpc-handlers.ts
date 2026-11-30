import {
  AdminEmailImageUploadUnavailable,
  AdminEmailsRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { WorkspaceCloudinaryFromConfig } from "../../shared/cloudinary";
import { RequireAdministratorLive } from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { CampaignImageService } from "./backend/campaign-image.service";

/** The handlers with each call scoped to the image service it provides. */
const handlersWith = <Provided = never>(
  withImages: <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<
    A,
    E | AdminEmailImageUploadUnavailable,
    Exclude<R, CampaignImageService> | Provided
  >
) =>
  AdminEmailsRpcs.toLayer(
    AdminEmailsRpcs.of({
      "AdminEmails.authorizeImageUpload": () =>
        withImages(
          CampaignImageService.use((images) => images.authorizeUpload)
        ).pipe(Effect.withSpan("AdminEmails.authorizeImageUpload")),
    })
  );

/** The handlers over the image service already in context. */
export const AdminEmailsRpcHandlersOver = Layer.unwrap(
  Effect.map(CampaignImageService, (images) =>
    handlersWith((effect) =>
      Effect.provideService(effect, CampaignImageService, images)
    )
  )
);

/**
 * Cloudinary and the stage are read per call, so a container without them,
 * such as the sandbox, refuses this RPC as unavailable instead of stopping
 * the whole Workspace API at startup.
 */
const imagesLive = CampaignImageService.FromConfig.pipe(
  Layer.provide(WorkspaceCloudinaryFromConfig)
);

/**
 * The email administration handlers and the administrator gate they run
 * behind, which reads the grant from the database on every call.
 */
export const AdminEmailsRpcHandlers = Layer.merge(
  handlersWith<Layer.Services<typeof imagesLive>>((effect) =>
    effect.pipe(
      Effect.provide(imagesLive),
      Effect.catchCause(() =>
        Effect.fail(new AdminEmailImageUploadUnavailable())
      )
    )
  ),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
