import {
  type EmailRecipient,
  internalRecipientForOrigin,
  staffEmailSubject,
} from "@deskohub/email";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Effect } from "effect";
import { deploymentStageConfig } from "../../deployment/deployment-stage.config";

export const workspaceEmailRecipient: EmailRecipient = {
  email: workspaceSiteConstants.contact.infoEmail,
  name: workspaceSiteConstants.brand.name,
};

/** Staff copy of mail triggered by the customer or submitter at `originEmail`. */
export const internalWorkspaceEmailRecipientFor = (
  originEmail: string
): EmailRecipient =>
  internalRecipientForOrigin(originEmail, {
    real: workspaceEmailRecipient,
    testLocalPart: "workspace-internal",
  });

/**
 * The deployment staff mail is sent from, read at send time. A missing or
 * unknown stage counts as not production, so its staff mail is tagged as test
 * mail.
 */
export const workspaceEmailEnvironment = deploymentStageConfig.pipe(
  Effect.map((stage) => ({ isProduction: stage === "production" })),
  Effect.orElseSucceed(() => ({ isProduction: false }))
);

/** Subject for a staff copy; tagged as test mail outside production. */
export const internalWorkspaceEmailSubject = (subject: string) =>
  Effect.map(workspaceEmailEnvironment, (environment) =>
    staffEmailSubject(subject, environment)
  );
