import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  administrationOperations,
  WorkspaceAdminApi,
} from "@deskohub/workspace-admin-api";
import { staffApiReference } from "@deskohub/workspace-ports";
import { RequireAdministrator, WorkspaceRpcs } from "@deskohub/workspace-rpc";
import { Option, type Schema, SchemaAST } from "effect";
import { HttpApi } from "effect/http-api";
import {
  administrationChange,
  administrationRpcChange,
  administrationRpcs,
  changeAnswers,
  changedRecordSources,
  isAdministrationRpc,
  reportsItsVerdict,
  storableRecordId,
} from "./administration-changes";

const administratorRpcs = [...WorkspaceRpcs.requests.values()].filter((rpc) =>
  [...rpc.middlewares].some(({ key }) => key === RequireAdministrator.key)
);
const operations = administrationOperations(WorkspaceAdminApi).flatMap(
  ({ access, reference }) =>
    access._tag === "Operation"
      ? [{ reference, read: access.behavior.kind === "read" }]
      : []
);
const changes = operations.filter(({ read }) => !read);

/** What an RPC's name may start with when it only reads. */
const readName =
  /\.(codesPage|count|customer\w*(Creation|Sections)|dashboard|describe|export|find|get|list|load|preview|sales|search|vouchers)/;

/** Only a `Mutation` answers with the cache tags its write staled. */
const answersAsMutation = ({
  successSchema,
}: (typeof administratorRpcs)[number]) =>
  JSON.stringify(successSchema.ast).includes('"invalidated"');

/**
 * The top-level fields of a change's answer that take one of several fixed
 * values, such as an outcome or whether anything changed.
 */
const varyingFields = (ast: SchemaAST.AST): readonly string[] => {
  const encoded = SchemaAST.toEncoded(ast);
  if (SchemaAST.isUnion(encoded)) return encoded.types.flatMap(varyingFields);
  if (!SchemaAST.isObjects(encoded)) return [];
  const mutated = encoded.propertySignatures.find(
    ({ name }) => name === "result"
  );
  if (mutated) return varyingFields(mutated.type);
  return encoded.propertySignatures
    .filter(
      ({ type }) =>
        SchemaAST.isBoolean(type) ||
        (SchemaAST.isUnion(type) &&
          type.types.filter(SchemaAST.isLiteral).length > 1)
    )
    .map(({ name }) => String(name));
};

/** Each change's answer schemas, by the operation or its variants' parent. */
const answerSchemas = () => {
  const schemas: (readonly [string, Schema.Top])[] = administratorRpcs.flatMap(
    ({ _tag, successSchema }) =>
      isAdministrationRpc(_tag) && administrationRpcs[_tag] !== "read"
        ? [[staffApiReference(_tag), successSchema] as const]
        : []
  );
  HttpApi.reflect(WorkspaceAdminApi, {
    onGroup: () => undefined,
    onEndpoint: ({ endpoint, group }) => {
      for (const success of endpoint.success) {
        schemas.push([`${group.identifier}.${endpoint.identifier}`, success]);
      }
    },
  });
  return schemas;
};

/** Fields that describe the record an answer returns, not what was done. */
const recordFields = new Map([
  ["administration.mutateDiscounts", ["kind"]],
  ["campaigns.createCampaign", ["purpose", "delivery", "status"]],
  ["campaigns.updateCampaign", ["purpose", "delivery", "status"]],
  ["campaigns.duplicateCampaign", ["purpose", "delivery", "status"]],
  ["automations.updateAutomationFlow", ["status", "pendingChanges"]],
]);

