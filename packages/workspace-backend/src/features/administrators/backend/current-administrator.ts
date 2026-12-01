import type { AdministratorAccountActor } from "@deskohub/workspace-domain/features/administrators/account-role";
import { Context } from "effect";

/**
 * The administrator an adapter authenticated for this request: the admin
 * UI's session or the CLI session's approving account. Operations that need
 * it still re-read the grant, so a revocation applies at once.
 */
export class CurrentAdministrator extends Context.Service<
  CurrentAdministrator,
  AdministratorAccountActor
>()("@deskohub-workspace/administrators/CurrentAdministrator") {}
