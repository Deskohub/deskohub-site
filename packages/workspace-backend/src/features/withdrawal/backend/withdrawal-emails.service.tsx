import {
  EmailConfigTag,
  type EmailSendError,
  EmailServiceError,
  EmailServiceTag,
} from "@deskohub/email/backend/service";
import type { EmailMessage } from "@deskohub/email/types/email.types";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { getWorkspaceCanonicalUrl } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Context, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  ContractWithdrawalNoticeEmail,
  contractWithdrawalNoticeEmailSubject,
} from "../../../emails/contract-withdrawal-notice";
import {
  ContractWithdrawalReceiptEmail,
  contractWithdrawalReceiptEmailSubject,
} from "../../../emails/contract-withdrawal-receipt";
import {
  PassWithdrawalHeldUpEmail,
  passWithdrawalHeldUpEmailSubject,
} from "../../../emails/pass-withdrawal-held-up";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import {
  internalWorkspaceEmailRecipientFor,
  internalWorkspaceEmailSubject,
  workspaceEmailRecipient,
} from "../../../shared/backend/email/workspace-email-recipients";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";
import { readPassWithdrawalLabel } from "../../passes/backend/pass-withdrawal-label";
import type { ContractWithdrawal } from "./withdrawal.repository";

type WithdrawalEmailError = EmailSendError | EmailServiceError;

interface IWithdrawalEmails {
  /** Sends the customer the receipt of their withdrawal statement. */
  readonly sendReceipt: (input: {
    readonly withdrawal: ContractWithdrawal;
    readonly receiptEmail: string;
  }) => Effect.Effect<void, WithdrawalEmailError>;
  /** Tells staff about the withdrawal; `customerEmail` picks the test inbox in tests. */
  readonly sendOperatorNotice: (input: {
    readonly withdrawal: ContractWithdrawal;
    readonly customerEmail: string;
  }) => Effect.Effect<void, WithdrawalEmailError>;
  /**
   * Tells staff a pass withdrawal doesn't finish. `customerEmail` picks the
   * test inbox in tests; none when the account can't be read.
   */
  readonly sendHeldUpNotice: (input: {
    readonly withdrawal: ContractWithdrawal;
    readonly customerEmail: Option.Option<string>;
  }) => Effect.Effect<void, WithdrawalEmailError>;
}

/**
 * The emails a withdrawal sends: the customer's receipt, the staff notice, and
 * for a pass whose withdrawal doesn't finish, the held-up notice to staff.
 * Each has one idempotency key per withdrawal, so a retry after a lost answer
 * is not delivered twice. The provider refuses a key whose content changed, so
 * each must render only what stays the same between attempts.
 */
export class WithdrawalEmails extends Context.Service<
  WithdrawalEmails,
  IWithdrawalEmails
