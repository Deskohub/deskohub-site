import { expect, test } from "bun:test";
import { Member, ServiceAccount } from "@alchemy.run/gcp/IAM";
import { freshCreation } from "./preview-first-deploy";

test("requires explicit no-adoption at registration and again for a deferred member", () => {
  const account = { Type: ServiceAccount.Type, Adopt: false };
  const grant = { Type: Member.Type, Adopt: false };
  const create = { state: undefined };
  const deferred = { ...create, deferredAdoption: { adopt: false } };
  expect(freshCreation(account, create)).toBe(true);
  expect(freshCreation(grant, deferred)).toBe(true);
  for (const Adopt of [true, undefined]) {
    expect(freshCreation({ ...account, Adopt }, create)).toBe(false);
    expect(freshCreation({ ...grant, Adopt }, deferred)).toBe(false);
  }
  expect(freshCreation(grant, create)).toBe(false);
  expect(
    freshCreation(grant, { ...create, deferredAdoption: { adopt: true } })
  ).toBe(false);
  expect(freshCreation(account, deferred)).toBe(false);
  expect(freshCreation(account, { ...create, renamedFrom: ["Other"] })).toBe(
    false
  );
  expect(
    freshCreation(account, { ...create, adoptionBlocked: "migrated-fqn" })
  ).toBe(false);
});
