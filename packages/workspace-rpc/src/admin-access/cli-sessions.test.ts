import { expect, test } from "bun:test";
import * as AdminApi from "@deskohub/workspace-admin-api";
import { Schema } from "effect";
import {
  ApproveCliAuthenticationRequest,
  CliSessionAdministrationItem,
  RenameCliSessionRequest,
} from "./cli-sessions";

const session = {
  id: "01900000-0000-7000-8000-000000000005",
  approvedBy: "Synthetic administrator",
  approvedByEmail: "Synthetic administrator",
  clientName: "Synthetic laptop",
  cliVersion: "1.0.0",
  buildTarget: "linux-x64-baseline",
  createdAt: "2026-11-29T10:00:00.000Z",
  lastUsedAt: "2026-11-29T10:00:00.000Z",
  expiresAt: null,
};

const accepts = <Value>(schema: Schema.Decoder<unknown>, value: Value) =>
  Schema.decodeUnknownOption(schema)(value)._tag;

test("mirrors the admin API's CLI session schema", () => {
  for (const sample of [
    session,
    { ...session, buildTarget: "windows-x64" },
    { ...session, id: "not-a-uuid" },
    { ...session, clientName: "x".repeat(81) },
  ]) {
    expect(
      accepts(CliSessionAdministrationItem, {
        ...sample,
        revokedAt: null,
        status: "active",
      })
    ).toBe(accepts(AdminApi.CliSession, sample));
  }
});

test("mirrors the admin API's code, session id and client name", () => {
  for (const code of ["a".repeat(43), "a".repeat(42), `${"a".repeat(42)}+`]) {
    expect(
      accepts(ApproveCliAuthenticationRequest, {
        code,
        sessionLifetime: { _tag: "Never" },
      })
    ).toBe(accepts(AdminApi.CliAuthenticationCode, code));
  }
  for (const clientName of ["  Laptop  ", "", "x".repeat(81)]) {
    expect(
      accepts(RenameCliSessionRequest, { sessionId: session.id, clientName })
    ).toBe(accepts(AdminApi.CliClientName, clientName));
  }
});
