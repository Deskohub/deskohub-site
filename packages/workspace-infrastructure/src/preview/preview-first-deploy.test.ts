import { expect, test } from "bun:test";
import { Member, ServiceAccount } from "@alchemy.run/gcp/IAM";
import { freshCreation, unchangedResource } from "./preview-first-deploy";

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

test("a drift repair cannot count as a fresh creation", () => {
  const account = { Type: ServiceAccount.Type, Adopt: false };
  const repair = {
    state: undefined,
    drift: { expected: {}, actual: undefined, missing: true },
  };
  expect(freshCreation(account, repair)).toBe(false);
});

test("an earlier resource must be an unmodified creation with adoption disabled", () => {
  const resource = { Adopt: false };
  const existing = { state: { status: "created" } } as const;
  expect(unchangedResource(resource, existing)).toBe(true);
  for (const Adopt of [true, undefined]) {
    expect(unchangedResource({ Adopt }, existing)).toBe(false);
  }
  expect(unchangedResource(resource, { state: { status: "updated" } })).toBe(
    false
  );
  expect(
    unchangedResource(resource, { ...existing, renamedFrom: ["Other"] })
  ).toBe(false);
  expect(
    unchangedResource(resource, {
      ...existing,
      adoptionBlocked: "migrated-fqn",
    })
  ).toBe(false);
  expect(
    unchangedResource(resource, {
      ...existing,
      drift: { expected: {}, actual: {} },
    })
  ).toBe(false);
});

test("only prechecked members may skip the deferred ownership probe", () => {
  const member = { Type: Member.Type, Adopt: false };
  const creation = { state: undefined };
  expect(freshCreation(member, creation, "checked")).toBe(true);
  expect(freshCreation({ ...member, Adopt: true }, creation, "checked")).toBe(
    false
  );
  expect(
    freshCreation(
      member,
      { ...creation, deferredAdoption: { adopt: false } },
      "checked"
    )
  ).toBe(false);
  expect(
    freshCreation(
      member,
      { ...creation, deferredAdoption: { adopt: true } },
      "checked"
    )
  ).toBe(false);
});
