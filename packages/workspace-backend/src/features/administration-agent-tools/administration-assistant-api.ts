import {
  AdminCliAdministrationApi,
  AdministrationAuthentication,
  CliBearerAuthentication,
  CliClientCompatibility,
  CliSessionUnauthorized,
  CurrentAdministrationCaller,
} from "@deskohub/workspace-admin-api";
import { makeServiceUnavailable } from "@deskohub/workspace-domain/features/admin-cli/administration-api-failure";
import { assistantAccessEnded } from "@deskohub/workspace-domain/features/administration-agent-tools/administration-assistant-refusal";
import {
  Cause,
  Data,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Redacted,
  Schema,
} from "effect";
import { HttpRouter, type HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiGroup } from "effect/http-api";
import { privateNoStoreResponses } from "../../shared/http-api-requests";
import {
  CustomerAgentAuthorization,
  type CustomerAgentAuthorizationError,
} from "../account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "../account/backend/auth/customer-agent-client-directory.service";
import { AdministrationActionRecordLive } from "../admin-cli/administration-action-record";
import { CliAuthentication } from "../admin-cli/cli-authentication.service";
import {
  listAdministrationSessions,
  makeWorkspaceAdminApiLayer,
} from "../admin-cli/workspace-admin-api";
import { AdministratorAgentAuthorization } from "../administrators/backend/administrator-agent-authorization.service";
import { AdministratorAssistantConnections } from "../administrators/backend/administrator-assistant-connections.service";

/** The token's client isn't known, or names nothing to record. */
class UnknownAssistantClient extends Data.TaggedError(
  "UnknownAssistantClient"
) {}

class AssistantClientLookupUnavailable extends Data.TaggedError(
  "AssistantClientLookupUnavailable"
) {}

/** Authenticating died, as when a connection disappears while it's read. */
class AssistantAuthenticationDefect extends Data.TaggedError(
  "AssistantAuthenticationDefect"
) {}

type AgentAuthorizationReason =
  | CustomerAgentAuthorizationError["reason"]
  | Effect.Error<
      ReturnType<AdministratorAgentAuthorization["Service"]["authorize"]>
    >["reason"];

/** The refusal an authorization reason stands for; none for an outage. */
const refusalOfReason = (reason: AgentAuthorizationReason) =>
  Match.value(reason).pipe(
    Match.when("unavailable", () => Option.none<string>()),
    Match.whenOr(
      "invalid-token",
      "account-unavailable",
      "missing-scope",
      "not-administrator",
      (refusal): Option.Option<string> => Option.some(refusal)
    ),
    Match.exhaustive
  );

/**
 * Authenticates an AI assistant's OAuth access token for an administration
 * operation and provides its caller: the administrator the token acts for,
 * on the assistant's connection. The token, the administration scope and
 * the administrator grant are checked on every request, and the caller
 * comes only from them, never from request input.
 */
const AdministratorAssistantAuthenticationLive = Layer.effect(
  AdministrationAuthentication,
  Effect.gen(function* () {
    const agents = yield* CustomerAgentAuthorization;
    const administrators = yield* AdministratorAgentAuthorization;
    const clients = yield* CustomerAgentClientDirectory;
    const connections = yield* AdministratorAssistantConnections;

    const authenticate = Effect.fn(
      "AdministratorAssistantAuthentication.authenticate"
    )(function* (accessToken: string) {
      const grant = yield* agents.authorize(accessToken);
      const actor = yield* administrators.authorize({ grant, accessToken });
      const client = yield* clients.find(grant.clientId).pipe(
        Effect.mapError(() => new AssistantClientLookupUnavailable()),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new UnknownAssistantClient()),
            onSome: Effect.succeed,
          })
        )
      );
      const channel = yield* connections.connect({
        actor,
        oauthClientId: grant.clientId,
        clientName: client.name,
      });
      return { actor, channel };
    });

    /** Why the token may not act in the administration, if it was refused. */
    const refusalOf = (
      cause:
        | Effect.Error<ReturnType<typeof authenticate>>
        | AssistantAuthenticationDefect
    ): Option.Option<string> =>
      Match.value(cause).pipe(
        Match.tagsExhaustive({
          CustomerAgentAuthorizationError: ({ reason }) =>
            refusalOfReason(reason),
          AdministratorAgentAuthorizationError: ({ reason }) =>
            refusalOfReason(reason),
          UnknownAssistantClient: () => Option.some("unknown-client"),
          AssistantClientLookupUnavailable: () => Option.none(),
          EffectDrizzleQueryError: () => Option.none(),
          AssistantAuthenticationDefect: () => Option.none(),
        })
      );

    return {
      bearer: (httpEffect, { credential }) =>
        authenticate(Redacted.value(credential)).pipe(
          Effect.catchDefect(() =>
            Effect.fail(new AssistantAuthenticationDefect())
          ),
          Effect.catch((cause) => {
            const reason = refusalOf(cause);
            const refused = Option.isSome(reason);
            const log = refused
              ? Effect.logInfo("Assistant administration access was refused", {
                  reason: reason.value,
                })
              : Effect.logError(
                  "Assistant administration authentication failed",
                  {
                    error: cause._tag,
                  }
                );
            return log.pipe(
              Effect.andThen(
                Effect.fail(
                  refused ? assistantAccessEnded() : makeServiceUnavailable()
                )
              )
            );
          }),
          Effect.flatMap((caller) =>
            Effect.provideService(
              httpEffect,
              CurrentAdministrationCaller,
              caller
            )
          )
        ),
    } satisfies AdministrationAuthentication["Service"];
  })
);

