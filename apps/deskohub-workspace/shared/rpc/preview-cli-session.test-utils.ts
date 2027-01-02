import { expect } from "bun:test";
import {
  dhwVersionHeader,
  digestCliAuthenticationSecret,
  makeCliAuthenticationSecret,
} from "@deskohub/workspace-admin-api";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { NodeCrypto } from "@effect/platform-node";
import { Effect, Redacted } from "effect";
import { cliSessions } from "@/db/schema";
import type { WorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";

const cliVersion = "1.0.0";

export const seedSyntheticCliSession = Effect.fnUntraced(function* (
  db: WorkspacePostgresSuiteDatabase["db"],
  accountId: CustomerAccountId,
  email: string,
  clientName: string
) {
  const credential = yield* makeCliAuthenticationSecret();
  const [session] = yield* db
    .insert(cliSessions)
    .values({
      approvedByAccountId: accountId,
      approvedByAccountEmail: email,
      tokenHash: yield* digestCliAuthenticationSecret(credential),
      clientName,
      cliVersion,
      buildTarget: "development",
    })
    .returning({ id: cliSessions.id });
  if (!session) throw new Error("Missing synthetic CLI session");
  return { id: session.id, credential: Redacted.make(credential) };
}, Effect.provide(NodeCrypto.layer));

export const callInstalledCli = (
  routes: PreviewRoutes,
  origin: string,
  session: Redacted.Redacted<string> | undefined,
  path: string,
  method: "GET" | "POST"
) =>
  Effect.promise(async () => {
    const headers = new Headers({
      [dhwVersionHeader]: cliVersion,
      accept: "application/json",
    });
    if (session)
      headers.set("authorization", `Bearer ${Redacted.value(session)}`);
    const res = await routes.cli(
      new Request(new URL(`/api/v1/cli/${path}`, origin), { method, headers })
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    return res;
  });
