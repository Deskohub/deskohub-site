import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  AdministrationAuthentication,
  AdministrationOperationBehavior,
  type AdministrationOperationReference,
  AdministrationOperationVariants,
  administrationOperations,
  CliOnly,
  changeKeyPaths,
  destructiveOperation,
  readOperation,
  readPreview,
  WorkspaceAdminApi,
} from "@deskohub/workspace-admin-api";
import {
  administrationOperationTools,
  administrationToolsByReference,
  deriveAdministrationOperationTools,
} from "@deskohub/workspace-backend/features/administration-agent-tools/administration-agent-tools";
import { customerAgentCatalog } from "@deskohub/workspace-backend/features/agent-tools/customer-agent-catalog";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

const agentTools = Array.from(administrationToolsByReference.values());

const inputJsonSchema = (name: string) => {
  const tool = agentTools.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    throw new Error(`No tool ${name}.`);
  }
  return tool.input["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  });
};

/** The top-level payload change keys of every endpoint, by `<group>.<endpoint>`. */
const payloadChangeKeys = new Map<string, ReadonlyArray<string>>();
HttpApi.reflect(WorkspaceAdminApi, {
  onGroup: () => undefined,
  onEndpoint: ({ group, endpoint }) => {
    const keys = [...endpoint.payload.values()]
      .flatMap(({ schemas }) => schemas)
      .flatMap(changeKeyPaths)
      .flatMap((path) => (path.length === 1 ? path : []));
    payloadChangeKeys.set(`${group.identifier}.${endpoint.identifier}`, keys);
  },
});

