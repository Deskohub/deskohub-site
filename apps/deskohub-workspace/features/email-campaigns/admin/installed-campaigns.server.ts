import "server-only";

import { isLocale, type Locale } from "@deskohub/i18n/paraglide/runtime";
import type {
  AdministrationOperationError,
  CampaignOperationName,
  CampaignOperations as CampaignOperationRegistry,
  OperationInput,
  OperationNotFound,
  OperationUnauthorized,
} from "@deskohub/workspace-admin-api";
import type { CampaignOperationAnswers } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-operation-wire";
import {
  installedCampaignOperationRefused,
  isInstalledCampaignOperationAllowed,
} from "@deskohub/workspace-domain/features/email-campaigns/installed-campaign-operations";
import {
  type AdminCampaignsUnavailable,
  type BackendUnavailable,
  type CallerAuthenticationUnavailable,
  CallerForbidden,
  type CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { Effect, type Layer } from "effect";
import { notFound } from "next/navigation";
import type { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import {
  type AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import type { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import type { PreviewBackendUnavailable } from "@/shared/rpc/workspace-backend-preview.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import {
  campaignOperationCapabilities,
  invokeCampaignOperation,
} from "./campaign-operation-query.server";
import { invokeCampaignOperationFromBackend } from "./campaign-operations-transport.server";

type InstalledCampaignTransportError =
  | CallerUnauthenticated
  | CallerAuthenticationUnavailable
  | CallerForbidden
  | PreviewBackendUnavailable
  | BackendUnavailable
  | AdminCampaignsUnavailable;

export type InstalledCampaignDomainError = Exclude<
  AdministrationOperationError,
  OperationUnauthorized
>;

export type InstalledCampaignOperationError =
  | InstalledCampaignDomainError
  | InstalledCampaignTransportError;

export type CampaignPageError =
  | AdministrationOperationError
  | InstalledCampaignTransportError;

/**
 * Genuine port-level domain errors that optional-provider fallbacks may
 * degrade on. Auth refusals, stale sessions, and malformed wire replies never
 * match and always propagate.
 */
export const isInstalledCampaignDomainError = (
  error: CampaignPageError
): error is InstalledCampaignDomainError =>
  error._tag === "OperationInputInvalid" ||
  error._tag === "OperationConflict" ||
  error._tag === "OperationNotFound" ||
  error._tag === "OperationUnavailable" ||
  error._tag === "OperationInProgress";

export const isInstalledOperationNotFound = (
  error: CampaignPageError | AdministrationRecordNotFound
): error is OperationNotFound => error._tag === "OperationNotFound";

export type CampaignPageInvoker<R> = <Name extends CampaignOperationName>(
  name: Name,
  input: OperationInput<CampaignOperationRegistry[Name]>
) => Effect.Effect<CampaignOperationAnswers[Name], CampaignPageError, R>;

/**
 * Invokes one allowlisted campaign operation over an installed preview's
 * paired RPC client. Unsafe operations fail before dispatch, and a port-level
 * `OperationUnauthorized` maps to `CallerForbidden` so page gates and actions
 * treat live role revocation consistently.
 */
export const invokeInstalledCampaignOperation = <
  Name extends CampaignOperationName,
>(
  client: Pick<WorkspaceRpcClient, "runCampaignOperation">,
  name: Name,
  input: OperationInput<CampaignOperationRegistry[Name]>
): Effect.Effect<
  CampaignOperationAnswers[Name],
  InstalledCampaignOperationError
> => {
  if (!isInstalledCampaignOperationAllowed(name)) {
    return Effect.fail(installedCampaignOperationRefused(name));
  }
  return invokeCampaignOperationFromBackend(client, name, input).pipe(
    Effect.catchTag("OperationUnauthorized", () =>
      Effect.fail(new CallerForbidden())
    )
  );
};

const validateInstalledLocale = (locale: Locale): Locale => {
  if (!isLocale(locale)) notFound();
  return locale;
};

/**
 * Runs a campaign administration page query locally on ordinary hosts and
 * through the paired preview RPC on verified installed hosts.
 */
export const runCampaignAdministrationPage = async <
  A,
  E,
  R,
  LE,
  InstalledError,
>(
  operation: string,
  query: Effect.Effect<
    A,
    E | AdministrationRecordNotFound,
    R | CurrentAdministrator
  >,
  capabilities: Layer.Layer<R, LE, CurrentAdministrator | QueuePublisher>,
  installed: (
    client: WorkspaceRpcClient,
    locale: Locale
  ) => Effect.Effect<NoInfer<A>, InstalledError>,
  explicitLocale?: Locale
): Promise<A> => {
  if (currentPreviewFrontendRequest() === undefined) {
    return runAdministrationPage(operation, query, capabilities);
  }
  const locale =
    explicitLocale !== undefined
      ? validateInstalledLocale(explicitLocale)
      : await import("@/features/i18n/server/request-locale").then(
          ({ getRequestLocale }) => getRequestLocale()
        );
  return runAdministrationPage(operation, query, capabilities, {
    locale,
    query: (client) => installed(client, locale),
  });
};

/**
 * Runs a campaign administration page query expressed against the shared
 * invoker, keeping ordinary host execution untouched and routing verified
 * installed hosts through the paired preview RPC client.
 */
export const runCampaignPage = <A>(
  operation: string,
  run: <R>(
    invoke: CampaignPageInvoker<R>
  ) => Effect.Effect<A, CampaignPageError | AdministrationRecordNotFound, R>,
  explicitLocale?: Locale
): Promise<A> =>
  runCampaignAdministrationPage(
    operation,
    run(invokeCampaignOperation),
    campaignOperationCapabilities,
    (client) =>
      run((name, input) =>
        invokeInstalledCampaignOperation(client, name, input)
      ),
    explicitLocale
  );
