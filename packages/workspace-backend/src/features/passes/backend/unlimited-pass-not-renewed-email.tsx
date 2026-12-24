import { EmailConfigTag, EmailServiceTag } from "@deskohub/email";
import { getWorkspaceCanonicalUrl } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Effect } from "effect";
import {
  UnlimitedPassNotRenewedEmail,
  unlimitedPassNotRenewedEmailSubject,
} from "../../../emails/unlimited-pass-not-renewed";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { internalWorkspaceEmailSubject } from "../../../shared/backend/email/workspace-email-recipients";
import type { RenewalNotice } from "./unlimited-renewal-notices";

/** Sent once per missed renewal, however often its delivery is retried. */
export const sendUnlimitedPassNotRenewedEmail = Effect.fn(
  "sendUnlimitedPassNotRenewedEmail"
)(function* (notice: RenewalNotice) {
  const mailer = yield* EmailServiceTag;
  const { defaultFrom } = yield* EmailConfigTag;
  const rendered = yield* renderWorkspaceEmail(
    <UnlimitedPassNotRenewedEmail
      adminUrl={getWorkspaceCanonicalUrl(
        `/admin/passes/${encodeURIComponent(notice.passId)}`
      )}
      passId={notice.passId}
      problem={notice.problem ?? "other"}
      renewalOn={notice.renewalOn}
    />
  );
  return yield* mailer.send({
    ...rendered,
    from: defaultFrom,
    to: notice.recipient,
    subject: yield* internalWorkspaceEmailSubject(
      unlimitedPassNotRenewedEmailSubject()
    ),
    idempotencyKey: `unlimited-pass-not-renewed:${notice.agreementId}:${notice.renewalOn}`,
    tags: ["workspace-unlimited-pass-not-renewed"],
    metadata: { orderId: notice.passId, renewalOn: notice.renewalOn },
  });
});
