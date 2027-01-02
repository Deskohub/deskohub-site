import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { backendEnvSchema } from "@deskohub/workspace-backend/shared/env/workspace-server-env.schema";
import { accountingSnapshotKeySetting } from "@deskohub/workspace-domain/features/accounting/accounting-document-snapshot";
import {
  ConfigProvider,
  Effect,
  LogLevel,
  Predicate,
  Record,
  Schema,
} from "effect";
import { workspaceClientEnvSchema } from "./client-env.schema";
import {
  createWorkspaceEnv,
  readAccountingDocumentSnapshotSecrets,
  type WorkspaceRuntimeEnv,
} from "./env";
import {
  type AccountingSnapshotKeys,
  createEnvironmentSchema,
  websiteServerEnvSchema,
} from "./env.schema";
import {
  remainingBackendSettings,
  requiredBackendSettings,
} from "./remaining-backend-uses";
import * as backends from "./shared/rpc/workspace-backend-preview.server";
import {
  containerProductionSettings,
  vercelProductionSettings,
} from "./shared/testing/production-settings.test-utils";

type WorkspaceEnvOverrides = Partial<WorkspaceRuntimeEnv>;

const environmentFields = {
  ...backendEnvSchema.fields,
  ...websiteServerEnvSchema.fields,
  ...workspaceClientEnvSchema.fields,
};

// The preloaded test environment plus the synthetic values deployed
// environments require but the test process runs without is a valid baseline;
// each case overrides only the variables it is about.
const workspaceRuntimeEnv = (
  overrides: WorkspaceEnvOverrides
): WorkspaceRuntimeEnv => ({
  ...Record.map(environmentFields, (_field, key) => process.env[key]),
  ...vercelProductionSettings,
  ...overrides,
});

const invalidVariables = (
  overrides: WorkspaceEnvOverrides,
  {
    accountingSnapshotKeys = readAccountingDocumentSnapshotSecrets(),
    building = false,
  }: {
    readonly accountingSnapshotKeys?: AccountingSnapshotKeys;
    readonly building?: boolean;
  } = {}
) => {
  const runtimeEnv = workspaceRuntimeEnv(overrides);
  const result = Schema.toStandardSchemaV1(
    createEnvironmentSchema({
      accountingSnapshotKeys,
      building,
      host: runtimeEnv.WORKSPACE_RUNTIME_HOST,
      stage: runtimeEnv.VERCEL_ENV,
    })
  )["~standard"].validate(runtimeEnv);

  if (result instanceof Promise) {
    throw new Error("Environment validation must be synchronous.");
  }

  return (result.issues ?? []).map((issue) =>
    (issue.path ?? [])
      .map((segment) => (Predicate.isObject(segment) ? segment.key : segment))
      .join(".")
  );
};

const environmentError = (
  overrides: WorkspaceEnvOverrides,
  options?: Parameters<typeof createWorkspaceEnv>[1]
) => {
  try {
    createWorkspaceEnv(workspaceRuntimeEnv(overrides), options);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }

  throw new Error("Expected the workspace environment to be rejected.");
};

/** A synthetic address outside the test domain, on the reserved `.invalid` TLD. */
const offTestDomain = (localPart: string) =>
  testEmailAddress(localPart).replace(/\.test$/, ".invalid");

