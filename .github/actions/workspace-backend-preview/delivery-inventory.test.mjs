import assert from "node:assert/strict";
import { test } from "node:test";
import {
  previewAccountLogicalIds,
  previewDeliveryStep,
  previewFoundationSecrets,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deliveryPolicy, expectedDelivery } from "./delivery-inventory.mjs";

// A drained PR just after the API service disappears. The two containers
// have different generations and different policies, even with the same readers.
const { database, settings } = previewFoundationSecrets;
const version = { version: "1", createTime: "2026-12-15T10:38:00Z", etag: '"version-one"' };
const initial = () => {
  const ids = [
    ...Object.values(previewAccountLogicalIds),
    database.secret, ...Object.values(database.accessors),
    settings.secret, ...Object.values(settings.accessors),
  ];
  const generations = Object.fromEntries(ids.map((id, i) => [id, String(20 + i)]));
  const accounts = Object.fromEntries(Object.entries(previewAccountLogicalIds)
    .map(([role, id]) => [role, { generation: generations[id] }]));
  return {
    foundation: {
      generations: { ...generations }, accounts,
      database: { generation: generations[database.secret], etag: '"database"' }, access: "AQI=",
      settings: { generation: generations[settings.secret], etag: '"settings"' }, settingsAccess: "AwQ=",
      settingsVersion: version,
    },
    services: { generations: {}, grants: {} }, generations,
  };
};

test("each secret keeps its own policy receipt, version and row until its deletion", () => {
  const stage = initial();
  const original = structuredClone(stage);
  let gen = 100;
  const advance = (current, name, etag, next) => {
    const step = previewDeliveryStep(name);
    assert.equal(deliveryPolicy(current, step), etag);
    const generations = { ...current.generations };
    for (const { logicalId, parents } of step.rows) {
      delete generations[logicalId];
      for (const parent of parents) generations[parent] = String(++gen);
    }
    const result = next ? { generations, policyEtag: next } : { generations };
    if (next) {
      assert.equal(expectedDelivery(current, { generations, policyEtag: etag }, step), undefined);
      const stale = { ...generations, [step.rows[0].parents[0]]: current.generations[step.rows[0].parents[0]] };
      assert.equal(expectedDelivery(current, { generations: stale, policyEtag: next }, step), undefined);
    }
    const after = expectedDelivery(current, result, step);
    assert.deepEqual(after.generations, after.foundation.generations);
    return after;
  };
  const noDatabaseReaders = advance(stage, "database-access", "AQI=", "BQY=");
  const onlySettings = advance(noDatabaseReaders, "database-secret", "BQY=");
  assert.equal(Object.hasOwn(onlySettings.foundation, "database"), false);
  assert.equal(Object.hasOwn(onlySettings.foundation, "access"), false);
  assert.deepEqual(onlySettings.foundation.settings, stage.foundation.settings);
  assert.deepEqual(onlySettings.foundation.settingsVersion, version);
  const empty = advance(onlySettings, "settings-access", "AwQ=", "Bwg=");
  assert.notEqual(empty.foundation.settings.generation, stage.foundation.settings.generation);
  assert.equal(empty.foundation.settings.generation, empty.generations[settings.secret]);
  assert.deepEqual(empty.foundation.settingsVersion, version);
  const removed = advance(empty, "settings-secret", "Bwg=");
  for (const field of ["settings", "settingsAccess", "settingsVersion"]) {
    assert.equal(Object.hasOwn(removed.foundation, field), false);
  }
  assert.deepEqual(stage, original);
});