/**
 * `cli.getCurrentSession` reports the calling CLI session; an assistant has
 * none, so this instance refuses every CLI bearer.
 */
const RefusedCliSessionAuthentication = Layer.succeed(CliBearerAuthentication, {
  bearer: () =>
    Effect.fail(
      new CliSessionUnauthorized({
        message: "CLI sessions can't be used through an AI assistant.",
      })
    ),
});

/**
 * Admits every request: the assistant's tools are derived from the current
 * contract, so no released `dhw` decodes these responses.
 */
const AssistantClientCompatibilityLive = Layer.succeed(
  CliClientCompatibility,
  (httpEffect) => httpEffect
);

const decodeUnavailableError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ _tag: Schema.Literal("CliServiceUnavailable") })
  )
);

const unavailableError = (
  body: HttpServerResponse.HttpServerResponse["body"]
) =>
  body._tag === "Uint8Array" && body.contentType === "application/json"
    ? Option.match(
        decodeUnavailableError(
          body.text ?? new TextDecoder().decode(body.body)
        ),
        {
          onNone: () => "unrecognized",
          onSome: ({ _tag }) => _tag,
        }
      )
    : "unrecognized";

/** Logs the fixed error discriminator without copying the response message. */
const assistantUnavailableResponses = HttpRouter.middleware(
  (effect) =>
    effect.pipe(
      Effect.onExit((exit) => {
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
          return Effect.logWarning(
            "Assistant administration request interrupted"
          );
        }
        if (Exit.isSuccess(exit) && exit.value.status === 503) {
          return Effect.logError(
            "Assistant administration service unavailable",
            { status: 503, error: unavailableError(exit.value.body) }
          );
        }
        return Effect.void;
      })
    ),
  { global: true }
);

/**
 * The administration API's HTTP app for AI assistants. Its operations
 * authenticate OAuth access tokens and never CLI bearers.
 */
export const makeAdministrationAssistantApiLayer = <E = never, R = never>(
  requestContext: Layer.Layer<never, E, R> = Layer.empty
) =>
  makeWorkspaceAdminApiLayer({
    requestContext: Layer.merge(requestContext, assistantUnavailableResponses),
    authentication: AdministratorAssistantAuthenticationLive,
    sessionAuthentication: RefusedCliSessionAuthentication,
    clientCompatibility: AssistantClientCompatibilityLive,
  });

/** The session read uses the administration contract and only its own services. */
export const assistantListSessionsEndpoint =
  AdminCliAdministrationApi.endpoints.listSessions;

const AssistantSessionsApi = HttpApi.make("assistantSessions").add(
  HttpApiGroup.make("administration").add(assistantListSessionsEndpoint)
);

const assistantSessionsHandlers = HttpApiBuilder.group(
  AssistantSessionsApi,
  "administration",
  Effect.fn(function* (handlers) {
    const authentication = yield* CliAuthentication;
    return handlers.handle(
      "listSessions",
      listAdministrationSessions(authentication)
    );
  })
);

export const makeAdministrationAssistantSessionsApiLayer = <
  E = never,
  R = never,
>(
  requestContext: Layer.Layer<never, E, R> = Layer.empty
) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(AssistantSessionsApi).pipe(
      Layer.provide(Layer.fresh(assistantSessionsHandlers)),
      Layer.provide(
        Layer.merge(
          AdministratorAssistantAuthenticationLive,
          AdministrationActionRecordLive
        )
      )
    ),
    Layer.fresh(requestContext),
    Layer.fresh(assistantUnavailableResponses),
    Layer.fresh(privateNoStoreResponses)
  ).pipe(Layer.provideMerge(Layer.fresh(HttpRouter.layer)));