describe("administration agent tools", () => {
  test("serve every contract operation and variant except CLI-only ones, and nothing else", () => {
    const operations = administrationOperations(WorkspaceAdminApi);
    const served = operations
      .filter((entry) => entry.access._tag === "Operation")
      .map((entry) => entry.reference)
      .sort();

    expect(
      administrationOperationTools.map((tool) => tool.reference).sort()
    ).toEqual(served);
    expect(served.length).toBeGreaterThan(0);
    for (const entry of operations.filter(
      (candidate) => candidate.access._tag === "CliOnly"
    )) {
      expect(
        administrationOperationTools.some(
          (tool) => tool.operation === entry.reference
        )
      ).toBe(false);
    }
  });

  test("have unique, valid names that no customer tool uses", () => {
    const names = agentTools.map((tool) => tool.name);
    const customerNames = new Set(
      customerAgentCatalog.published.tools.map((tool) => tool.name)
    );

    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^admin_[a-z0-9_]{1,58}$/);
      expect(customerNames.has(name)).toBe(false);
    }
  });

  test("take one strict object of arguments", () => {
    for (const tool of administrationOperationTools) {
      const schema = inputJsonSchema(tool.name);

      expect(schema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(
        [...tool.argumentNames].sort()
      );
    }
  });

  test("publish input and output schemas MCP clients can compile", () => {
    const validator = new AjvJsonSchemaValidator();
    for (const tool of agentTools) {
      for (const schema of [
        tool.input["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
        tool.output["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
      ]) {
        expect(() => validator.getValidator(schema)).not.toThrow();
      }
    }
  });

  test("ask for confirmation exactly on destructive operations", () => {
    for (const tool of administrationOperationTools) {
      expect(tool.argumentNames.has("confirm")).toBe(
        tool.behavior.kind === "destructive"
      );
      expect(tool.requiredArgumentNames.has("confirm")).toBe(false);
    }
  });

  test("take each change key the contract marks, and only those", () => {
    const keyed = Object.fromEntries(
      administrationOperationTools
        .filter((tool) => tool.changeKeys.length > 0)
        .map((tool) => [tool.reference, tool.changeKeys])
    );

    expect(keyed).toMatchObject({
      "administration.createInvoice": ["invoiceId"],
      "administration.createStandaloneAccessCode": ["attemptId"],
      "campaigns.createCampaign": ["requestId"],
    });
    for (const reference of [
      "administration.getInvoice",
      "administration.getInvoicePdf",
      "administration.resendInvoice",
    ]) {
      expect(keyed[reference]).toBeUndefined();
    }
  });

  test("require the change key of every operation on a mutation ledger", () => {
    for (const tool of administrationOperationTools) {
      expect(tool.changeKeys).toEqual(
        payloadChangeKeys.get(tool.operation) ?? []
      );
      for (const key of tool.changeKeys) {
        expect(tool.requiredArgumentNames.has(key)).toBe(true);
      }
    }
  });

  test("publish the contract's behavior as annotations", () => {
    for (const tool of agentTools) {
      const operation = administrationOperationTools.find(
        (candidate) => candidate.name === tool.name
      );

      expect(tool.access).toBe("administration");
      expect(tool.readOnly).toBe(operation?.behavior.kind === "read");
      expect(tool.destructive).toBe(operation?.behavior.kind === "destructive");
      expect(tool.idempotent).toBe(operation?.behavior.idempotent);
    }
  });
});

describe("administration agent tool for restoring a reservation", () => {
  const toolNamed = (name: string) => {
    const tool = administrationOperationTools.find(
      (candidate) => candidate.name === name
    );
    if (tool === undefined) {
      throw new Error(`No tool ${name}.`);
    }
    return tool;
  };

  test("takes the restore inputs and asks for confirmation after the same preview as cancelling", () => {
    const restore = toolNamed("admin_restore_reservation");
    const cancel = toolNamed("admin_cancel_reservation");

    expect(restore.reference).toBe("administration.restoreReservation");
    expect([...restore.argumentNames].sort()).toEqual([
      "acknowledgeRefundedPayment",
      "confirm",
      "declineOwedRestorationEmail",
      "reservationId",
      "sendRestorationEmail",
    ]);
    expect(restore.requiredArgumentNames.has("confirm")).toBe(false);
    expect(restore.behavior).toEqual(cancel.behavior);
    expect(
      agentTools.find((tool) => tool.name === "admin_restore_reservation")
    ).toMatchObject({ destructive: true, idempotent: false, readOnly: false });
  });
});

test("tells the assistant how to answer whether a booking was cancelled in time", () => {
  const cancel = agentTools.find(
    ({ name }) => name === "admin_cancel_reservation"
  );
  const published = cancel?.input["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  });
  expect(JSON.stringify(published)).toMatch(
    /"cancelledInTime":\{[^}]*"description":"[^"]+"/
  );
});

test("exposes optional accounting eventDate on invoice cancel and credit MCP tools", () => {
  for (const name of ["admin_cancel_invoice", "admin_credit_invoice"]) {
    const tool = administrationOperationTools.find(
      (candidate) => candidate.name === name
    );
    expect(tool).toBeDefined();
    expect(tool?.argumentNames.has("eventDate")).toBe(true);
    expect(tool?.requiredArgumentNames.has("eventDate")).toBe(false);
    const schema = inputJsonSchema(name);
    expect(JSON.stringify(schema)).toMatch(
      /"eventDate":\{[^}]*"description":"[^"]+"/
    );
  }
});

test("the invoice list tool passes its search and filters on", async () => {
  const input = {
    number: "2026-42",
    customerId: "customer-7",
    reservationId: "01980000-0000-7000-8000-00000000abcd",
    passId: "01980000-0000-7000-8000-00000000000b",
    payment: "issued",
    delivery: "sent",
  };
  const tool = administrationOperationTools.find(
    ({ name }) => name === "admin_list_invoices"
  );
  if (!tool) throw new Error("No invoice list tool.");
  const request = await Effect.runPromise(
    tool.toRequest(Schema.decodeUnknownSync(tool.input)(input))
  );
  expect(request.query).toMatchObject(input);
});