describe("workspace environment schemas", () => {
  test("always requires the Igloohome target device and requires credentials only in production", () => {
    const missingCredentials = {
      IGLOOHOME_CLIENT_ID: undefined,
      IGLOOHOME_CLIENT_SECRET: undefined,
    };

    expect(
      invalidVariables({ ...missingCredentials, VERCEL_ENV: "preview" })
    ).toEqual([]);
    expect(
      invalidVariables({ ...missingCredentials, VERCEL_ENV: "production" })
    ).toEqual(["IGLOOHOME_CLIENT_ID", "IGLOOHOME_CLIENT_SECRET"]);
    expect(
      invalidVariables({
        IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: undefined,
        VERCEL_ENV: "preview",
      })
    ).toEqual(["IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID"]);
  });

  test("fails production closed when delivery is unconfigured", () => {
    expect(
      invalidVariables({ EMAIL_API_KEY: undefined, VERCEL_ENV: "production" })
    ).toEqual(["EMAIL_API_KEY"]);
    expect(
      invalidVariables({ EMAIL_API_KEY: "   ", VERCEL_ENV: "production" })
    ).toEqual(["EMAIL_API_KEY"]);
  });

  test("fails preview closed when email delivery is unconfigured", () => {
    expect(
      invalidVariables({ EMAIL_API_KEY: undefined, VERCEL_ENV: "preview" })
    ).toEqual(["EMAIL_API_KEY"]);
    expect(
      invalidVariables({ EMAIL_API_KEY: "   ", VERCEL_ENV: "preview" })
    ).toEqual(["EMAIL_API_KEY"]);
  });

  test("keeps preview usable without Better Auth secrets", () => {
    expect(
      invalidVariables({
        BETTER_AUTH_SECRETS: undefined,
        VERCEL_ENV: "preview",
      })
    ).toEqual([]);
  });

  test("keeps development usable without delivery or Better Auth secrets", () => {
    expect(
      invalidVariables({
        BETTER_AUTH_SECRETS: undefined,
        EMAIL_API_KEY: undefined,
        VERCEL_ENV: "development",
      })
    ).toEqual([]);
  });

  test("lets every environment, production included, run without PostHog email secrets", () => {
    // Production deploys before PostHog email is set up; campaign email then
    // goes through Resend alone and nothing polls PostHog.
    for (const VERCEL_ENV of [
      "production",
      "preview",
      "development",
    ] as const) {
      for (const secret of [undefined, "   "]) {
        expect(
          invalidVariables({
            POSTHOG_EMAIL_SECRET_KEY: secret,
            POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET: secret,
            VERCEL_ENV,
          })
        ).toEqual([]);
      }
    }
  });

  test("requires valid Better Auth secrets in production and accepts rotation", () => {
    expect(
      invalidVariables({
        BETTER_AUTH_SECRETS: undefined,
        VERCEL_ENV: "production",
      })
    ).toEqual(["BETTER_AUTH_SECRETS"]);
    expect(
      invalidVariables({
        BETTER_AUTH_SECRETS:
          "3:Qw7eNb2mVzYr8sKx4tLp6hUcJoAd5gRf,1:9tEWbGQfP2vXcK7mRz4sLh6yUnAoJd1e",
        VERCEL_ENV: "production",
      })
    ).toEqual([]);
  });

  test("requires the browser PostHog proxy when browser analytics is enabled", () => {
    expect(
      invalidVariables({
        NEXT_PUBLIC_POSTHOG_HOST: undefined,
        NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "phc_test",
      })
    ).toEqual(["NEXT_PUBLIC_POSTHOG_HOST"]);
  });

  test("retains server cross-field checks through T3 Env composition", () => {
    const overrides = '{"discount_codes":true}';

    expect(
      createWorkspaceEnv(
        workspaceRuntimeEnv({
          POSTHOG_FEATURE_FLAG_OVERRIDES: overrides,
          VERCEL_ENV: "preview",
        })
      ).POSTHOG_FEATURE_FLAG_OVERRIDES
    ).toEqual({ discount_codes: true });

    const productionError = environmentError({
      POSTHOG_FEATURE_FLAG_OVERRIDES: overrides,
      VERCEL_ENV: "production",
    });

    expect(productionError).toContain(
      "Invalid PostHog feature flag override configuration."
    );
    expect(productionError).not.toContain(overrides);
  });

  test("serves the ChatGPT domain token without pasted surrounding whitespace", () => {
    expect(
      createWorkspaceEnv(
        workspaceRuntimeEnv({ OPENAI_APPS_CHALLENGE_TOKEN: " token-value\n" })
      ).OPENAI_APPS_CHALLENGE_TOKEN
    ).toBe("token-value");
    expect(
      createWorkspaceEnv(
        workspaceRuntimeEnv({ OPENAI_APPS_CHALLENGE_TOKEN: undefined })
      ).OPENAI_APPS_CHALLENGE_TOKEN
    ).toBeUndefined();
    expect(invalidVariables({ OPENAI_APPS_CHALLENGE_TOKEN: " \n" })).toEqual([
      "OPENAI_APPS_CHALLENGE_TOKEN",
    ]);
  });

  test("leaves PostHog log and trace export to their defaults unless a deployment opts in", () => {
    for (const key of [
      "POSTHOG_LOGS_EXPORT",
      "POSTHOG_TRACES_EXPORT",
    ] as const) {
      expect(
        createWorkspaceEnv(workspaceRuntimeEnv({ [key]: undefined }))[key]
      ).toBeUndefined();
      for (const policy of ["production-only", "always"] as const) {
        expect(
          createWorkspaceEnv(workspaceRuntimeEnv({ [key]: policy }))[key]
        ).toBe(policy);
      }
      expect(invalidVariables({ [key]: "preview" })).toEqual([key]);
    }
  });

  test("accepts Effect log level names as the Workspace log level", () => {
    expect(
      createWorkspaceEnv(
        workspaceRuntimeEnv({ WORKSPACE_LOG_LEVEL: undefined })
      ).WORKSPACE_LOG_LEVEL
    ).toBeUndefined();
    for (const level of LogLevel.values) {
      expect(
        createWorkspaceEnv(workspaceRuntimeEnv({ WORKSPACE_LOG_LEVEL: level }))
          .WORKSPACE_LOG_LEVEL
      ).toBe(level);
    }
    expect(invalidVariables({ WORKSPACE_LOG_LEVEL: "verbose" })).toEqual([
      "WORKSPACE_LOG_LEVEL",
    ]);
  });

  test("tolerates unknown override keys only outside production", () => {
    const overrides =
      '{"discount_codes":true,"loyalty_points":true,"seasonal_menu":"synthetic-variant"}';

    for (const VERCEL_ENV of ["preview", "development"] as const) {
      expect(
        createWorkspaceEnv(
          workspaceRuntimeEnv({
            POSTHOG_FEATURE_FLAG_OVERRIDES: overrides,
            VERCEL_ENV,
          })
        ).POSTHOG_FEATURE_FLAG_OVERRIDES
      ).toEqual({
        discount_codes: true,
        loyalty_points: true,
        seasonal_menu: "synthetic-variant",
      });
    }

    const productionError = environmentError({
      POSTHOG_FEATURE_FLAG_OVERRIDES: '{"loyalty_points":true}',
      VERCEL_ENV: "production",
    });

    expect(productionError).toContain(
      "Invalid PostHog feature flag override configuration."
    );
    expect(productionError).not.toContain('{"loyalty_points":true}');
  });

  test("names an invalid override key without echoing its value", () => {
    const error = environmentError({
      POSTHOG_FEATURE_FLAG_OVERRIDES: '{"discount_codes":"synthetic-variant"}',
      VERCEL_ENV: "preview",
    });

    expect(error).toContain(
      "Invalid PostHog feature flag override configuration."
    );
    expect(error).toContain('"discount_codes"');
    expect(error).not.toContain("synthetic-variant");
  });

  test("reads the optional native app signing settings", () => {
    const debugCertificate = Array.from({ length: 32 }, () => "AB").join(":");

    expect(
      createWorkspaceEnv(
        workspaceRuntimeEnv({
          APPLE_TEAM_ID: undefined,
          ANDROID_DEBUG_SIGNING_CERT_SHA256: undefined,
        })
      )
    ).toEqual(
      expect.objectContaining({
        APPLE_TEAM_ID: undefined,
        ANDROID_DEBUG_SIGNING_CERT_SHA256: undefined,
      })
    );
    expect(
      createWorkspaceEnv(
        workspaceRuntimeEnv({
          APPLE_TEAM_ID: "ABCDE12345",
          ANDROID_DEBUG_SIGNING_CERT_SHA256: debugCertificate.toLowerCase(),
        })
      )
    ).toEqual(
      expect.objectContaining({
        APPLE_TEAM_ID: "ABCDE12345",
        ANDROID_DEBUG_SIGNING_CERT_SHA256: debugCertificate,
      })
    );
    for (const APPLE_TEAM_ID of [
      "",
      "abcde12345",
      "ABCDE1234",
      "ABCDE12345.",
    ]) {
      expect(invalidVariables({ APPLE_TEAM_ID })).toEqual(["APPLE_TEAM_ID"]);
    }
    for (const ANDROID_DEBUG_SIGNING_CERT_SHA256 of [
      "",
      debugCertificate.replaceAll(":", ""),
      debugCertificate.slice(3),
    ]) {
      expect(invalidVariables({ ANDROID_DEBUG_SIGNING_CERT_SHA256 })).toEqual([
        "ANDROID_DEBUG_SIGNING_CERT_SHA256",
      ]);
    }
  });

  test("disables mobile compatibility floors by default and validates configured floors", () => {
    expect(
      createWorkspaceEnv(
        workspaceRuntimeEnv({
          MOBILE_MIN_SUPPORTED_VERSION_CODE: undefined,
          MOBILE_MIN_SUPPORTED_JS_API_VERSION: undefined,
        })
      )
    ).toEqual(
      expect.objectContaining({
        MOBILE_MIN_SUPPORTED_VERSION_CODE: 0,
        MOBILE_MIN_SUPPORTED_JS_API_VERSION: 0,
      })
    );

    expect(
      createWorkspaceEnv(
        workspaceRuntimeEnv({
          MOBILE_MIN_SUPPORTED_VERSION_CODE: "1002003",
          MOBILE_MIN_SUPPORTED_JS_API_VERSION: "4",
        })
      )
    ).toEqual(
      expect.objectContaining({
        MOBILE_MIN_SUPPORTED_VERSION_CODE: 1_002_003,
        MOBILE_MIN_SUPPORTED_JS_API_VERSION: 4,
      })
    );

    for (const MOBILE_MIN_SUPPORTED_VERSION_CODE of ["-1", "1.5", "bad"]) {
      expect(
        invalidVariables({
          MOBILE_MIN_SUPPORTED_VERSION_CODE,
          MOBILE_MIN_SUPPORTED_JS_API_VERSION: "0",
        })
      ).toContain("MOBILE_MIN_SUPPORTED_VERSION_CODE");
    }
  });

  test("accepts review logins only on lowercase test addresses with long passwords", () => {
    const password = `review-${crypto.randomUUID()}`;
    const reviewLogins = (
      ...logins: readonly {
        readonly email: string;
        readonly password: string;
      }[]
    ) => ({ REVIEW_ACCOUNT_CREDENTIALS: JSON.stringify(logins) });
    const email = testEmailAddress(`reviewer-${crypto.randomUUID()}`);

    expect(invalidVariables({ REVIEW_ACCOUNT_CREDENTIALS: undefined })).toEqual(
      []
    );
    expect(invalidVariables(reviewLogins({ email, password }))).toEqual([]);
    expect(
      createWorkspaceEnv(workspaceRuntimeEnv(reviewLogins({ email, password })))
        .REVIEW_ACCOUNT_CREDENTIALS
    ).toEqual([{ email, password }]);

    for (const rejected of [
      reviewLogins({ email: offTestDomain("reviewer"), password }),
      reviewLogins({ email: email.toUpperCase(), password }),
      reviewLogins({ email: testEmailAddress("reviewer@"), password }),
      reviewLogins({ email, password: "too-short-12" }),
      reviewLogins({ email, password }, { email, password: `${password}-2` }),
      { REVIEW_ACCOUNT_CREDENTIALS: "not json" },
    ]) {
      expect(
        invalidVariables(rejected).some((path) =>
          path.startsWith("REVIEW_ACCOUNT_CREDENTIALS")
        )
      ).toBe(true);
    }
  });

  test("requires the Google sign-in client ID and secret together, without echoing them", () => {
    const clientId = `leaked-google-client-${crypto.randomUUID()}`;
    const clientSecret = `leaked-google-secret-${crypto.randomUUID()}`;

    expect(
      invalidVariables({
        GOOGLE_CLIENT_ID: undefined,
        GOOGLE_CLIENT_SECRET: undefined,
      })
    ).toEqual([]);
    expect(
      invalidVariables({
        GOOGLE_CLIENT_ID: clientId,
        GOOGLE_CLIENT_SECRET: clientSecret,
      })
    ).toEqual([]);

    for (const [overrides, missing] of [
      [
        { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: undefined },
        "GOOGLE_CLIENT_SECRET",
      ],
      [
        { GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: clientSecret },
        "GOOGLE_CLIENT_ID",
      ],
    ] as const) {
      expect(invalidVariables(overrides)).toEqual([missing]);
      expect(environmentError(overrides)).not.toContain("leaked");
    }
  });

  test("reports invalid review logins without echoing configured values", () => {
    const password = `leaked-review-password-${crypto.randomUUID()}`;
    const email = offTestDomain("leaked-reviewer");

    for (const credentials of [
      [{ email, password }],
      [
        {
          email: testEmailAddress("leaked-reviewer"),
          password: "leaked-short",
        },
      ],
    ]) {
      const error = environmentError({
        REVIEW_ACCOUNT_CREDENTIALS: JSON.stringify(credentials),
      });

      expect(error).toContain(
        "Invalid review account credential configuration."
      );
      expect(error).not.toContain("leaked");
    }
  });

  test("reports invalid secrets without echoing configured values", () => {
    const cases: readonly {
      readonly overrides: WorkspaceEnvOverrides;
      readonly expected: string;
      readonly neverEcho?: readonly string[];
    }[] = [
      {
        overrides: {
          BETTER_AUTH_SECRETS: "leaked-malformed-secret-token",
          VERCEL_ENV: "production",
        },
        expected: "Invalid Better Auth secret configuration.",
        neverEcho: ["leaked-malformed-secret-token"],
      },
      {
        overrides: {
          IGLOOHOME_CLIENT_SECRET: undefined,
          VERCEL_ENV: "production",
        },
        expected: "Invalid Igloohome client credential configuration.",
      },
      {
        overrides: { EMAIL_API_KEY: "", VERCEL_ENV: "production" },
        expected: "Invalid email delivery configuration.",
      },
    ];

    for (const { overrides, expected, neverEcho = [] } of cases) {
      const error = environmentError(overrides);

      expect(error).toContain(expected);
      for (const value of neverEcho) {
        expect(error).not.toContain(value);
      }
    }
  });
});

