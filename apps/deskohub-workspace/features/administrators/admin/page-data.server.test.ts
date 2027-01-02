import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import * as backendRoster from "@deskohub/workspace-backend/features/administrators/backend/administrator-roster.service";
import { Context, Effect, Layer, Predicate } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import type { Locale } from "@/features/i18n";
import { mockAdministratorAccess } from "../server/administrator-access.test-utils";

const access = mockAdministratorAccess("roster-page-actor");
const actor = access.administrator;
const otherAccountId = customerAccountIdSchema.make("roster-page-other");
const otherEmail = testEmailAddress("roster-page-other");
let requestLocale: Locale = "cs-CZ";

class StubAdministratorRoster extends Context.Service<
  StubAdministratorRoster,
  { readonly list: Effect.Effect<ReadonlyArray<unknown>> }
>()("@test/AdministratorRoster") {}

mock.module(
  "@/features/administrators/backend/administrator-roster.service",
  () => ({
    ...backendRoster,
    AdministratorRoster: Object.assign(StubAdministratorRoster, {
      Live: Layer.succeed(
        StubAdministratorRoster,
        StubAdministratorRoster.of({
          list: Effect.succeed([
            {
              accountId: actor.accountId,
              email: actor.email,
              grantedBy: null,
              grantedAt: Temporal.Instant.from("2026-10-01T08:00:00Z"),
            },
            {
              accountId: otherAccountId,
              email: otherEmail,
              grantedBy: { accountId: actor.accountId, email: actor.email },
              grantedAt: Temporal.Instant.from("2026-10-02T08:00:00Z"),
            },
          ]),
        })
      ),
    }),
  })
);

const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: async () => new Headers(),
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: () => Promise.resolve(),
}));

mock.module("next/root-params", () => ({
  locale: async () => requestLocale,
}));

const { loadAdministrators } = await import("./page-data.server");

const pageOutcome = async <A>(load: () => Promise<A>) => {
  try {
    return { kind: "ok" as const, value: await load() };
  } catch (signal) {
    const digest = Predicate.hasProperty(signal, "digest")
      ? signal.digest
      : undefined;
    if (!Predicate.isString(digest)) throw signal;
    if (digest.startsWith("NEXT_REDIRECT;")) return { kind: "redirect" };
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") return { kind: "not-found" };
    throw signal;
  }
};

beforeEach(() => {
  access.reset();
  requestLocale = "cs-CZ";
});

describe("loadAdministrators", () => {
  test.each([
    ["cs-CZ", "1. 10. 2026 10:00", "2. 10. 2026 10:00"],
    ["en-US", "Oct 1, 2026, 10:00 AM", "Oct 2, 2026, 10:00 AM"],
  ] as const)(
    "labels grant times in the %s route locale and the site's time zone",
    async (locale, firstLabel, secondLabel) => {
      requestLocale = locale;

      const { actorAccountId, administrators } = await loadAdministrators();

      expect(actorAccountId).toBe(actor.accountId);
      expect(administrators).toHaveLength(2);
      expect(administrators[0]?.grantedAt).toBe("2026-10-01T08:00:00Z");
      expect(administrators[0]?.grantedByEmail).toBeNull();
      expect(administrators[0]?.grantedAtLabel.replace(/\s/gu, " ")).toBe(
        firstLabel
      );
      expect(administrators[1]?.accountId).toBe(otherAccountId);
      expect(administrators[1]?.email).toBe(otherEmail);
      expect(administrators[1]?.grantedByEmail).toBe(actor.email);
      expect(administrators[1]?.grantedAt).toBe("2026-10-02T08:00:00Z");
      expect(administrators[1]?.grantedAtLabel.replace(/\s/gu, " ")).toBe(
        secondLabel
      );
      for (const item of administrators) {
        expect(Object.hasOwn(item, "isCurrentAccount")).toBe(false);
      }
    }
  );

  test.each([
    ["signed-out", "redirect"],
    ["not-administrator", "not-found"],
  ] as const)(
    "refuses %s visitors through the ordinary administration page edge",
    async (state, expectedKind) => {
      access.set(state);

      expect(await pageOutcome(() => loadAdministrators())).toEqual({
        kind: expectedKind,
      });
    }
  );
});