describe("administration agent tool derivation", () => {
  const Secret = Schema.String.annotate({ credential: true });
  const apiWith = <Group extends HttpApiGroup.Constraint>(group: Group) =>
    HttpApi.make("testApi").add(group);
  const authenticated = <Group extends HttpApiGroup.Constraint>(group: Group) =>
    group.middleware(AdministrationAuthentication);

  test("refuses an operation that returns a credential", () => {
    const api = apiWith(
      authenticated(
        HttpApiGroup.make("administration").add(
          HttpApiEndpoint.get("getSecret", "/secret", {
            success: Schema.Struct({ token: Secret }),
          }).annotate(AdministrationOperationBehavior, readOperation)
        )
      )
    );

    expect(() => deriveAdministrationOperationTools(api)).toThrow(
      /credentials/
    );
  });

  test("refuses a credential nested in an error", () => {
    const api = apiWith(
      authenticated(
        HttpApiGroup.make("administration").add(
          HttpApiEndpoint.get("getThing", "/thing", {
            success: Schema.Struct({ id: Schema.String }),
            error: Schema.Struct({ token: Secret }),
          }).annotate(AdministrationOperationBehavior, readOperation)
        )
      )
    );

    expect(() => deriveAdministrationOperationTools(api)).toThrow(
      /credentials/
    );
  });

  test("lets the contract's one disclosed credential through", () => {
    const api = apiWith(
      authenticated(
        HttpApiGroup.make("administration").add(
          HttpApiEndpoint.post("createStandaloneAccessCode", "/access-codes", {
            payload: Schema.Struct({ attemptId: Schema.String }),
            success: Schema.Struct({ pin: Secret }),
          }).annotate(
            AdministrationOperationBehavior,
            destructiveOperation({ idempotent: true })
          )
        )
      )
    );

    expect(
      deriveAdministrationOperationTools(api).map((tool) => tool.name)
    ).toEqual(["admin_create_standalone_access_code"]);
  });

  test("refuses an endpoint without an operation declaration", () => {
    const api = apiWith(
      HttpApiGroup.make("administration").add(
        HttpApiEndpoint.get("getThing", "/thing", {
          success: Schema.Struct({ id: Schema.String }),
        })
      )
    );

    expect(() => deriveAdministrationOperationTools(api)).toThrow(
      /declares no administration operation/
    );
  });

  test("skips CLI-only endpoints", () => {
    const api = apiWith(
      HttpApiGroup.make("cli").add(
        HttpApiEndpoint.get("getInfo", "/info", {
          success: Schema.Struct({ token: Secret }),
        }).annotate(CliOnly, { reason: "test" })
      )
    );

    expect(deriveAdministrationOperationTools(api)).toEqual([]);
  });

  test("refuses arguments that collide across the path, query and payload", () => {
    const api = apiWith(
      HttpApiGroup.make("administration").add(
        HttpApiEndpoint.post("updateThing", "/things/:id", {
          params: { id: Schema.String },
          payload: Schema.Struct({ id: Schema.String }),
          success: Schema.Struct({ id: Schema.String }),
        }).annotate(AdministrationOperationBehavior, readOperation)
      )
    );

    expect(() => deriveAdministrationOperationTools(api)).toThrow(
      /colliding arguments/
    );
  });

  test("refuses a preview the operation's arguments can't call", () => {
    const api = apiWith(
      HttpApiGroup.make("administration")
        .add(
          HttpApiEndpoint.get("getThing", "/things/:thingId", {
            params: { thingId: Schema.String },
            success: Schema.Struct({ id: Schema.String }),
          }).annotate(AdministrationOperationBehavior, readOperation)
        )
        .add(
          HttpApiEndpoint.post("deleteThing", "/things/:id/delete", {
            params: { id: Schema.String },
            success: Schema.Struct({ id: Schema.String }),
          }).annotate(
            AdministrationOperationBehavior,
            destructiveOperation({
              idempotent: true,
              preview: readPreview("administration.getThing"),
            })
          )
        )
    );

    expect(() => deriveAdministrationOperationTools(api)).toThrow(
      /can't preview/
    );
  });

  test("refuses a read preview that no read tool serves", () => {
    const deleteThing = (preview: AdministrationOperationReference) =>
      HttpApiEndpoint.post("deleteThing", "/things/:id/delete", {
        params: { id: Schema.String },
        success: Schema.Struct({ id: Schema.String }),
      }).annotate(
        AdministrationOperationBehavior,
        destructiveOperation({
          idempotent: true,
          preview: readPreview(preview),
        })
      );
    const missing = apiWith(
      HttpApiGroup.make("administration").add(
        deleteThing("administration.getThing")
      )
    );
    const destructive = apiWith(
      HttpApiGroup.make("administration")
        .add(deleteThing("administration.resetThing"))
        .add(
          HttpApiEndpoint.post("resetThing", "/things/:id/reset", {
            params: { id: Schema.String },
            success: Schema.Struct({ id: Schema.String }),
          }).annotate(
            AdministrationOperationBehavior,
            destructiveOperation({ idempotent: true })
          )
        )
    );

    for (const api of [missing, destructive]) {
      expect(() => deriveAdministrationOperationTools(api)).toThrow(
        /no read tool serves/
      );
    }
  });

  test("flattens each generic mutation variant into its own tool", () => {
    const Mutation = Schema.Union([
      Schema.Struct({ kind: Schema.Literal("create"), title: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("delete"), id: Schema.String }),
    ]);
    const api = apiWith(
      HttpApiGroup.make("administration").add(
        HttpApiEndpoint.post("mutateThings", "/things/mutations", {
          payload: Schema.Struct({
            requestId: Schema.String,
            mutation: Mutation,
          }),
          success: Schema.Struct({ ok: Schema.Boolean }),
        }).annotate(AdministrationOperationVariants, {
          field: "mutation",
          discriminator: "kind",
          operations: {
            create: { kind: "write", idempotent: true },
            delete: { kind: "destructive", idempotent: true },
          },
        })
      )
    );

    const tools = deriveAdministrationOperationTools(api);

    expect(
      tools.map((tool) => ({
        name: tool.name,
        arguments: [...tool.argumentNames],
      }))
    ).toEqual([
      { name: "admin_things_create", arguments: ["requestId", "title"] },
      {
        name: "admin_things_delete",
        arguments: ["requestId", "id", "confirm"],
      },
    ]);
  });

  test("exposes recipient preview summary and optional preview token on admin_send_campaign", () => {
    const sendTool = administrationOperationTools.find(
      (tool) => tool.reference === "campaigns.sendCampaign"
    );
    const previewTool = administrationOperationTools.find(
      (tool) => tool.reference === "campaigns.previewCampaignRecipients"
    );
    expect(sendTool).toBeDefined();
    expect(previewTool).toBeDefined();
    expect(sendTool?.argumentNames.has("confirmedPreviewToken")).toBe(true);
    expect(sendTool?.requiredArgumentNames.has("confirmedPreviewToken")).toBe(
      false
    );
    expect(sendTool?.behavior).toMatchObject({
      kind: "destructive",
      preview: {
        _tag: "Read",
        operations: ["campaigns.previewCampaignRecipients"],
        confirmationToken: {
          operation: "campaigns.previewCampaignRecipients",
          resultField: "previewToken",
          inputField: "confirmedPreviewToken",
        },
      },
    });
    const previewOutput = JSON.stringify(
      previewTool?.output["~standard"].jsonSchema.input({
        target: "draft-2020-12",
      })
    );
    for (const field of [
      "campaignTitle",
      "campaignPurpose",
      "audienceTitle",
      "totalRecipients",
      "locales",
      "previewToken",
    ]) {
      expect(previewOutput).toContain(`"${field}"`);
    }
  });

  test("exposes readinessBlockers on admin_get_automation and admin_activate_automation previews", () => {
    const getAutomation = administrationOperationTools.find(
      (tool) => tool.reference === "automations.getAutomation"
    );
    const activateAutomation = administrationOperationTools.find(
      (tool) => tool.reference === "automations.activateAutomation"
    );
    expect(getAutomation).toBeDefined();
    expect(activateAutomation).toBeDefined();
    const detailOutput = JSON.stringify(
      getAutomation?.output["~standard"].jsonSchema.input({
        target: "draft-2020-12",
      })
    );
    expect(detailOutput).toContain('"readinessBlockers"');
    expect(activateAutomation?.behavior).toMatchObject({
      kind: "destructive",
      preview: {
        _tag: "Read",
        operations: ["automations.getAutomation"],
      },
    });
  });
});
