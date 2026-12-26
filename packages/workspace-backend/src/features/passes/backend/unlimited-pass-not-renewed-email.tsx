import { EmailConfigTag, EmailServiceTag } from "@deskohub/email";
import { getWorkspaceCanonicalUrl } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Effect } from "effect";
import {
  UnlimitedPassNotRenewedEmail,
  type UnlimitedPassNotRenewedReason,
  unlimitedPassNotRenewedEmailSubject,
} from "../../../emails/unlimited-pass-not-renewed";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { internalWorkspaceEmailSubject } from "../../../shared/backend/email/workspace-email-recipients";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";
import type { RenewalNotice } from "./unlimited-renewal-notices";

/** Sent once per renewal and reason, however often its delivery is retried. */
export const sendUnlimitedPassNotRenewedEmail = Effect.fn(
  "sendUnlimitedPassNotRenewedEmail"
)(function* (notice: RenewalNotice, reason: UnlimitedPassNotRenewedReason) {
  const mailer = yield* EmailServiceTag;
  const { defaultFrom } = yield* EmailConfigTag;
  // The payment is on the renewal's own order, not on the pass it renewed.
  const passId = notice.chargedOrderId ?? notice.passId;
  const rendered = yield* renderWorkspaceEmail(
    <UnlimitedPassNotRenewedEmail
      adminUrl={getWorkspaceCanonicalUrl(
        `/admin/passes/${encodeURIComponent(passId)}`
      )}
      passId={passId}
      reason={reason}
      renewalOn={notice.renewalOn}
    />
  );
  return yield* mailer.send({
    ...rendered,
    from: defaultFrom,
    to: notice.recipient,
    subject: yield* internalWorkspaceEmailSubject(
      unlimitedPassNotRenewedEmailSubject(reason)
    ),
    idempotencyKey: `unlimited-pass-not-renewed:${notice.agreementId}:${notice.renewalOn}:${notice.kind}`,
    tags: ["workspace-unlimited-pass-not-renewed"],
    metadata: {
      orderId: passId,
      renewalOn: notice.renewalOn,
      deploymentEnvironment: yield* deploymentStageConfig.pipe(Effect.orDie),
    },
  });
});
