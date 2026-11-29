import { expect, test } from "bun:test";
import * as AdminApi from "@deskohub/workspace-admin-api";
import { Schema } from "effect";
import {
  AdministrationStandaloneAccessCodeCreationOutcome,
  CreateStandaloneAccessCodeRequest,
} from "./standalone-access-codes";

const attemptId = "01900000-0000-7000-8000-000000000005";
const input = {
  name: "Synthetic guest",
  startsAt: "2026-11-30T10:00",
  endsAt: "2026-11-30T12:00",
};
const result = {
  attemptId,
  providerCredentialId: "synthetic-credential",
  name: input.name,
  startsAt: input.startsAt,
  endsAt: input.endsAt,
  issuedAt: "2026-11-29T10:00:00.000Z",
};

const accepts = <Value>(schema: Schema.Decoder<unknown>, value: Value) =>
  Schema.decodeUnknownOption(schema)(value)._tag;

test("mirrors the admin API's standalone access-code request schema", () => {
  for (const sample of [
    input,
    { ...input, name: " " },
    { ...input, name: "x".repeat(61) },
    { ...input, startsAt: "2026-11-30T10:30" },
    { ...input, endsAt: "2026-11-30T10:00" },
    { ...input, endsAt: "2027-01-30T10:00" },
    { ...input, startsAt: "2027-03-28T02:00", endsAt: "2027-03-28T04:00" },
    { ...input, startsAt: "2026-11-30T10:00Z" },
  ]) {
    expect(
      accepts(CreateStandaloneAccessCodeRequest, { attemptId, ...sample })
    ).toBe(
      accepts(
        Schema.Struct({
          attemptId: AdminApi.AdministrationStandaloneAccessCodeAttemptId,
          ...AdminApi.AdministrationStandaloneAccessCodeCreateInput.fields,
        }),
        { attemptId, ...sample }
      )
    );
  }
});

test("mirrors the admin API's standalone access-code outcome schema", () => {
  for (const sample of [
    { ...result, outcome: "created", pin: "1234567" },
    { ...result, outcome: "created", pin: "123" },
    { ...result, outcome: "already-created" },
    { ...result, outcome: "already-created", issuedAt: "yesterday" },
    { ...result, outcome: "already-created", attemptId: "not-a-uuid" },
    { ...result, outcome: "already-created", providerCredentialId: "" },
  ]) {
    expect(
      accepts(AdministrationStandaloneAccessCodeCreationOutcome, sample)
    ).toBe(
      accepts(
        AdminApi.AdministrationStandaloneAccessCodeCreationOutcome,
        sample
      )
    );
  }
});
