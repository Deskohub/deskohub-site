import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationOperationBehavior,
  AdministrationOperationVariants,
  CliMutationRejected,
  destructiveOperation,
  readOperation,
  readPreview,
  writeOperation,
} from "@deskohub/workspace-admin-api";
import {
  AdministrationAgentDocuments,
  type AdministrationDocument,
} from "@deskohub/workspace-backend/features/administration-agent-tools/administration-agent-documents";
import {
  bindAdministrationAgentOperationTools,
  deriveAdministrationOperationTools,
} from "@deskohub/workspace-backend/features/administration-agent-tools/administration-agent-tools";
import {
  AdministrationApiClient,
  AdministrationApiTransport,
} from "@deskohub/workspace-backend/features/administration-agent-tools/administration-api-client";
import { AgentToolReply } from "@deskohub/workspace-backend/features/agent-tools/agent-tool";
import type { CustomerAgentCaller } from "@deskohub/workspace-backend/features/agent-tools/customer-agent-caller";
import { NodeHttpServer } from "@effect/platform-node";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { Data, Effect, Layer, Option, Schema } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { AdministratorAgentAuthorization } from "@/features/administrators/backend/administrator-agent-authorization.service";

const Reservation = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
});

const Mutation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("rename"), title: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("delete"), id: Schema.String }),
]);

const TestApi = HttpApi.make("testApi").add(
  HttpApiGroup.make("administration")
    .add(
      HttpApiEndpoint.get("getReservation", "/reservations/:reservationId", {
        params: { reservationId: Schema.String },
        success: Reservation,
      }).annotate(AdministrationOperationBehavior, readOperation)
    )
    .add(
      HttpApiEndpoint.get("listReservations", "/reservations", {
        success: Schema.Array(Reservation),
      }).annotate(AdministrationOperationBehavior, readOperation)
    )
    .add(
      HttpApiEndpoint.post(
        "cancelReservation",
        "/reservations/:reservationId/cancellation",
        {
          params: { reservationId: Schema.String },
          payload: Schema.Struct({ sendEmail: Schema.Boolean }),
          success: Schema.Struct({ outcome: Schema.String }),
          error: CliMutationRejected.schema,
        }
      ).annotate(
        AdministrationOperationBehavior,
        destructiveOperation({
          idempotent: false,
          preview: readPreview("administration.getReservation"),
        })
      )
    )
    .add(
      HttpApiEndpoint.post("mutateThings", "/things/mutations", {
        payload: Schema.Struct({
          requestId: Schema.String,
          mutation: Mutation,
        }),
        success: Schema.Struct({ applied: Schema.String }),
      }).annotate(AdministrationOperationVariants, {
        field: "mutation",
        discriminator: "kind",
        operations: {
          rename: writeOperation({ idempotent: true }),
          delete: destructiveOperation({ idempotent: true }),
        },
      })
    )
    .add(
      HttpApiEndpoint.post("issueCode", "/codes", {
        payload: Schema.Struct({ attemptId: Schema.String }),
        success: Schema.Union([
          Schema.Struct({
            outcome: Schema.Literal("created"),
            code: Schema.String,
          }),
          Schema.Struct({ outcome: Schema.Literal("already-created") }),
        ]),
      }).annotate(
        AdministrationOperationBehavior,
        writeOperation({ idempotent: true })
      )
    )
    .add(
      HttpApiEndpoint.get("getDocument", "/documents/:documentId", {
        params: { documentId: Schema.String },
        success: Schema.Uint8Array.pipe(
          HttpApiSchema.asUint8Array({ contentType: "application/pdf" })
        ),
      }).annotate(AdministrationOperationBehavior, readOperation)
    )
    .add(
      HttpApiEndpoint.post("issueDocument", "/documents/:documentId/issue", {
        params: { documentId: Schema.String },
        success: Schema.Struct({ issued: Schema.Boolean }),
      }).annotate(
        AdministrationOperationBehavior,
        destructiveOperation({
          idempotent: true,
          preview: readPreview("administration.getDocument"),
        })
      )
    )
);

/** The requests the test API served, by operation, in order. */
let served: Array<{
  readonly operation: string;
  readonly body: Schema.Json;
}> = [];
let authorizations: Array<string | null> = [];
let authorizedPaths: Array<{
  readonly path: string;
  readonly authorization: string | null;
}> = [];

