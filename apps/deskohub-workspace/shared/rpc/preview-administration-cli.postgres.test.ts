import { describe, expect, test } from "bun:test";
import {
  CliAuthenticationStatus,
  dhwVersionHeader,
  GrantedCliSession,
  makeCliAuthenticationChallenge,
  makeCliAuthenticationVerifier,
  StartedCliAuthentication,
} from "@deskohub/workspace-admin-api";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { NodeCrypto } from "@effect/platform-node";
import { Effect, Option, Redacted, Schema } from "effect";
import { cliSessions } from "@/db/schema";
import { accountRoleGrants } from "@/db/schema/account-role-grants";
import { callInstalledCli } from "./preview-cli-session.test-utils";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";

const authentication = (routes: PreviewRoutes, origin: string) => {
  const request = (path: string, body?: string) =>
    Effect.promise(async () => {
      const headers = new Headers({
        [dhwVersionHeader]: "1.0.0",
        accept: "application/json",
      });
      if (body !== undefined) headers.set("content-type", "application/json");
      const response = await routes.cli(
        new Request(new URL(`/api/v1/cli/${path}`, origin), {
          headers,
          method: body === undefined ? "GET" : "POST",
          ...(body !== undefined && { body }),
        })
      );
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.status).toBe(body === undefined ? 200 : 201);
      const parsed: unknown = await response.json();
      return parsed;
    });
  // Exclude the approval code, verifier and grant from all failure messages.
  const missing = () => new Error("Unexpected CLI authentication response");
  return Effect.gen(function* () {
    const verifier = yield* makeCliAuthenticationVerifier;
    const challenge = yield* makeCliAuthenticationChallenge(verifier);
    const started = Schema.decodeUnknownOption(StartedCliAuthentication)(
      yield* request(
        "auth",
        JSON.stringify({
          challenge,
          clientName: "Workshop",
          cliVersion: "1.0.0",
          buildTarget: "development",
        })
      )
    ).pipe(Option.getOrThrowWith(missing));
    const status = () =>
      request(`status?${new URLSearchParams({ code: started.code })}`).pipe(
        Effect.map((body) =>
          Schema.decodeUnknownOption(CliAuthenticationStatus)(body).pipe(
            Option.getOrThrowWith(missing)
          )
        )
      );
    const exchange = Effect.gen(function* () {
      const approval = yield* status();
      expect(approval.authStatus).toBe("approved");
      if (approval.authStatus !== "approved") throw missing();
      const grant = Schema.decodeUnknownOption(GrantedCliSession)(
        yield* request(
          "grant",
          JSON.stringify({
            code: started.code,
            grantToken: approval.grantToken,
            verifier,
          })
        )
      ).pipe(Option.getOrThrowWith(missing));
      return {
        id: grant.session.id,
        session: Redacted.make(grant.accessToken),
      };
    });
    return { code: started.code, status, exchange };
  }).pipe(Effect.provide(NodeCrypto.layer));
};

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Installed administrator CLI sign-in",
  () => {
    test("approves, renames and revokes CLI sessions on the website that owns the request", async () => {
      await withInstalledCustomers(
        backend,
        async ({
          one,
          two,
          firstSuite,
          secondSuite,
          firstCustomer,
          secondCustomer,
          firstBystander,
          secondBystander,
          withFrontend,
        }) => {
          const { loadInstalledPage, runCheckoutAction, Navigation } =
            await import("./preview-checkout-page.test-utils");
          const { loadCliAuthenticationApproval, loadCliSessions } =
            await import("@/features/admin-cli/page-data.server");
          const {
            approveCliAuthentication,
            renameCliSession,
            revokeCliSession,
          } = await import("@/features/admin-cli/actions");
          const check = (
            application: typeof one,
            acting: typeof firstCustomer,
            target: typeof firstBystander,
            sibling: typeof secondCustomer
          ) =>
            withFrontend(application, ({ routes, origin }) =>
              Effect.gen(function* () {
                const db = (application === one ? firstSuite : secondSuite)
                  .database.db;
                const other = (application === one ? secondSuite : firstSuite)
                  .database.db;
                const sessions = (connection: typeof db) =>
                  connection
                    .select({
                      id: cliSessions.id,
                      owner: cliSessions.approvedByAccountId,
                      clientName: cliSessions.clientName,
                      revokedAt: cliSessions.revokedAt,
                    })
                    .from(cliSessions)
                    .orderBy(cliSessions.id);
                const beforeOther = yield* sessions(other);
                const locale = application === one ? "en-US" : "cs-CZ";
                const website = acting.web(routes);
                const guest = routes.web("");
                const bystander = target.web(routes);
                const foreign = sibling.web(routes);
                const handshake = yield* authentication(routes, origin);
                const approval = () =>
                  loadCliAuthenticationApproval(handshake.code);
                const list = () =>
                  loadInstalledPage(website, locale, loadCliSessions);
                const denied = (web: typeof website, signedOut = false) =>
                  loadInstalledPage(web, locale, async () => {
                    const failure = await approval().then(
                      () => undefined,
                      (cause: unknown) => {
                        if (!(cause instanceof Navigation)) throw cause;
                        return cause;
                      }
                    );
                    expect(failure).toBeInstanceOf(Navigation);
                    if (signedOut)
                      expect(failure?.location?.includes("/auth/sign-in")).toBe(
                        true
                      );
                    else expect(failure?.location).toBeUndefined();
                  });
                const result = async (action: () => Promise<unknown>) => {
                  try {
                    await action();
                  } catch (error) {
                    if (error instanceof Navigation && error.location)
                      return new URL(error.location, origin).searchParams.get(
                        "result"
                      );
                    throw error;
                  }
                  throw new Error("Missing CLI action redirect");
                };
                const approve = (web: typeof website) =>
                  runCheckoutAction(
                    web,
                    locale,
                    () =>
                      result(() => {
                        const form = new FormData();
                        form.set("code", handshake.code);
                        form.set("lifetimeAmount", "2");
                        form.set("lifetimeUnit", "weeks");
                        return approveCliAuthentication(form);
                      }),
                    "/admin/cli/authenticate",
                    3
                  );
                expect((yield* handshake.status()).authStatus).toBe("pending");
                yield* denied(website);
                yield* db.insert(accountRoleGrants).values({
                  accountId: acting.accountId,
                  role: "administrator",
                });
                yield* denied(guest, true);
                yield* denied(bystander);
                yield* denied(foreign, true);
                expect((yield* list()).sessions).toHaveLength(0);
                const waiting = yield* loadInstalledPage(
                  website,
                  locale,
                  approval
                );
                expect(waiting?.request?.state).toBe("pending");
                expect(waiting?.request?.clientName).toBe("Workshop");
                expect(yield* approve(bystander)).toBe("error");
                expect(yield* approve(foreign)).toBe("error");
                expect((yield* handshake.status()).authStatus).toBe("pending");
                expect(yield* approve(website)).toBe("approved");
                const { id, session } = yield* handshake.exchange;
                const current = () =>
                  callInstalledCli(routes, origin, session, "session", "GET");
                expect((yield* current()).status).toBe(200);
                expect((yield* handshake.status()).authStatus).toBe("granted");
                const own = (yield* list()).sessions;
                expect(own.map((row) => row.id)).toEqual([id]);
                expect(own[0]?.expiresAt).toBeString();
                expect(yield* sessions(db)).toEqual([
                  {
                    id,
                    owner: acting.accountId,
                    clientName: "Workshop",
                    revokedAt: null,
                  },
                ]);
                const rename = (web: typeof website) =>
                  runCheckoutAction(
                    web,
                    locale,
                    () =>
                      renameCliSession({ sessionId: id, clientName: "Studio" }),
                    "/admin/cli/sessions"
                  );
                expect((yield* rename(bystander)).data).toBeUndefined();
                expect((yield* list()).sessions[0]?.clientName).toBe(
                  "Workshop"
                );
                expect((yield* rename(website)).data?.notice).toBeString();
                expect((yield* list()).sessions[0]?.clientName).toBe("Studio");
                const revoke = (web: typeof website) =>
                  runCheckoutAction(
                    web,
                    locale,
                    () =>
                      result(() => {
                        const form = new FormData();
                        form.set("sessionId", id);
                        return revokeCliSession(form);
                      }),
                    "/admin/cli/sessions",
                    3
                  );
                expect(yield* revoke(foreign)).toBe("unchanged");
                expect((yield* current()).status).toBe(200);
                expect(yield* revoke(website)).toBe("revoked");
                expect((yield* current()).status).toBe(401);
                expect((yield* list()).sessions[0]?.revokedAt).toBeString();
                expect((yield* sessions(db))[0]?.revokedAt).toBeTruthy();
                expect(yield* sessions(other)).toEqual(beforeOther);
              })
            );
          await check(one, firstCustomer, firstBystander, secondCustomer);
          await check(two, secondCustomer, secondBystander, firstCustomer);
        },
        { website: {} }
      );
    }, 120_000);
  }
);
