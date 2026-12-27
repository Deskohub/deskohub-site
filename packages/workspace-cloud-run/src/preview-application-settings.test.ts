import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
  decodePreviewApplicationSettings,
  generatePreviewApplicationSettings,
  isPreviewApplicationSetting,
  previewApplicationSettingsVariable,
} from "./preview-application-settings.mjs";
import {
  deskohubRepositoryId,
  previewEnvironmentId,
} from "./preview-environment.mjs";

const envIdFor = (prNumber: number) =>
  previewEnvironmentId({ repositoryId: deskohubRepositoryId, prNumber });

const pr1878 = envIdFor(1878);
const pr1879 = envIdFor(1879);
const otherRepoEnvId = previewEnvironmentId({
  repositoryId: 999,
  prNumber: 1878,
});

const expectedSchema = "workspace-preview-application-settings/v1";
const expectedSettingsKeys = [
  "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
  "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1",
  "BETTER_AUTH_SECRETS",
  "CHECKOUT_PAY_STATE_KEYS",
  "RESERVATION_ACCESS_TOKEN_SECRET",
] as const;

const canonicalSecretPattern = /^[A-Za-z0-9_-]{43}$/;
const accountingKeyIdPattern = /^[A-Z][A-Z0-9_]{2,31}$/;

const untypedGenerate = (...args: unknown[]): unknown =>
  Reflect.apply(generatePreviewApplicationSettings, undefined, args);
const untypedDecode = (...args: unknown[]): unknown =>
  Reflect.apply(decodePreviewApplicationSettings, undefined, args);

const makeDistinctSecret = (seedByte: number) => {
  const bytes = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = (seedByte * 37 + i * 17 + 11) & 0xff;
  }
  return bytes.toString("base64url");
};

const syntheticSettings = (
  overrides: Partial<
    Record<(typeof expectedSettingsKeys)[number], string | number>
  > = {}
) => ({
  ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "PREVIEW_V1",
  ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: makeDistinctSecret(1),
  BETTER_AUTH_SECRETS: `1:${makeDistinctSecret(2)}`,
  CHECKOUT_PAY_STATE_KEYS: `v1:${makeDistinctSecret(3)}`,
  RESERVATION_ACCESS_TOKEN_SECRET: makeDistinctSecret(4),
  ...overrides,
});

const canonicalRecord = (
  environmentId: string = pr1878,
  settings: Partial<Record<string, string | number>> = syntheticSettings(),
  schema: string = expectedSchema
) =>
  JSON.stringify({
    schema,
    environment_id: environmentId,
    settings,
  });

const assertCanonical32ByteBase64Url = (raw: string) => {
  expect(canonicalSecretPattern.test(raw)).toBe(true);
  expect(new Set(raw).size).toBeGreaterThanOrEqual(8);
  const decoded = Buffer.from(raw, "base64url");
  expect(decoded.byteLength).toBe(32);
  expect(decoded.toString("base64url")).toBe(raw);
};

const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
let consoleSpies: ReturnType<typeof spyOn>[] = [];
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  consoleSpies = consoleMethods.map((method) =>
    spyOn(console, method).mockImplementation(() => undefined)
  );
  originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    () => {
      throw new Error("global fetch must never be called");
    },
    { preconnect: () => undefined }
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const spy of consoleSpies) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

