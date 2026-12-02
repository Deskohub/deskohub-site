import { EmailId } from "@deskohub/workspace-admin-api";
import {
  AdminEmailImageUploadUnavailable,
  AdminEmailNotFound,
  AdminEmailPublicationInvalid,
  AdminEmailsRpcs,
  AdminEmailsUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { WorkspaceCloudinaryFromConfig } from "../../shared/cloudinary";
import { RequireAdministratorLive } from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import {
  EmailLibrary,
  emailDraftFromJson,
  emailDraftToJson,
} from "../emails/backend/email-library";
import { CampaignImageService } from "./backend/campaign-image.service";

/** Any failure the library can't name, and any defect, answers as unavailable. */
const orUnavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(() => new AdminEmailsUnavailable()),
    Effect.catchDefect(() => Effect.fail(new AdminEmailsUnavailable()))
  );

/**
 * Library writes expire pages by path on the website, not by cache tag, so
 * they invalidate no tags.
 */
const mutation = <A>(result: A) => ({ result, invalidated: [] });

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
      "AdminEmails.listLibrary": () =>
        EmailLibrary.use((library) => library.list()).pipe(
          orUnavailable,
          Effect.withSpan("AdminEmails.listLibrary")
        ),
      "AdminEmails.getReusableEmail": Effect.fn("AdminEmails.getReusableEmail")(
        function* ({ emailId, locale }) {
          const library = yield* EmailLibrary;
          const found = yield* library.read(EmailId.make(emailId), locale);
          if (Option.isNone(found)) return { kind: "missing" as const };
          const { imageCloudName, ...email } = found.value;
          const draft = yield* emailDraftToJson(email.draft);
          return {
            kind: "found" as const,
            email: {
              ...email,
              draft,
              ...(imageCloudName !== undefined && { imageCloudName }),
            },
          };
        },
        orUnavailable
      ),
      "AdminEmails.createReusableEmail": ({ title }) =>
        EmailLibrary.use((library) => library.create(title)).pipe(
          Effect.map(mutation),
          orUnavailable,
          Effect.withSpan("AdminEmails.createReusableEmail")
        ),
      "AdminEmails.writeReusableEmail": ({ emailId, draft, publish }) =>
        emailDraftFromJson(draft).pipe(
          Effect.flatMap((decoded) =>
            EmailLibrary.use((library) =>
              library.write({
                emailId: EmailId.make(emailId),
                draft: decoded,
                publish,
              })
            )
          ),
          Effect.map(mutation),
          Effect.catchTags({
            EmailNotFound: () => Effect.fail(new AdminEmailNotFound()),
            EmailPublicationInvalid: () =>
              Effect.fail(new AdminEmailPublicationInvalid()),
            EmailImageNotAllowed: () =>
              Effect.fail(new AdminEmailPublicationInvalid()),
          }),
          Effect.catchIf(
            (error) =>
              !(
                error instanceof AdminEmailNotFound ||
                error instanceof AdminEmailPublicationInvalid
              ),
            () => Effect.fail(new AdminEmailsUnavailable())
          ),
          Effect.catchDefect(() => Effect.fail(new AdminEmailsUnavailable())),
          Effect.withSpan("AdminEmails.writeReusableEmail")
        ),
      "AdminEmails.previewDraft": ({ draft, locale, values, omittedFields }) =>
        emailDraftFromJson(draft).pipe(
          Effect.flatMap((decoded) =>
            EmailLibrary.use((library) =>
              library.preview({
                draft: decoded,
                locale,
                ...(values && { values }),
                ...(omittedFields && { omittedFields }),
              })
            )
          ),
          orUnavailable,
          Effect.withSpan("AdminEmails.previewDraft")
        ),
    })
  );

/** The handlers over the image service and email library already in context. */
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
 * behind, which reads the grant from the database on every call. Library
 * calls read the host's database; nothing is configured at startup.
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
).pipe(Layer.provide(EmailLibrary.Default));
