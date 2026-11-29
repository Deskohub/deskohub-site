import { CapabilitiesRpcs } from "./capabilities";
import { EdgeGatewayRpcs } from "./edge-gateway";
import { EmailPreferencesRpcs } from "./email-preferences";

export const WorkspaceRpcs = EmailPreferencesRpcs.merge(
  CapabilitiesRpcs,
  EdgeGatewayRpcs
);
