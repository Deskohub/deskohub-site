import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { baseLocale } from "@deskohub/i18n/paraglide/runtime";
import {
  OperationInputInvalid,
  OperationUnauthorized,
  OperationUnavailable,
} from "@deskohub/workspace-admin-api";
import {
  decodePublishedCampaignEmails,
  listAudienceDiscountGroups,
  PublishedCampaignEmails,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-composer-options";
import {
  campaignOperationErrorFromJson,
  campaignOperationOutputFromJson,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-operation-wire";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AdministratorUnauthorizedError } from "@/features/administrators/server/administrator-authorization.server";
import { requestLocaleScope } from "@/features/i18n/server/request-locale-scope";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import {
  withAdministrationBackend,
  withAdministrationTransport,
} from "@/shared/rpc/administration-transport.server";
import { CampaignOperations } from "../backend/campaign-operations.service";
import { OperationRequestLedger } from "../backend/operation-request-ledger.service";

/**
 * The request's locale for the backend caller: the one an action or page
 * scoped, else the base locale. Campaign operations answer the same in
 * every locale; the Admin UI words them here.
 */
const requestLocale = Effect.sync(
  () => requestLocaleScope.getLocale() ?? baseLocale
);

const backendUnavailable = () =>
  new OperationUnavailable({
    code: "backend-unavailable",
    message: "The Workspace backend is unavailable. Try again shortly.",
  });

const refusedAdministrator = () =>
  Effect.fail(
    new OperationUnauthorized({
      code: "administrator-required",
      message: "The Workspace backend refused the administrator.",
    })
  );

/** Input that can't cross the wire as JSON fails as the port would refuse it. */
const jsonInput = (input: Schema.Json | object) =>
  Schema.decodeUnknownEffect(Schema.Json)(input).pipe(
    Effect.mapError(
      (cause) =>
        new OperationInputInvalid({
          code: "input-invalid",
          message: `The input is invalid: ${cause.message}`,
        })
    )
  );

/**
 * The campaign operations port as an adapter over Workspace RPC. The backend
 * runs the port, re-checking the administrator grant; its failures come
 * back as the port's own errors, and anything else as unavailable.
 */
export const remoteCampaignOperations = Layer.merge(
  Layer.succeed(CampaignOperations, {
    invoke: (name, input) =>
      Effect.all([requestLocale, jsonInput(input)]).pipe(
        Effect.flatMap(([locale, json]) =>
          withAdministrationBackend(locale, (client) =>
            client.runCampaignOperation({ operation: name, input: json }).pipe(
              Effect.catchTags({
                CallerUnauthenticated: refusedAdministrator,
                CallerForbidden: refusedAdministrator,
              })
            )
          )
        ),
        Effect.catchIf(
          (error) =>
            !(
              error instanceof OperationUnauthorized ||
              error instanceof OperationInputInvalid
            ),
          () => Effect.fail(backendUnavailable())
        ),
        Effect.flatMap((answer) =>
          answer._tag === "Failure"
            ? campaignOperationErrorFromJson(answer.error).pipe(
                Effect.mapError(backendUnavailable),
                Effect.flatMap((error) => Effect.fail(error))
              )
            : campaignOperationOutputFromJson(name, answer.output).pipe(
                Effect.mapError(backendUnavailable)
              )
        ),
        Effect.withSpan("CampaignOperations.remoteInvoke")
      ),
  }),
  OperationRequestLedger.unscoped
);

const refusedPage = () =>
  Effect.fail(
    new AdministratorUnauthorizedError({
      message: "The Workspace backend refused the administrator.",
    })
  );

const pageRefusals = {
  CallerUnauthenticated: refusedPage,
  CallerForbidden: refusedPage,
};

/** Every published reusable email the campaign composer can offer. */
export const loadPublishedCampaignEmails = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(PublishedCampaignEmails, (emails) => emails.list).pipe(
      Effect.provide(
        PublishedCampaignEmails.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        )
      )
    ),
    (client) =>
      client
        .listPublishedCampaignEmails()
        .pipe(
          Effect.flatMap(decodePublishedCampaignEmails),
          Effect.catchTags(pageRefusals)
        )
  );

/** The Dotypos discount groups an audience can filter by; blank names null. */
export const loadAudienceDiscountGroups = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    listAudienceDiscountGroups.pipe(Effect.provide(WorkspaceDotyposLayer)),
    (client) =>
      client.listAudienceDiscountGroups().pipe(Effect.catchTags(pageRefusals))
  );
