import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "../caller";

/**
 * Who an administration page request acts as:
 * - `administrator`: a verified session whose account holds the role.
 * - `signed-out`: no verified session, so signing in may help.
 * - `not-administrator`: a signed-in account without the role, or one
 *   awaiting deletion.
 */
export const AdministrationAccess = Schema.Literals([
  "administrator",
  "signed-out",
  "not-administrator",
]);

/** The session or the grant couldn't be read; the website fails closed. */
export class AdministrationAccessUnavailable extends Schema.TaggedError<AdministrationAccessUnavailable>()(
  "AdministrationAccessUnavailable",
  {}
) {}

/**
 * The website's administration page gate. This call is the gate, so it runs
 * without `RequireAdministrator` and keeps the website's own read: a pending
 * deletion refuses, and otherwise the grant read alone decides.
 */
export class AdministrationAccessRpcs extends RpcGroup.make(
  Rpc.make("AdminAccess.currentAccess", {
    success: AdministrationAccess,
    error: AdministrationAccessUnavailable,
  })
).middleware(CallerContext) {}
