import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  administrationOperations,
  WorkspaceAdminApi,
} from "@deskohub/workspace-admin-api";
import { staffApiReference } from "@deskohub/workspace-ports";
import { RequireAdministrator, WorkspaceRpcs } from "@deskohub/workspace-rpc";
import { Option } from "effect";
import {
  administrationChange,
  administrationRpcChange,
  administrationRpcs,
  changedRecordSources,
  isAdministrationRpc,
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

describe("administration changes", () => {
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