describe("preview application settings contract", () => {
  test("exports the canonical settings environment variable name", () => {
    expect(previewApplicationSettingsVariable).toBe(
      "WORKSPACE_PREVIEW_APPLICATION_SETTINGS"
    );
  });

  test("identifies each individual setting and every accounting key outside the combined record", () => {
    const record = decodePreviewApplicationSettings(
      generatePreviewApplicationSettings(pr1878),
      pr1878
    );
    if (!record) throw new Error("Missing synthetic settings");
    for (const key of Object.keys(record)) {
      expect(isPreviewApplicationSetting(key), key).toBe(true);
    }
    expect(
      isPreviewApplicationSetting("ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_OLD")
    ).toBe(true);
    expect(
      isPreviewApplicationSetting(previewApplicationSettingsVariable)
    ).toBe(false);
    expect(isPreviewApplicationSetting("DATABASE_URL")).toBe(false);
  });

  test("generates a strictly bounded canonical JSON string and decodes to a frozen exact 5-key mapping", () => {
    for (const prNumber of [1, 1878, 999_999_999]) {
      const envId = envIdFor(prNumber);
      const text = generatePreviewApplicationSettings(envId);
      expect(text).toBeString();
      expect(Buffer.byteLength(text, "utf8")).toBe(text.length);
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThanOrEqual(1024);

      const parsed = JSON.parse(text);
      expect(Object.keys(parsed)).toEqual([
        "schema",
        "environment_id",
        "settings",
      ]);
      expect(parsed.schema).toBe(expectedSchema);
      expect(parsed.environment_id).toBe(envId);
      expect(Object.keys(parsed.settings)).toEqual([...expectedSettingsKeys]);

      const decoded = decodePreviewApplicationSettings(text, envId);
      expect(decoded).toBeDefined();
      if (!decoded) throw new Error("expected decoded settings");
      expect(Object.isFrozen(decoded)).toBe(true);
      expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
      expect(Object.keys(decoded)).toEqual([...expectedSettingsKeys]);

      // Consumer format verification for all five exact config names.
      expect(decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID).toBe(
        "PREVIEW_V1"
      );
      expect(
        accountingKeyIdPattern.test(
          decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID
        )
      ).toBe(true);

      expect(decoded.BETTER_AUTH_SECRETS.startsWith("1:")).toBe(true);
      expect(decoded.BETTER_AUTH_SECRETS.includes(",")).toBe(false);
      const authRaw = decoded.BETTER_AUTH_SECRETS.slice(2);
      assertCanonical32ByteBase64Url(authRaw);

      expect(decoded.CHECKOUT_PAY_STATE_KEYS.startsWith("v1:")).toBe(true);
      expect(decoded.CHECKOUT_PAY_STATE_KEYS.includes(",")).toBe(false);
      const payStateRaw = decoded.CHECKOUT_PAY_STATE_KEYS.slice(3);
      assertCanonical32ByteBase64Url(payStateRaw);

      const accountingRaw = decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1;
      assertCanonical32ByteBase64Url(accountingRaw);

      const reservationRaw = decoded.RESERVATION_ACCESS_TOKEN_SECRET;
      assertCanonical32ByteBase64Url(reservationRaw);
      expect(Buffer.byteLength(reservationRaw, "utf8")).toBeGreaterThanOrEqual(
        32
      );

      // All four generated secrets are pairwise distinct.
      expect(
        new Set([authRaw, payStateRaw, accountingRaw, reservationRaw]).size
      ).toBe(4);
    }
  });

  test("isolates separate generations and sibling PRs and ignores process.env", () => {
    const envKeys = [
      previewApplicationSettingsVariable,
      ...expectedSettingsKeys,
    ] as const;
    const saved = new Map<string, string | undefined>();
    const sentinels = new Map<string, string>([
      [
        previewApplicationSettingsVariable,
        canonicalRecord(pr1878, syntheticSettings()),
      ],
      ["BETTER_AUTH_SECRETS", `1:${makeDistinctSecret(91)}`],
      ["CHECKOUT_PAY_STATE_KEYS", `v1:${makeDistinctSecret(92)}`],
      ["ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID", "K202608"],
      ["ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1", makeDistinctSecret(93)],
      ["RESERVATION_ACCESS_TOKEN_SECRET", makeDistinctSecret(94)],
    ]);
    for (const key of envKeys) {
      saved.set(key, Reflect.get(process.env, key));
      Reflect.set(process.env, key, sentinels.get(key));
    }

    try {
      const firstA = generatePreviewApplicationSettings(pr1878);
      const firstB = generatePreviewApplicationSettings(pr1878);
      const second = generatePreviewApplicationSettings(pr1879);

      expect(new Set([firstA, firstB, second]).size).toBe(3);

      const decodedA = decodePreviewApplicationSettings(firstA, pr1878);
      const decodedB = decodePreviewApplicationSettings(firstB, pr1878);
      const decodedSecond = decodePreviewApplicationSettings(second, pr1879);
      expect(decodedA).toBeDefined();
      expect(decodedB).toBeDefined();
      expect(decodedSecond).toBeDefined();
      if (!decodedA || !decodedB || !decodedSecond) {
        throw new Error("expected valid decoded settings");
      }

      // Cross-PR drift is rejected.
      expect(decodePreviewApplicationSettings(firstA, pr1879)).toBeUndefined();
      expect(decodePreviewApplicationSettings(second, pr1878)).toBeUndefined();

      // Every raw secret across all three generations is independent.
      const allRawSecrets = [decodedA, decodedB, decodedSecond].flatMap(
        (entry) => [
          entry.BETTER_AUTH_SECRETS.slice(2),
          entry.CHECKOUT_PAY_STATE_KEYS.slice(3),
          entry.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
          entry.RESERVATION_ACCESS_TOKEN_SECRET,
        ]
      );
      expect(new Set(allRawSecrets).size).toBe(12);

      // No sentinel from process.env appears in any generated string.
      for (const generated of [firstA, firstB, second]) {
        for (const sentinel of sentinels.values()) {
          expect(generated.includes(sentinel)).toBe(false);
        }
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else Reflect.set(process.env, key, value);
      }
    }
  });

  test("validates environmentId without invoking getters or coercion and throws a generic error on generate", () => {
    const valid = generatePreviewApplicationSettings(pr1878);
    let trapInvoked = false;
    const recordTrap = () => {
      trapInvoked = true;
    };

    const coercibleToString = {
      toString() {
        recordTrap();
        return pr1878;
      },
    };
    const coerciblePrimitive = {
      [Symbol.toPrimitive]() {
        recordTrap();
        return pr1878;
      },
    };
    const proxied = new Proxy(
      {},
      {
        get() {
          recordTrap();
          return pr1878;
        },
      }
    );
    const boxedString = new String(pr1878);

    const invalidStringEnvIds: readonly string[] = [
      "",
      " ",
      "1878",
      otherRepoEnvId,
      "wp-000000-1878",
      "wp-a272a6-0",
      "wp-a272a6-01878",
      "wp-a272a6-1000000000",
      "WP-A272A6-1878",
      ` ${pr1878}`,
      `${pr1878} `,
      `${pr1878}-settings`,
      "https://example.invalid/wp-a272a6-1878",
      "postgres://user:pass@host/db",
      "feat/pr-1878",
    ];

    for (const candidate of invalidStringEnvIds) {
      let caught: unknown;
      try {
        generatePreviewApplicationSettings(candidate);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      if (caught instanceof Error && candidate.length > 3) {
        expect(caught.message.includes(candidate)).toBe(false);
      }
      expect(
        decodePreviewApplicationSettings(valid, candidate)
      ).toBeUndefined();
    }

    const invalidNonStringEnvIds: readonly unknown[] = [
      undefined,
      null,
      1878,
      true,
      Symbol("env"),
      [],
      {},
      boxedString,
      coercibleToString,
      coerciblePrimitive,
      proxied,
    ];

    for (const candidate of invalidNonStringEnvIds) {
      expect(() => untypedGenerate(candidate)).toThrow(Error);
      expect(untypedDecode(valid, candidate)).toBeUndefined();
    }

    // Wrong arity is rejected for both functions.
    expect(() => untypedGenerate()).toThrow(Error);
    expect(() => untypedGenerate(pr1878, "extra")).toThrow(Error);
    expect(untypedDecode()).toBeUndefined();
    expect(untypedDecode(valid)).toBeUndefined();
    expect(untypedDecode(valid, pr1878, "extra")).toBeUndefined();

    // Non-string text inputs never invoke getters or coercion.
    for (const badText of [
      undefined,
      null,
      42,
      true,
      new TextEncoder().encode(valid),
      new String(valid),
      {
        toString() {
          recordTrap();
          return valid;
        },
      },
      {
        [Symbol.toPrimitive]() {
          recordTrap();
          return valid;
        },
      },
      new Proxy(
        {},
        {
          get() {
            recordTrap();
            return valid;
          },
        }
      ),
    ]) {
      expect(untypedDecode(badText, pr1878)).toBeUndefined();
    }

    expect(trapInvoked).toBe(false);
  });

  test("rejects duplicate secret content across any pair of fields and duplicate JSON keys", () => {
    const validRecord = canonicalRecord(pr1878, syntheticSettings());
    expect(decodePreviewApplicationSettings(validRecord, pr1878)).toBeDefined();

    const shared = makeDistinctSecret(55);
    const duplicateCases = [
      syntheticSettings({
        BETTER_AUTH_SECRETS: `1:${shared}`,
        CHECKOUT_PAY_STATE_KEYS: `v1:${shared}`,
      }),
      syntheticSettings({
        BETTER_AUTH_SECRETS: `1:${shared}`,
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: shared,
      }),
      syntheticSettings({
        BETTER_AUTH_SECRETS: `1:${shared}`,
        RESERVATION_ACCESS_TOKEN_SECRET: shared,
      }),
      syntheticSettings({
        CHECKOUT_PAY_STATE_KEYS: `v1:${shared}`,
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: shared,
      }),
      syntheticSettings({
        CHECKOUT_PAY_STATE_KEYS: `v1:${shared}`,
        RESERVATION_ACCESS_TOKEN_SECRET: shared,
      }),
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: shared,
        RESERVATION_ACCESS_TOKEN_SECRET: shared,
      }),
    ];

    for (const settings of duplicateCases) {
      expect(
        decodePreviewApplicationSettings(
          canonicalRecord(pr1878, settings),
          pr1878
        )
      ).toBeUndefined();
    }

    // Duplicate JSON keys at top level or inside settings.
    const dupTopKey = validRecord.replace(
      `"schema":"${expectedSchema}"`,
      `"schema":"${expectedSchema}","schema":"${expectedSchema}"`
    );
    const dupSettingKey = validRecord.replace(
      `"ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID":"PREVIEW_V1"`,
      `"ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID":"PREVIEW_V1","ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID":"PREVIEW_V1"`
    );
    expect(decodePreviewApplicationSettings(dupTopKey, pr1878)).toBeUndefined();
    expect(
      decodePreviewApplicationSettings(dupSettingKey, pr1878)
    ).toBeUndefined();
  });

  test("rejects schema drift, shape changes, extra fields, and non-canonical encodings", () => {
    const baseSettings = syntheticSettings();
    const valid = canonicalRecord(pr1878, baseSettings);
    expect(decodePreviewApplicationSettings(valid, pr1878)).toBeDefined();

    // Schema and environment_id drift.
    for (const drifted of [
      canonicalRecord(
        pr1878,
        baseSettings,
        "workspace-preview-application-settings/v2"
      ),
      canonicalRecord(pr1878, baseSettings, "workspace-preview-environment/v1"),
      canonicalRecord(pr1878, baseSettings, ""),
      canonicalRecord(pr1879, baseSettings),
      canonicalRecord(otherRepoEnvId, baseSettings),
      JSON.stringify({ environment_id: pr1878, settings: baseSettings }),
      JSON.stringify({ schema: expectedSchema, settings: baseSettings }),
      JSON.stringify({ schema: expectedSchema, environment_id: pr1878 }),
      JSON.stringify({
        schema: expectedSchema,
        environment_id: pr1878,
        settings: baseSettings,
        origin: "https://preview.example",
      }),
      JSON.stringify({
        schema: expectedSchema,
        environment_id: pr1878,
        settings: baseSettings,
        branch: "feat/x",
      }),
      JSON.stringify({
        schema: expectedSchema,
        environment_id: pr1878,
        settings: baseSettings,
        database_url: "postgres://synthetic",
      }),
      `{"__proto__":{},"schema":"${expectedSchema}","environment_id":"${pr1878}","settings":${JSON.stringify(baseSettings)}}`,
    ]) {
      expect(decodePreviewApplicationSettings(drifted, pr1878)).toBeUndefined();
    }

    // Missing or extra keys inside settings.
    for (const key of expectedSettingsKeys) {
      const missing = { ...baseSettings };
      Reflect.deleteProperty(missing, key);
      expect(
        decodePreviewApplicationSettings(
          canonicalRecord(pr1878, missing),
          pr1878
        )
      ).toBeUndefined();
    }
    expect(
      decodePreviewApplicationSettings(
        canonicalRecord(pr1878, {
          ...baseSettings,
          DATABASE_URL: "postgres://x",
        }),
        pr1878
      )
    ).toBeUndefined();
    expect(
      decodePreviewApplicationSettings(
        canonicalRecord(pr1878, {
          ...baseSettings,
          WORKSPACE_PUBLIC_ORIGIN: "https://x.test",
        }),
        pr1878
      )
    ).toBeUndefined();

    // Non-canonical JSON representations of the same semantic data.
    const parsed = JSON.parse(valid);
    const reorderedTop = JSON.stringify({
      environment_id: parsed.environment_id,
      schema: parsed.schema,
      settings: parsed.settings,
    });
    const reorderedSettings = JSON.stringify({
      schema: parsed.schema,
      environment_id: parsed.environment_id,
      settings: Object.fromEntries(Object.entries(parsed.settings).reverse()),
    });
    const escapedChar = valid.replace("PREVIEW_V1", "\\u0050REVIEW_V1");

    for (const nonCanonical of [
      ` ${valid}`,
      `${valid} `,
      `${valid}\n`,
      `\uFEFF${valid}`,
      JSON.stringify(parsed, null, 2),
      valid.replace(":", ": "),
      reorderedTop,
      reorderedSettings,
      escapedChar,
    ]) {
      expect(
        decodePreviewApplicationSettings(nonCanonical, pr1878)
      ).toBeUndefined();
    }
  });

  test("rejects damaged, weak, non-canonical base64url, oversized, or legacy single-setting inputs with no fallback", () => {
    const weakSecret = Buffer.alloc(32, 0).toString("base64url");
    // Flip the unused bottom 2 bits on the 43rd base64url character to produce non-canonical base64url.
    const canonicalRaw = makeDistinctSecret(7);
    const lastChar = canonicalRaw.slice(-1);
    const nonCanonicalLastChar = lastChar === "A" ? "B" : "B";
    const nonCanonicalRaw =
      canonicalRaw.slice(0, 42) +
      (lastChar === nonCanonicalLastChar ? "D" : nonCanonicalLastChar);
    expect(
      Buffer.from(nonCanonicalRaw, "base64url").toString("base64url")
    ).not.toBe(nonCanonicalRaw);

    const stdBase64 = Buffer.alloc(32, 0xfb).toString("base64").slice(0, 43);
    const padded = `${canonicalRaw}=`;
    const shortRaw = canonicalRaw.slice(0, 42);
    const longRaw = `${canonicalRaw}A`;

    const invalidSettingsCases = [
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
      }),
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "PREVIEW_V2",
      }),
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "preview_v1",
      }),
      syntheticSettings({ ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "" }),
      syntheticSettings({ BETTER_AUTH_SECRETS: canonicalRaw }),
      syntheticSettings({ BETTER_AUTH_SECRETS: `2:${canonicalRaw}` }),
      syntheticSettings({ BETTER_AUTH_SECRETS: `v1:${canonicalRaw}` }),
      syntheticSettings({
        BETTER_AUTH_SECRETS: `1:${canonicalRaw},2:${makeDistinctSecret(8)}`,
      }),
      syntheticSettings({ BETTER_AUTH_SECRETS: `1:${weakSecret}` }),
      syntheticSettings({ BETTER_AUTH_SECRETS: `1:${nonCanonicalRaw}` }),
      syntheticSettings({ BETTER_AUTH_SECRETS: `1:${stdBase64}` }),
      syntheticSettings({ BETTER_AUTH_SECRETS: `1:${padded}` }),
      syntheticSettings({ BETTER_AUTH_SECRETS: `1:${shortRaw}` }),
      syntheticSettings({ BETTER_AUTH_SECRETS: `1:${longRaw}` }),
      syntheticSettings({ CHECKOUT_PAY_STATE_KEYS: canonicalRaw }),
      syntheticSettings({ CHECKOUT_PAY_STATE_KEYS: `1:${canonicalRaw}` }),
      syntheticSettings({ CHECKOUT_PAY_STATE_KEYS: `v2:${canonicalRaw}` }),
      syntheticSettings({
        CHECKOUT_PAY_STATE_KEYS: `v1:${canonicalRaw},v2:${makeDistinctSecret(9)}`,
      }),
      syntheticSettings({ CHECKOUT_PAY_STATE_KEYS: `v1:${weakSecret}` }),
      syntheticSettings({ CHECKOUT_PAY_STATE_KEYS: `v1:${nonCanonicalRaw}` }),
      syntheticSettings({ CHECKOUT_PAY_STATE_KEYS: `v1:${stdBase64}` }),
      syntheticSettings({ CHECKOUT_PAY_STATE_KEYS: `v1:${padded}` }),
      syntheticSettings({ CHECKOUT_PAY_STATE_KEYS: `v1:${shortRaw}` }),
      syntheticSettings({ CHECKOUT_PAY_STATE_KEYS: `v1:${longRaw}` }),
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: `1:${canonicalRaw}`,
      }),
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: weakSecret,
      }),
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: nonCanonicalRaw,
      }),
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: stdBase64,
      }),
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: padded,
      }),
      syntheticSettings({
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: shortRaw,
      }),
      syntheticSettings({
        RESERVATION_ACCESS_TOKEN_SECRET: `1:${canonicalRaw}`,
      }),
      syntheticSettings({ RESERVATION_ACCESS_TOKEN_SECRET: weakSecret }),
      syntheticSettings({ RESERVATION_ACCESS_TOKEN_SECRET: nonCanonicalRaw }),
      syntheticSettings({ RESERVATION_ACCESS_TOKEN_SECRET: stdBase64 }),
      syntheticSettings({ RESERVATION_ACCESS_TOKEN_SECRET: padded }),
      syntheticSettings({ RESERVATION_ACCESS_TOKEN_SECRET: shortRaw }),
      syntheticSettings({ RESERVATION_ACCESS_TOKEN_SECRET: 12345 }),
    ];

    for (const settings of invalidSettingsCases) {
      expect(
        decodePreviewApplicationSettings(
          canonicalRecord(pr1878, settings),
          pr1878
        )
      ).toBeUndefined();
    }

    // Legacy single-setting value, damaged JSON, and oversized inputs: no fallback.
    const valid = generatePreviewApplicationSettings(pr1878);
    for (const badInput of [
      `1:${makeDistinctSecret(12)}`,
      "",
      "{",
      "null",
      "[]",
      "true",
      "42",
      `"${valid.replaceAll('"', '\\"')}"`,
      valid.slice(0, -1),
      `${valid}${" ".repeat(1024)}`,
      " ".repeat(64 * 1024),
      "é".repeat(600),
    ]) {
      expect(
        decodePreviewApplicationSettings(badInput, pr1878)
      ).toBeUndefined();
    }
  });
});