describe("payment provider deployment policy", () => {
  test.each(["mock", "fallback"])("rejects %s outside preview", (mode) => {
    for (const stage of ["production", "development"]) {
      expect(
        invalidVariables({
          WORKSPACE_PAYMENT_PROVIDER: mode,
          VERCEL_ENV: stage,
          VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-automation",
        })
      ).toContain("WORKSPACE_PAYMENT_PROVIDER");
    }
  });

  test.each(["mock", "fallback"])(
    "requires preview protection configuration for %s",
    (mode) => {
      expect(
        invalidVariables({
          WORKSPACE_PAYMENT_PROVIDER: mode,
          VERCEL_ENV: "preview",
          VERCEL_AUTOMATION_BYPASS_SECRET: undefined,
        })
      ).toContain("WORKSPACE_PAYMENT_PROVIDER");
    }
  );

  test.each(["mock", "fallback"])(
    "enables %s on a protected preview",
    (mode) => {
      const enabled = createWorkspaceEnv(
        workspaceRuntimeEnv({
          WORKSPACE_PAYMENT_PROVIDER: mode,
          VERCEL_ENV: "preview",
          VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-automation",
        })
      );
      expect(enabled.WORKSPACE_PAYMENT_PROVIDER).toBe(mode);
    }
  );
});

