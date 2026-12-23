import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import {
  AdminCliSessionRpcs,
  AdminCliUnavailable,
  CliApprovalUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { answerUnavailable } from "../../shared/answer-unavailable";
import { CliAuthentication } from "./cli-authentication.service";

const unavailable = answerUnavailable(() => new AdminCliUnavailable());

const unchanged = <A>(result: A) => ({ result, invalidated: [] });

/**
 * The signed-in administrator's Admin CLI approvals and sessions. The
 * administrator comes from the caller the administrator gate verified,
 * never from the payload, and owns every session it lists or changes.
 */
export const AdminCliSessionHandlers = AdminCliSessionRpcs.toLayer(
  Effect.gen(function* () {
    const authentication = yield* CliAuthentication;
    return AdminCliSessionRpcs.of({
      "AdminCli.describeApproval": Effect.fn("AdminCli.describeApproval")(
        function* ({ code }) {
          const { actor } = yield* CurrentAdministrationCaller;
          const request = yield* unavailable(
            authentication.inspectApproval(code)
          );
          return { administratorEmail: actor.email, request };
        }
      ),
      "AdminCli.approveAuthentication": Effect.fn(
        "AdminCli.approveAuthentication"
      )(function* ({ code, sessionLifetime }) {
        const { actor } = yield* CurrentAdministrationCaller;
        return yield* authentication
          .approve({ code, sessionLifetime, approvedBy: actor })
          .pipe(
            Effect.map(unchanged),
            answerUnavailable(
              () => new AdminCliUnavailable(),
              (failure) =>
                failure._tag === "CliApprovalUnavailableError"
                  ? new CliApprovalUnavailable({ message: failure.message })
                  : undefined
            )
          );
      }),
      "AdminCli.listSessions": Effect.fn("AdminCli.listSessions")(function* () {
        const { actor } = yield* CurrentAdministrationCaller;
        const sessions = yield* unavailable(
          authentication.listSessions(actor.accountId)
        );
        return { administratorEmail: actor.email, sessions };
      }),
      "AdminCli.revokeSession": Effect.fn("AdminCli.revokeSession")(function* ({
        sessionId,
      }) {
        const { actor } = yield* CurrentAdministrationCaller;
        const revoked = yield* unavailable(
          authentication.revoke({ owner: actor.accountId, sessionId })
        );
        return unchanged({ revoked });
      }),
      "AdminCli.renameSession": Effect.fn("AdminCli.renameSession")(function* ({
        sessionId,
        clientName,
      }) {
        const { actor } = yield* CurrentAdministrationCaller;
        const renamed = yield* unavailable(
          authentication.renameSession({
            owner: actor.accountId,
            sessionId,
            clientName,
          })
        );
        return unchanged({ renamed });
      }),
    });
  })
);

export const AdminCliSessionRpcHandlers = AdminCliSessionHandlers.pipe(
  Layer.provide(CliAuthentication.WithDependencies)
);