const record = (operation: string, body: Schema.Json = null) =>
  Effect.sync(() => {
    served.push({ operation, body });
  });

const handleTestRequest = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(TestApi).pipe(
    Layer.provide(
      HttpApiBuilder.group(TestApi, "administration", (handlers) =>
        handlers
          .handle("getReservation", ({ params }) =>
            record("getReservation").pipe(
              Effect.as({ id: params.reservationId, status: "confirmed" })
            )
          )
          .handle("listReservations", () =>
            record("listReservations").pipe(
              Effect.as([{ id: "r-1", status: "confirmed" }])
            )
          )
          .handle("cancelReservation", ({ params, payload }) =>
            record("cancelReservation", payload).pipe(
              Effect.andThen(
                params.reservationId === "locked"
                  ? Effect.fail(
                      new CliMutationRejected({
                        message: "The reservation is locked.",
                        code: "reservation-locked",
                      })
                    )
                  : Effect.succeed({ outcome: "cancelled" })
              )
            )
          )
          .handle("mutateThings", ({ payload }) =>
            record("mutateThings", payload).pipe(
              Effect.as({ applied: payload.mutation.kind })
            )
          )
          .handle("issueCode", () =>
            record("issueCode").pipe(
              Effect.as({ outcome: "created" as const, code: "synthetic" })
            )
          )
          .handle("getDocument", () =>
            record("getDocument").pipe(
              Effect.as(new TextEncoder().encode("%PDF-1.7 synthetic"))
            )
          )
          .handle("issueDocument", () =>
            record("issueDocument").pipe(Effect.as({ issued: true }))
          )
      )
    ),
    Layer.provide(NodeHttpServer.layerHttpServices)
  ),
  { disableLogger: true }
).handler;

const transport = (request: Request) => {
  authorizations.push(request.headers.get("authorization"));
  authorizedPaths.push({
    path: new URL(request.url).pathname,
    authorization: request.headers.get("authorization"),
  });
  return handleTestRequest(request);
};

const tools = Array.from(
  bindAdministrationAgentOperationTools(
    deriveAdministrationOperationTools(TestApi)
  ).values()
);

const caller: CustomerAgentCaller = {
  accessToken: "synthetic-agent-token",
  grant: {
    accountId: customerAccountIdSchema.make("synthetic-account"),
    clientId: "https://agent.example/client.json",
    scopes: new Set(["administration"]),
  },
};

/**
 * The administrator grant each call checks first: held, ended since the
 * tools were listed, or impossible to check.
 */
let grant: "live" | "ended" | "unavailable" = "live";

type AdministratorAgentRefusal = Effect.Error<
  ReturnType<AdministratorAgentAuthorization["Service"]["authorize"]>
>;

/** The refusal the administrator authorization fails with. */
class SyntheticAdministratorAgentRefusal extends Data.TaggedError(
  "AdministratorAgentAuthorizationError"
)<{ readonly reason: AdministratorAgentRefusal["reason"] }> {}
let grantChecks: Array<string> = [];

const administratorAuthorization = Layer.succeed(
  AdministratorAgentAuthorization,
  {
    authorize: ({ accessToken }) =>
      Effect.suspend(() => {
        grantChecks.push(accessToken);
        return grant === "live"
          ? Effect.succeed({
              accountId: caller.grant.accountId,
              email: testEmailAddress("administration-tool-caller"),
            })
          : Effect.fail(
              new SyntheticAdministratorAgentRefusal({
                reason: grant === "ended" ? "not-administrator" : "unavailable",
              })
            );
      }),
  }
);

/** Whether binary results get a download link, and the documents linked. */
let documentLinks = false;
let linkedDocuments: Array<
  Pick<AdministrationDocument, "reference" | "administratorAccountId">
> = [];

const agentDocuments = Layer.succeed(AdministrationAgentDocuments, {
  link: ({ reference, args, administratorAccountId }) =>
    Effect.sync(() => {
      linkedDocuments.push({ reference, administratorAccountId });
      return documentLinks
        ? Option.some({
            url: `https://workspace.example/admin/documents/${String(args.documentId)}`,
            expiresAt: Temporal.Instant.from("2026-11-18T10:15:00Z"),
          })
        : Option.none();
    }),
});