describe("administration changes", () => {
  test("report their verdict when their answer can say that nothing changed", () => {
    const silent = answerSchemas().flatMap(([reference, schema]) => {
      const trusted = Object.entries(changeAnswers)
        .filter(
          ([operation, answer]) =>
            (operation === reference ||
              operation.startsWith(`${reference}.`)) &&
            answer === "changes-or-fails"
        )
        .map(([operation]) => operation);
      const described = recordFields.get(reference) ?? [];
      const outcomes = varyingFields(schema.ast).filter(
        (field) => !described.includes(field)
      );
      return outcomes.length > 0
        ? trusted.map((operation) => ({ operation, outcomes }))
        : [];
    });

    // The walk sees outcomes behind a `Mutation` and in a plain answer.
    const seen = new Map(
      answerSchemas().map(([reference, { ast }]) => [
        reference,
        varyingFields(ast),
      ])
    );
    expect(seen.get("administration.cancelReservation")).toContain("outcome");
    expect(seen.get("AdminPasses.changePass")).toEqual(["status"]);
    expect(silent).toEqual([]);
  });

  test("hold an operation nobody classified to report its verdict", () => {
    expect(reportsItsVerdict("administration.notInTheCatalogue")).toBe(true);
  });

  test("classify every RPC an administrator can call", () => {
    expect(administratorRpcs.length).toBeGreaterThan(0);
    expect(
      administratorRpcs
        .map(({ _tag }) => _tag)
        .filter((tag) => !isAdministrationRpc(tag))
    ).toEqual([]);
  });

  test("never call an RPC a read when its contract or its API twin changes something", () => {
    const changing = new Set<string>(changes.map(({ reference }) => reference));
    const reads = administratorRpcs.filter(
      ({ _tag }) =>
        isAdministrationRpc(_tag) && administrationRpcs[_tag] === "read"
    );

    expect(
      administratorRpcs.filter(answersAsMutation).map(({ _tag }) => _tag)
    ).toContain("AdminDiscounts.mutate");
    expect(
      reads
        .filter(
          (rpc) =>
            answersAsMutation(rpc) ||
            changing.has(staffApiReference(rpc._tag)) ||
            !readName.test(rpc._tag)
        )
        .map(({ _tag }) => _tag)
    ).toEqual([]);
  });

  test("say where the changed record comes from for every change dhw and assistants can make", () => {
    expect(
      changes
        .map(({ reference }) => reference)
        .filter((reference) => !Object.hasOwn(changedRecordSources, reference))
    ).toEqual([]);
  });

  test("say it for every change only the website can make", () => {
    const named = Object.entries(administrationRpcs)
      .filter(([, classified]) => classified === "change")
      .map(([tag]) => staffApiReference(tag));

    expect(named.length).toBeGreaterThan(0);
    expect(
      named.filter(
        (reference) => !Object.hasOwn(changedRecordSources, reference)
      )
    ).toEqual([]);
  });

  test("name the record a request addresses, under the operation the API uses", () => {
    const codeId = "01980000-0000-7000-8000-0000000000c1";
    const mutation = { kind: "delete-code", id: codeId } as const;

    expect(
      administrationRpcChange("AdminDiscounts.mutate", { mutation }).change
    ).toEqual(
      Option.some({
        operation: "administration.mutateDiscounts.delete-code",
        changedRecordId: codeId,
      })
    );
    expect(
      administrationRpcChange("AdminAccess.revokeAdministrator", {
        accountId: codeId,
      }).change
    ).toEqual(
      Option.some({
        operation: "administrators.revokeAdministrator",
        changedRecordId: codeId,
      })
    );
  });

  test("tell a campaign operation's reads from its changes", () => {
    const campaignId = "01980000-0000-7000-8000-0000000000c2";
    const run = (operation: string) =>
      administrationRpcChange("AdminCampaigns.runOperation", {
        operation,
        input: { campaignId },
      }).change;

    expect(run("getCampaign")).toEqual(Option.none());
    expect(run("sendCampaign")).toEqual(
      Option.some({
        operation: "campaigns.sendCampaign",
        changedRecordId: campaignId,
      })
    );
    expect(run("pauseAutomation")).toEqual(
      Option.some({
        operation: "automations.pauseAutomation",
        changedRecordId: campaignId,
      })
    );
    expect(Option.isSome(run("notInTheRegistry"))).toBe(true);
  });

  test("store only what looks like an ID", () => {
    expect(storableRecordId(testEmailAddress("record"))).toBeNull();
    expect(storableRecordId("Two words")).toBeNull();
    expect(storableRecordId({ id: "nested" })).toBeNull();
    expect(
      administrationChange("administration.cancelReservation", {
        reservationId: testEmailAddress("record"),
      }).changedRecordId
    ).toBeNull();
    expect(
      administrationChange("AdminCli.approveAuthentication", {
        code: "synthetic-login-code",
      }).changedRecordId
    ).toBeNull();
  });
});