>()("@deskohub-workspace/withdrawal/WithdrawalEmails") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const emailService = yield* EmailServiceTag;
      const emailConfig = yield* EmailConfigTag;
      const { db } = yield* WorkspaceDatabase;
      const deploymentEnvironment = yield* deploymentStageConfig.pipe(
        Effect.orDie
      );

      const metadataOf = (withdrawal: ContractWithdrawal) => ({
        deploymentEnvironment,
        source: "workspace-contract-withdrawal",
        withdrawalId: withdrawal.id,
        contractKind: withdrawal.contract.kind,
        contractId: withdrawal.contract.id,
      });

      return {
        sendReceipt: Effect.fn("WithdrawalEmails.sendReceipt")(function* ({
          withdrawal,
          receiptEmail,
        }) {
          const props = {
            contractKind: withdrawal.contract.kind,
            locale: withdrawal.locale,
            reference: withdrawal.contract.id,
            customerName: withdrawal.statementName,
            receiptEmail,
            contractLabel: withdrawal.contractLabel,
            submittedAt: withdrawal.submittedAt,
            paidAmount: withdrawal.paidAmount,
            refundAmount: withdrawal.refundAmount,
            refundBasis: withdrawal.refundBasis,
          };
          const rendered = yield* renderWorkspaceEmail(
            <ContractWithdrawalReceiptEmail {...props} />
          );
          const message: EmailMessage = {
            from: emailConfig.defaultFrom,
            to: { email: receiptEmail },
            replyTo: workspaceEmailRecipient,
            subject: contractWithdrawalReceiptEmailSubject(props),
            html: rendered.html,
            text: rendered.text,
            idempotencyKey: `contract-withdrawal-receipt:${withdrawal.id}`,
            tags: ["workspace-withdrawal-receipt"],
            metadata: metadataOf(withdrawal),
          };
          yield* emailService.send(message).pipe(Effect.asVoid);
        }),
        sendOperatorNotice: Effect.fn("WithdrawalEmails.sendOperatorNotice")(
          function* ({ withdrawal, customerEmail }) {
            const contract = withdrawal.contract;
            const contractLabel =
              contract.kind === "reservation"
                ? withdrawal.contractLabel
                : yield* readPassWithdrawalLabel(db, {
                    kind: contract.kind,
                    id: contract.id,
                    locale: staffLocale,
                  }).pipe(
                    Effect.mapError(
                      () =>
                        new EmailServiceError(
                          "The pass could not be read for the withdrawal notice."
                        )
                    )
                  );
            const props = {
              contractKind: withdrawal.contract.kind,
              contractLabel,
              contractId: withdrawal.contract.id,
              accountId: withdrawal.accountId,
              customerName: withdrawal.statementName,
              customerEmail,
              submittedAt: withdrawal.submittedAt,
              paidAmount: withdrawal.paidAmount,
              refundAmount: withdrawal.refundAmount,
              refundBasis: withdrawal.refundBasis,
              ...(withdrawal.contract.kind === "reservation" && {
                adminUrl: getWorkspaceCanonicalUrl(
                  `/admin/reservations/${encodeURIComponent(withdrawal.contract.id)}`
                ),
              }),
            };
            const rendered = yield* renderWorkspaceEmail(
              <ContractWithdrawalNoticeEmail {...props} />
            );
            const message: EmailMessage = {
              from: emailConfig.defaultFrom,
              to: internalWorkspaceEmailRecipientFor(customerEmail),
              subject: yield* internalWorkspaceEmailSubject(
                contractWithdrawalNoticeEmailSubject(props)
              ),
              html: rendered.html,
              text: rendered.text,
              idempotencyKey: `contract-withdrawal-notice:${withdrawal.id}`,
              tags: ["workspace-withdrawal-notice"],
              metadata: metadataOf(withdrawal),
            };
            yield* emailService.send(message).pipe(Effect.asVoid);
          }
        ),
        sendHeldUpNotice: Effect.fn("WithdrawalEmails.sendHeldUpNotice")(
          function* ({ withdrawal, customerEmail }) {
            const passId = withdrawal.contract.id;
            const rendered = yield* renderWorkspaceEmail(
              <PassWithdrawalHeldUpEmail
                adminUrl={getWorkspaceCanonicalUrl(
                  `/admin/passes/${encodeURIComponent(passId)}`
                )}
                passId={passId}
                submittedAt={withdrawal.submittedAt}
              />
            );
            const message: EmailMessage = {
              from: emailConfig.defaultFrom,
              to: Option.match(customerEmail, {
                onNone: () => workspaceEmailRecipient,
                onSome: internalWorkspaceEmailRecipientFor,
              }),
              subject: yield* internalWorkspaceEmailSubject(
                passWithdrawalHeldUpEmailSubject()
              ),
              html: rendered.html,
              text: rendered.text,
              idempotencyKey: `contract-withdrawal-held-up:${withdrawal.id}`,
              tags: ["workspace-withdrawal-held-up"],
              metadata: metadataOf(withdrawal),
            };
            yield* emailService.send(message).pipe(Effect.asVoid);
          }
        ),
      } satisfies IWithdrawalEmails;
    })
  );
}