describe("deployment host environment", () => {
  const containerHost = {
    WORKSPACE_RUNTIME_HOST: "container",
    WORKSPACE_PUBLIC_ORIGIN: "https://workspace-preview.deskohub.invalid",
    WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER: "x-deskohub-client-address",
    VERCEL_URL: undefined,
    VERCEL_PROJECT_PRODUCTION_URL: undefined,
    VERCEL_ENV: "preview",
  } as const;

  test("a container host needs neither Vercel host", () => {
    expect(invalidVariables(containerHost)).toEqual([]);
  });

  test("a container host requires its public origin and trusted client address header", () => {
    expect(
      invalidVariables({
        ...containerHost,
        WORKSPACE_PUBLIC_ORIGIN: undefined,
        WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER: undefined,
      })
    ).toEqual([
      "WORKSPACE_PUBLIC_ORIGIN",
      "WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER",
    ]);
  });

  test("Vercel keeps requiring its hosts unless a public origin replaces them", () => {
    expect(
      invalidVariables({
        VERCEL_URL: undefined,
        VERCEL_PROJECT_PRODUCTION_URL: undefined,
      })
    ).toEqual(["VERCEL_URL", "VERCEL_PROJECT_PRODUCTION_URL"]);
    expect(
      invalidVariables({
        VERCEL_URL: undefined,
        VERCEL_PROJECT_PRODUCTION_URL: undefined,
        WORKSPACE_PUBLIC_ORIGIN: "https://workspace.deskohub.invalid",
      })
    ).toEqual([]);
  });

  test("accepts only a bare origin as the public origin", () => {
    for (const origin of [
      "https://workspace.deskohub.invalid/",
      "https://workspace.deskohub.invalid/app",
      "https://workspace.deskohub.invalid?token=synthetic",
      "workspace.deskohub.invalid",
    ]) {
      expect(
        new Set(
          invalidVariables({
            ...containerHost,
            WORKSPACE_PUBLIC_ORIGIN: origin,
          })
        )
      ).toEqual(new Set(["WORKSPACE_PUBLIC_ORIGIN"]));
    }
  });

  test("never trusts a client-appendable header as the client address", () => {
    expect(
      invalidVariables({
        ...containerHost,
        WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER: "x-forwarded-for",
      })
    ).toEqual(["WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER"]);
  });

  test("accepts the container's stage, identity and telemetry settings", () => {
    expect(
      invalidVariables({
        ...containerHost,
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        WORKSPACE_REVISION_SHA: "synthetic-sha",
        WORKSPACE_DEPLOYMENT_ID: "workspace-00007-abc",
        K_REVISION: "workspace-00007-abc",
        WORKSPACE_SERVICE_ROLE: "web",
        WORKSPACE_LOG_FORMAT: "cloud-logging-json",
        POSTHOG_TRACES_EXPORT: "always",
      })
    ).toEqual([]);
    expect(
      invalidVariables({
        ...containerHost,
        WORKSPACE_DEPLOYMENT_STAGE: "staging",
      })
    ).toEqual(["WORKSPACE_DEPLOYMENT_STAGE"]);
  });
});