/**
 * The services a tool call runs with: the grant check, the document links
 * and the test API.
 */
const toolServices = Layer.mergeAll(
  administratorAuthorization,
  agentDocuments,
  AdministrationApiClient.forApi(TestApi).pipe(
    Layer.provide(Layer.succeed(AdministrationApiTransport, transport))
  )
);

const callTool = (name: string, args: Schema.Json) => {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    throw new Error(`No tool ${name}.`);
  }
  return tool
    .call(args, Option.some(caller))
    .pipe(Effect.provide(toolServices), Effect.result, Effect.runPromise);
};

const resultOf = (reply: AgentToolReply | Schema.JsonObject | false) =>
  reply instanceof AgentToolReply ? reply.result : reply;

beforeEach(() => {
  grant = "live";
  grantChecks = [];
  served = [];
  authorizations = [];
  authorizedPaths = [];
});

describe("administration agent tool calls", () => {
  test("call the operation with the agent's token and answer its result", async () => {
    const result = await callTool("admin_get_reservation", {
      reservationId: "r-1",
    });

    expect(result._tag).toBe("Success");
    expect(resultOf(result._tag === "Success" && result.success)).toEqual({
      id: "r-1",
      status: "confirmed",
    });
    expect(authorizations).toEqual(["Bearer synthetic-agent-token"]);
  });

  test("answer a union of objects as it is, as its published schema describes", async () => {
    const result = await callTool("admin_issue_code", {
      attemptId: "0190a5c4-0000-7000-8000-000000000002",
    });
    const reply = resultOf(result._tag === "Success" && result.success);
    const tool = tools.find(({ name }) => name === "admin_issue_code");
    assert(tool);

    expect(reply).toEqual({ outcome: "created", code: "synthetic" });
    expect(
      new AjvJsonSchemaValidator().getValidator(
        tool.output["~standard"].jsonSchema.input({ target: "draft-2020-12" })
      )(reply)
    ).toMatchObject({ valid: true });
  });

  test("send concurrent calls through one client, each with its own caller's token", async () => {
    const tool = tools.find(({ name }) => name === "admin_get_reservation");
    assert(tool);
    const tokens = ["token-a", "token-b", "token-c", "token-d"];

    await Effect.all(
      tokens.map((token) =>
        tool.call(
          { reservationId: token },
          Option.some({ ...caller, accessToken: token })
        )
      ),
      { concurrency: "unbounded" }
    ).pipe(Effect.provide(toolServices), Effect.runPromise);

    expect(
      [...authorizedPaths].sort((left, right) =>
        left.path.localeCompare(right.path)
      )
    ).toEqual(
      tokens.map((token) => ({
        path: `/reservations/${token}`,
        authorization: `Bearer ${token}`,
      }))
    );
  });

  test("keep every request in process when the fetch client was built elsewhere first", async () => {
    const tool = tools.find(({ name }) => name === "admin_cancel_reservation");
    assert(tool);

    const result = await Effect.scoped(
      Effect.gen(function* () {
        // The Workspace memo map shares the fetch client layer: another
        // feature may have built it before, with the global fetch.
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        yield* Layer.buildWithMemoMap(FetchHttpClient.layer, memoMap, scope);
        const built = yield* Layer.buildWithMemoMap(
          AdministrationApiClient.forApi(TestApi).pipe(
            Layer.provide(Layer.succeed(AdministrationApiTransport, transport))
          ),
          memoMap,
          scope
        );
        return yield* tool
          .call({ reservationId: "r-1", sendEmail: true }, Option.some(caller))
          .pipe(
            Effect.provideContext(built),
            Effect.provide(
              Layer.mergeAll(administratorAuthorization, agentDocuments)
            ),
            Effect.result
          );
      })
    ).pipe(Effect.runPromise);

    expect(resultOf(result._tag === "Success" && result.success)).toMatchObject(
      { outcome: "confirmation-required" }
    );
    expect(authorizations).toEqual(["Bearer synthetic-agent-token"]);
  });

  test("answer a list as items", async () => {
    const result = await callTool("admin_list_reservations", {});

    expect(resultOf(result._tag === "Success" && result.success)).toEqual({
      items: [{ id: "r-1", status: "confirmed" }],
    });
  });

  test("preview a destructive operation without confirm and change nothing", async () => {
    const result = await callTool("admin_cancel_reservation", {
      reservationId: "r-1",
      sendEmail: true,
    });

    expect(resultOf(result._tag === "Success" && result.success)).toEqual({
      outcome: "confirmation-required",
      operation: "admin_cancel_reservation",
      input: { reservationId: "r-1", sendEmail: true },
      current: {
        "administration.getReservation": { id: "r-1", status: "confirmed" },
      },
    });
    expect(served.map(({ operation }) => operation)).toEqual([
      "getReservation",
    ]);
  });

  test("treat confirm: false like no confirmation", async () => {
    await callTool("admin_cancel_reservation", {
      reservationId: "r-1",
      sendEmail: true,
      confirm: false,
    });

    expect(served.map(({ operation }) => operation)).toEqual([
      "getReservation",
    ]);
  });

  test("apply a destructive operation with confirm: true", async () => {
    const result = await callTool("admin_cancel_reservation", {
      reservationId: "r-1",
      sendEmail: false,
      confirm: true,
    });

    expect(resultOf(result._tag === "Success" && result.success)).toEqual({
      outcome: "applied",
      result: { outcome: "cancelled" },
    });
    expect(served).toEqual([
      { operation: "cancelReservation", body: { sendEmail: false } },
    ]);
  });

  test("rebuild a generic mutation from a variant's arguments", async () => {
    const result = await callTool("admin_things_rename", {
      requestId: "0190a5c4-0000-7000-8000-000000000001",
      title: "Renamed",
    });

    expect(resultOf(result._tag === "Success" && result.success)).toEqual({
      applied: "rename",
    });
    expect(served).toEqual([
      {
        operation: "mutateThings",
        body: {
          requestId: "0190a5c4-0000-7000-8000-000000000001",
          mutation: { kind: "rename", title: "Renamed" },
        },
      },
    ]);
  });

  test("refuse a variant's discriminator as an argument", async () => {
    const result = await callTool("admin_things_rename", {
      requestId: "0190a5c4-0000-7000-8000-000000000001",
      title: "Renamed",
      kind: "delete",
    });

    expect(result._tag === "Failure" && result.failure.details).toEqual({
      code: "invalid_input",
      field: "kind",
    });
    expect(served).toEqual([]);
  });

  test("refuse unknown and invalid arguments before anything runs", async () => {
    const unknown = await callTool("admin_cancel_reservation", {
      reservationId: "r-1",
      sendEmail: true,
      confirm: true,
      actor: testEmailAddress("administration-tool-actor"),
    });
    const invalid = await callTool("admin_cancel_reservation", {
      reservationId: "r-1",
      sendEmail: "yes",
    });

    expect(unknown._tag === "Failure" && unknown.failure.details).toEqual({
      code: "invalid_input",
      field: "actor",
    });
    expect(invalid._tag === "Failure" && invalid.failure.details).toEqual({
      code: "invalid_input",
      field: "sendEmail",
    });
    expect(served).toEqual([]);
  });

  test("answer a typed operation error as an administration error", async () => {
    const result = await callTool("admin_cancel_reservation", {
      reservationId: "locked",
      sendEmail: false,
      confirm: true,
    });

    expect(result._tag === "Failure" && result.failure.details).toEqual({
      code: "administration_failed",
      error: {
        _tag: "CliMutationRejected",
        message: "The reservation is locked.",
        code: "reservation-locked",
      },
    });
  });

  test("attach a binary result as an embedded document", async () => {
    documentLinks = false;
    const result = await callTool("admin_get_document", { documentId: "d-1" });
    const reply = result._tag === "Success" ? result.success : undefined;

    expect(reply).toBeInstanceOf(AgentToolReply);
    expect(reply instanceof AgentToolReply && reply.result).toEqual({
      uri: expect.any(String),
      mimeType: "application/pdf",
      byteLength: 18,
    });
    expect(
      reply instanceof AgentToolReply &&
        reply.attachments.map(({ download }) => download)
    ).toEqual([undefined]);
    expect(
      reply instanceof AgentToolReply &&
        reply.attachments.map(({ mimeType, blob }) => ({
          mimeType,
          text: Buffer.from(blob, "base64").toString(),
        }))
    ).toEqual([{ mimeType: "application/pdf", text: "%PDF-1.7 synthetic" }]);
  });

  test("link a binary result for the caller's administrator account when it can be downloaded", async () => {
    documentLinks = true;
    linkedDocuments = [];
    const result = await callTool("admin_get_document", { documentId: "d-1" });
    documentLinks = false;
    const reply = result._tag === "Success" ? result.success : undefined;

    expect(linkedDocuments).toEqual([
      {
        reference: expect.any(String),
        administratorAccountId: caller.grant.accountId,
      },
    ]);
    expect(reply instanceof AgentToolReply && reply.result).toMatchObject({
      byteLength: 18,
      downloadUrl: "https://workspace.example/admin/documents/d-1",
      expiresAt: "2026-11-18T10:15:00Z",
    });
    expect(
      reply instanceof AgentToolReply &&
        reply.attachments.map(({ download }) => download)
    ).toEqual([
      {
        url: "https://workspace.example/admin/documents/d-1",
        expiresAt: "2026-11-18T10:15:00Z",
      },
    ]);
  });

  test("link a binary preview of a destructive operation without confirm, and change nothing", async () => {
    documentLinks = true;
    linkedDocuments = [];
    const result = await callTool("admin_issue_document", {
      documentId: "d-1",
    });
    documentLinks = false;
    const reply = result._tag === "Success" ? result.success : undefined;

    expect(linkedDocuments).toEqual([
      {
        reference: "administration.getDocument",
        administratorAccountId: caller.grant.accountId,
      },
    ]);
    expect(reply instanceof AgentToolReply && reply.result).toMatchObject({
      outcome: "confirmation-required",
      current: {
        "administration.getDocument": {
          downloadUrl: "https://workspace.example/admin/documents/d-1",
          expiresAt: "2026-11-18T10:15:00Z",
        },
      },
    });
    expect(
      reply instanceof AgentToolReply &&
        reply.attachments.map(({ download }) => download)
    ).toEqual([
      {
        url: "https://workspace.example/admin/documents/d-1",
        expiresAt: "2026-11-18T10:15:00Z",
      },
    ]);
    expect(served.map(({ operation }) => operation)).toEqual(["getDocument"]);
  });

  test("refuse a call without a verified caller", async () => {
    const tool = tools.find(
      (candidate) => candidate.name === "admin_get_reservation"
    );
    assert(tool);
    const result = await tool
      .call({ reservationId: "r-1" })
      .pipe(Effect.provide(toolServices), Effect.result, Effect.runPromise);

    expect(result._tag).toBe("Failure");
    expect(authorizations).toEqual([]);
  });

  test.each([
    [
      "a preview that reads nothing",
      "admin_things_delete",
      { requestId: "q-1", id: "t-1" },
    ],
    ["a read", "admin_get_reservation", { reservationId: "r-1" }],
    [
      "invalid arguments",
      "admin_cancel_reservation",
      { reservationId: "r-1", sendEmail: "yes" },
    ],
  ] as const)(
    "refuse %s once the administrator grant ended, before anything runs",
    async (_, name, args) => {
      grant = "ended";

      const result = await callTool(name, args);

      expect(result._tag === "Failure" && result.failure.details).toEqual({
        code: "administration_failed",
        error: {
          _tag: "CliSessionUnauthorized",
          message: expect.any(String),
        },
      });
      expect(grantChecks).toEqual(["synthetic-agent-token"]);
      expect(served).toEqual([]);
      expect(authorizations).toEqual([]);
    }
  );

  test("answer a grant that can't be checked as unavailable, running nothing", async () => {
    grant = "unavailable";

    const result = await callTool("admin_things_delete", {
      requestId: "q-1",
      id: "t-1",
    });

    expect(result._tag === "Failure" && result.failure.details).toEqual({
      code: "administration_unavailable",
    });
    expect(served).toEqual([]);
  });

  test("binds admin_send_campaign repeat input to the single preview token and re-previews when omitted on confirm", async () => {
    const { WorkspaceAdminApi } = await import("@deskohub/workspace-admin-api");
    const boundWorkspaceTools = Array.from(
      bindAdministrationAgentOperationTools(
        deriveAdministrationOperationTools(WorkspaceAdminApi)
      ).values()
    );
    const boundSendTool = boundWorkspaceTools.find(
      (candidate) => candidate.name === "admin_send_campaign"
    );
    assert(boundSendTool, "Expected admin_send_campaign tool");

    const campaignId = "01990000-0000-7000-8000-000000000001";
    const freshToken = "preview-token-fresh";
    const staleToken = "preview-token-stale";
    const requests: Array<{
      readonly method: string;
      readonly pathname: string;
      readonly body: unknown;
    }> = [];
    const workspaceTransport = async (request: Request) => {
      const pathname = new URL(request.url).pathname;
      const body =
        request.method === "POST"
          ? await request
              .clone()
              .json()
              .catch(() => null)
          : null;
      requests.push({ method: request.method, pathname, body });
      if (pathname.endsWith("/recipients")) {
        return Response.json({
          recipients: [
            {
              customerId: "synthetic-customer",
              email: testEmailAddress("mcp-preview"),
              locale: "cs-CZ",
            },
          ],
          exclusions: [],
          duplicates: [],
          campaignTitle: "Spring hours",
          campaignPurpose: "operational",
          audienceTitle: "Regular visitors",
          totalRecipients: 1,
          locales: ["cs-CZ"],
          previewToken: freshToken,
        });
      }
      if (pathname.endsWith("/send")) {
        return Response.json({
          sendId: "01990000-0000-7000-8000-000000000099",
          recipientCount: 1,
        });
      }
      throw new Error(`Unexpected path ${pathname}`);
    };
    const workspaceServices = Layer.mergeAll(
      administratorAuthorization,
      agentDocuments,
      AdministrationApiClient.forApi(WorkspaceAdminApi).pipe(
        Layer.provide(
          Layer.succeed(AdministrationApiTransport, workspaceTransport)
        )
      )
    );
    const invokeSend = (args: Schema.Json) =>
      boundSendTool
        .call(args, Option.some(caller))
        .pipe(
          Effect.provide(workspaceServices),
          Effect.result,
          Effect.runPromise
        );

    // Preview without confirm makes 1 read and returns fresh confirmedPreviewToken, replacing an older token.
    const preview = await invokeSend({
      campaignId,
      confirmationCode: "ABCD1234",
      confirmedPreviewToken: staleToken,
    });
    assert(preview._tag === "Success", "Expected preview success");
    expect(resultOf(preview.success)).toMatchObject({
      outcome: "confirmation-required",
      operation: "admin_send_campaign",
      input: {
        campaignId,
        confirmationCode: "ABCD1234",
        confirmedPreviewToken: freshToken,
      },
      current: {
        "campaigns.previewCampaignRecipients": {
          campaignTitle: "Spring hours",
          campaignPurpose: "operational",
          audienceTitle: "Regular visitors",
          totalRecipients: 1,
          previewToken: freshToken,
        },
      },
    });
    expect(requests.map(({ pathname }) => pathname)).toEqual([
      `/api/v1/cli/campaigns/${campaignId}/recipients`,
    ]);

    // Confirm without confirmedPreviewToken re-previews instead of sending.
    requests.length = 0;
    const missingTokenConfirm = await invokeSend({
      campaignId,
      confirmationCode: "ABCD1234",
      confirm: true,
    });
    assert(
      missingTokenConfirm._tag === "Success",
      "Expected re-preview when confirmedPreviewToken is omitted"
    );
    expect(resultOf(missingTokenConfirm.success)).toMatchObject({
      outcome: "confirmation-required",
      input: {
        campaignId,
        confirmationCode: "ABCD1234",
        confirmedPreviewToken: freshToken,
      },
    });
    expect(requests.map(({ pathname }) => pathname)).toEqual([
      `/api/v1/cli/campaigns/${campaignId}/recipients`,
    ]);

    // Repeating the returned input with confirm: true submits the protected send.
    requests.length = 0;
    const applied = await invokeSend({
      campaignId,
      confirmationCode: "ABCD1234",
      confirmedPreviewToken: freshToken,
      confirm: true,
    });
    assert(applied._tag === "Success", "Expected protected send success");
    expect(resultOf(applied.success)).toMatchObject({
      outcome: "applied",
      result: { recipientCount: 1 },
    });
    expect(requests).toEqual([
      {
        method: "POST",
        pathname: `/api/v1/cli/campaigns/${campaignId}/send`,
        body: {
          confirmationCode: "ABCD1234",
          confirmedPreviewToken: freshToken,
        },
      },
    ]);
  });
});
