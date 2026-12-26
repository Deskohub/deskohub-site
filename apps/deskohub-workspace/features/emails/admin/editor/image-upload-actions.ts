"use server";

import { Effect, Layer, Schema } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { m } from "@/features/administration/i18n";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import { AdministratorUnauthorizedError } from "@/features/administrators/server/administrator-authorization.server";
import {
  CampaignImageService,
  CampaignImageServiceLive,
} from "@/features/email-campaigns/backend/campaign-image.service";
import type { Locale } from "@/features/i18n";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import { emailsEditorActionFailureCopy } from "./editor-action-failure-copy";

const refusedAdministrator = () =>
  Effect.fail(
    new AdministratorUnauthorizedError({
      message: "The Workspace backend refused the administrator.",
    })
  );

/**
 * Signs the upload here or on the Workspace backend. Either way only the
 * signature travels: the browser posts the image to Cloudinary itself.
 */
const authorizeEmailImageUploadWorkflow = (
  _input: undefined,
  { locale }: { readonly locale: Locale }
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(
      CampaignImageService,
      (images) => images.authorizeUpload
    ).pipe(Effect.provide(CampaignImageServiceLive)),
    (client) =>
      client.authorizeEmailImageUpload().pipe(
        Effect.catchTags({
          CallerUnauthenticated: refusedAdministrator,
          CallerForbidden: refusedAdministrator,
        })
      )
  );

const authorizeEmailImageUploadAction = defineAdministrationAction(
  {
    operation: "email-campaigns.admin.authorize-image-upload",
    change: () =>
      administrationRpcChange("AdminEmails.authorizeImageUpload", undefined),
    schema: Schema.toStandardSchemaV1(Schema.Undefined),
    failureCopy: emailsEditorActionFailureCopy,
    capabilities: Layer.empty,
    publicFailure: (_, locale) =>
      m.emailsEditorImageUploadFailed({}, { locale }),
  },
  authorizeEmailImageUploadWorkflow
);

/**
 * Lets the administrator's browser upload one body image straight to the
 * Deskohub Cloudinary account, which shrinks it and strips its metadata.
 */
export const authorizeEmailImageUpload: typeof authorizeEmailImageUploadAction =
  async (...args: Parameters<typeof authorizeEmailImageUploadAction>) => {
    "use server";
    return await authorizeEmailImageUploadAction(...args);
  };