describe("settings by stage", () => {
  const sharedOrWebsite = (name: string) =>
    Object.hasOwn(websiteServerEnvSchema.fields, name);
  const backendOnly = Record.keys(backendEnvSchema.fields).filter(
    (name) => !sharedOrWebsite(name)
  );
  const isRemaining = (name: string) =>
    [...remainingBackendSettings].some((remaining) => remaining === name);
  const unset = (names: readonly string[]) =>
    Record.fromIterableWith(names, (name) => [name, undefined]);

  // Vercel's own variables are absent, and so is the identity it issues.
  const containerProduction: WorkspaceEnvOverrides = {
    ...unset(Object.keys(vercelProductionSettings)),
    ...containerProductionSettings,
    VERCEL_ENV: "production",
    VERCEL_PROJECT_PRODUCTION_URL: undefined,
    VERCEL_URL: undefined,
    WORKSPACE_PUBLIC_ORIGIN: "https://workspace.deskohub.invalid",
    WORKSPACE_RUNTIME_HOST: "container",
    WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER: "x-deskohub-client-address",
  };

  test("production starts with the website's contract and the remaining backend uses alone", () => {
    const withheld = backendOnly.filter((name) => !isRemaining(name));

    expect(withheld).not.toEqual([]);
    expect(
      invalidVariables({ VERCEL_ENV: "production", ...unset(withheld) })
    ).toEqual([]);
  });

  test.each([...requiredBackendSettings])(
    "production refuses to start, or to build, without %s",
    (name) => {
      for (const building of [true, false]) {
        expect(
          new Set(
            invalidVariables(
              { VERCEL_ENV: "production", [name]: undefined },
              { building }
            )
          )
        ).toEqual(new Set([name]));
      }
    }
  );

  describe("the key the active accounting snapshot id names", () => {
    const activeName = accountingSnapshotKeySetting("K2031");
    const olderName = accountingSnapshotKeySetting("K2030");
    const secret = `leaked-snapshot-key-${crypto.randomUUID()}`;
    const active = { ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K2031" };
    const incomplete: readonly (readonly [string, AccountingSnapshotKeys])[] = [
      ["no key at all", {}],
      ["a blank key", { [activeName]: "  " }],
      ["only another id's key", { [olderName]: secret }],
    ];

    test.each(
      [
        { place: "the production build", building: true, host: {} },
        { place: "production startup", building: false, host: {} },
        {
          place: "a production container",
          building: false,
          host: containerProduction,
        },
      ].map((deployment) => [deployment.place, deployment] as const)
    )("%s refuses to go on without it", (_place, { building, host }) => {
      const production = { VERCEL_ENV: "production", ...host, ...active };

      for (const [, accountingSnapshotKeys] of incomplete) {
        const options = { accountingSnapshotKeys, building };
        const error = environmentError(production, options);

        expect(invalidVariables(production, options)).toEqual([activeName]);
        expect(error).toContain(activeName);
        expect(error).not.toContain("leaked");
      }
      expect(
        invalidVariables(production, {
          accountingSnapshotKeys: { [activeName]: secret },
          building,
        })
      ).toEqual([]);
    });

    test("startup looks for it in the deployment's own environment", () => {
      const production = { VERCEL_ENV: "production", ...active };

      expect(environmentError(production)).toContain(activeName);
      process.env[activeName] = secret;
      try {
        expect(readAccountingDocumentSnapshotSecrets()).toHaveProperty(
          activeName,
          secret
        );
        expect(
          createWorkspaceEnv(workspaceRuntimeEnv(production))
        ).toMatchObject(active);
      } finally {
        delete process.env[activeName];
      }
    });

    test("the id itself is still required", () => {
      for (const building of [true, false]) {
        expect(
          invalidVariables(
            {
              VERCEL_ENV: "production",
              ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: undefined,
            },
            { accountingSnapshotKeys: { [activeName]: secret }, building }
          )
        ).toContain("ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID");
      }
    });

    test("a deployment outside production may run without it", () => {
      for (const VERCEL_ENV of ["preview", "development"]) {
        expect(
          invalidVariables(
            { VERCEL_ENV, ...active },
            { accountingSnapshotKeys: {} }
          )
        ).toEqual([]);
      }
    });
  });

  test("production exposes no backend setting outside the remaining uses", () => {
    const environment = createWorkspaceEnv(
      workspaceRuntimeEnv({
        VERCEL_ENV: "production",
        RESEND_WEBHOOK_SECRET: "synthetic-webhook-secret",
        // Half of a pair, and a malformed value: neither matters here.
        GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
        REVIEW_ACCOUNT_CREDENTIALS: "not json",
      })
    );

    expect(
      backendOnly.filter((name) => !isRemaining(name) && name in environment)
    ).toEqual([]);
    expect(environment.DATABASE_URL).toBe(process.env.DATABASE_URL);
  });

  test("running production needs its backend connection, which the build never sees", () => {
    for (const overrides of [
      { WORKSPACE_API_ORIGIN: undefined },
      { WORKSPACE_WIF_POOL: undefined },
      { WORKSPACE_MOBILE_TRANSPORT: undefined },
      { WORKSPACE_MOBILE_TRANSPORT: "local" },
    ] satisfies readonly WorkspaceEnvOverrides[]) {
      const production = { VERCEL_ENV: "production", ...overrides };

      expect(invalidVariables(production)).toEqual(Record.keys(overrides));
      expect(invalidVariables(production, { building: true })).toEqual([]);
    }
  });

  describe("production on a container host", () => {
    test("starts without a backend connection", () => {
      expect(invalidVariables(containerProduction)).toEqual([]);
    });

    test("requires the whole backend contract, which it runs itself", () => {
      expect(
        invalidVariables({
          ...containerProduction,
          RESEND_WEBHOOK_SECRET: undefined,
        })
      ).toEqual(["RESEND_WEBHOOK_SECRET"]);
      expect(
        createWorkspaceEnv(
          workspaceRuntimeEnv({
            ...containerProduction,
            RESEND_WEBHOOK_SECRET: "synthetic-webhook-secret",
          })
        )
      ).toMatchObject({ RESEND_WEBHOOK_SECRET: "synthetic-webhook-secret" });
    });

    test.each([...requiredBackendSettings])("requires %s", (name) => {
      expect(
        new Set(invalidVariables({ ...containerProduction, [name]: undefined }))
      ).toEqual(new Set([name]));
    });

    test("refuses a transport to the backend it can't call", () => {
      expect(
        invalidVariables({
          ...containerProduction,
          WORKSPACE_MOBILE_TRANSPORT: "rpc",
        })
      ).toEqual(["WORKSPACE_MOBILE_TRANSPORT"]);
      expect(
        invalidVariables({
          ...containerProduction,
          WORKSPACE_MOBILE_TRANSPORT: "local",
        })
      ).toEqual([]);
    });
  });

  test.each(["preview", "development"])(
    "%s still requires the whole backend contract, and no backend connection",
    (VERCEL_ENV) => {
      for (const name of [
        "DATABASE_URL",
        "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
        "RESEND_WEBHOOK_SECRET",
      ]) {
        expect(invalidVariables({ VERCEL_ENV, [name]: undefined })).toEqual([
          name,
        ]);
      }
      expect(
        invalidVariables({
          VERCEL_ENV,
          ...unset(Object.keys(vercelProductionSettings)),
          EMAIL_API_KEY: "re_test",
        })
      ).toEqual([]);
    }
  );

  test("an unknown stage is held to the whole backend contract", () => {
    expect(
      invalidVariables({
        VERCEL_ENV: undefined,
        RESEND_WEBHOOK_SECRET: undefined,
      })
    ).toEqual(expect.arrayContaining(["RESEND_WEBHOOK_SECRET", "VERCEL_ENV"]));
  });
});

test("the website's contract decides every part production serves from the backend", async () => {
  const transports = Object.keys(websiteServerEnvSchema.fields).filter((name) =>
    name.endsWith("_TRANSPORT")
  );
  const provider = ConfigProvider.fromUnknown({
    VERCEL_ENV: "production",
    ...Object.fromEntries(transports.map((name) => [name, "rpc"])),
  });
  const parts = Object.entries(backends).flatMap(([name, part]) =>
    name.endsWith("Backend") && Effect.isEffect(part) ? [{ name, part }] : []
  );

  // A part whose setting the contract misses would stay in the website.
  expect(parts).toHaveLength(transports.length);
  expect(
    await Promise.all(
      parts.map(async ({ name, part }) => [
        name,
        await Effect.runPromise(
          Effect.provideService(part, ConfigProvider.ConfigProvider, provider)
        ),
      ])
    )
  ).toEqual(
    parts.map(({ name }) => [
      name,
      expect.objectContaining({ transport: "rpc" }),
    ])
  );
});
