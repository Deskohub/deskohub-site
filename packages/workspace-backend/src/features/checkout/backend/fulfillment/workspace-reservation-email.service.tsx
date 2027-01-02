import type { DotyposCustomer } from "@deskohub/dotypos";
import { getCustomerDisplayName } from "@deskohub/dotypos";
import type { EmailDeliveryId } from "@deskohub/email";
import {
  EmailConfigTag,
  type EmailSendError,
  EmailServiceError,
  EmailServiceTag,
} from "@deskohub/email/backend/service";
import type {
  EmailAttachment,
  EmailMessage,
} from "@deskohub/email/types/email.types";
import {
  isSupportedLocale as isLocale,
  type SupportedLocale as Locale,
} from "@deskohub/i18n/locale-registry";
import { generateQrCodePngBuffer } from "@deskohub/qr-code";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { emailKindTags } from "@deskohub/workspace-domain/shared/email/email-kind";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { getWorkspaceCanonicalUrl } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Context, Effect, Layer, Option } from "effect";
import type { ReservationCancellationRefund } from "../../../../emails/reservation-cancellation";
import type { RenderedWorkspaceEmail } from "../../../../shared/backend/email/render-react-email";
import {
  internalWorkspaceEmailRecipientFor,
  workspaceEmailRecipient,
} from "../../../../shared/backend/email/workspace-email-recipients";
import { deploymentStageConfig } from "../../../../shared/deployment/deployment-stage.config";
import { workspaceCallbackOriginConfig } from "../../../../shared/deployment/workspace-url.config";
import { CustomerEmailLocaleService } from "../../../account/backend/customer-email-locale.service";
import {
  isCustomerOwnAuthor,
  type ReservationAuthor,
} from "../../../account/backend/reservation-author-directory.service";
import type { ReturnedPackEntry } from "../../../passes/backend/entry-pack-redemption";
import { createReservationAccessToken } from "../../../reservation/backend/reservation-access-token";
import {
  resolveReservationAccessPath,
  resolveReservationInvoicePath,
} from "../../../reservation/backend/reservation-access-url";
import type { WorkspaceReservationDetails } from "../../../reservation/backend/workspace-reservation.service";
import { ReservationInvitations } from "../../../reservation-invitees/backend/reservation-invitations.service";
import { resolveReservationStatusPath } from "../checkout/reservation-status-url";
import {
  customerAccessEmailKind,
  paidFulfillmentSource,
} from "./customer-access-email-kind";
import {
  createWorkspaceCheckoutWifiQrPayload,
  type WorkspaceCheckoutNetworkDetails,
  WorkspaceCheckoutNetworkDetailsService,
  workspaceCheckoutCustomerNetworkDetails,
} from "./network-details.service";
import {
  renderCustomerReservationEmail,
  renderReservationAuthorEmail,
  renderReservationCancellationEmail,
  renderReservationNotificationEmail,
  renderReservationRestorationEmail,
} from "./reservation-emails";
import {
  reservationRestorationEmailKind,
  toCancelledAtMicroseconds,
} from "./reservation-notice-email-kind";

export interface IWorkspaceReservationEmailService {
  readonly sendPaidReservationEmails: (input: {
    readonly reservation: WorkspaceReservationDetails;
    readonly customerEmailLocale: Locale;
    /** The confirmation generation's provider key, chosen by fulfillment. */
    readonly customerEmailIdempotencyKey?: string;
    /**
     * The reservation's author, or null when it has none. An active author
     * who booked for another customer also gets a confirmation of their own.
     */
    readonly author: ReservationAuthor | null;
    /** The paid amount shown in the staff notification email. */
    readonly paidAmount?: Money;
  }) => Effect.Effect<EmailDeliveryId, EmailSendError>;
  readonly sendCancellationEmail: (input: {
    readonly reservation: WorkspaceReservationDetails;
    /** The cancellation's recorded `reservation_cancelled_at`. */
    readonly cancelledAt: Temporal.Instant;
    /** The entry the cancellation gave back to the customer's Entry pack. */
    readonly returnedEntry: ReturnedPackEntry | null;
    /** What is known about the payment refund at send time. */
    readonly refund?: ReservationCancellationRefund;
  }) => Effect.Effect<void, EmailSendError>;
  /**
   * Tells the customer that an administrator restored their cancelled
   * reservation. When the restoration issued a new access code, the email
   * links the access page that shows it.
   */
  readonly sendRestorationEmail: (input: {
    readonly reservation: WorkspaceReservationDetails;
    /** When the cancellation this restoration undid was recorded. */
    readonly cancelledAt: Temporal.Instant;
    /**
     * Whether the restoration issued a new access code in place of one whose
     * removal was confirmed; the email then tells the customer that the
     * earlier code no longer works.
     */
    readonly accessReissued: boolean;
    /** Whether the reservation took back the entry its cancellation returned. */
    readonly entryRetaken: boolean;
  }) => Effect.Effect<void, EmailSendError>;
}

/** The last day a returned entry can be used, unless its pack has expired. */
const getEntryLastDay = (
  { validUntil }: ReturnedPackEntry,
  returnedAt: Temporal.Instant
) => {
  const entryLastDay = Temporal.PlainDate.from(validUntil).subtract({
    days: 1,
  });
  return Temporal.PlainDate.compare(
    getWorkspaceDate(returnedAt),
    entryLastDay
  ) <= 0
    ? { entryLastDay }
    : undefined;
};

const authorConfirmationCategory = "workspace-reservation-author-confirmation";
const workspaceNetworkQrContentId = "workspace-wifi-qr";

// The author confirmation is sent once per reservation; fulfillment retries
// and customer delivery recovery reuse this key, so the provider collapses
// them into the first send.
const createAuthorConfirmationIdempotencyKey = (
  reservationId: WorkspaceReservationId
) => `${authorConfirmationCategory}-${reservationId}`;

/**
 * A reservation can be cancelled and restored several times, and providers
 * drop a repeated key for a day. The recorded cancellation instant names one
 * cancellation and the one restoration that undoes it, so each has its own
 * key and a retry of either keeps it. The key holds the instant at the
 * precision the database stores, so one read back gives the same key.
 */
const createCustomerNoticeIdempotencyKey = (input: {
  readonly category: string;
  readonly reservationId: WorkspaceReservationId;
  readonly cancelledAt: Temporal.Instant;
}) =>
  `${input.category}-${input.reservationId}-${input.cancelledAt.toString({ smallestUnit: "microsecond" })}`;

type ActiveReservationAuthor = Extract<ReservationAuthor, { kind: "active" }>;

/**
 * The author who gets a confirmation of their own: an active account that
 * booked for another customer. A deleted author, an authorless reservation,
 * and a customer's own booking get none.
 */
const getConfirmableAuthor = (
  author: ReservationAuthor | null,
  reservation: WorkspaceReservationDetails
): ActiveReservationAuthor | undefined =>
  author?.kind === "active" &&
  !isCustomerOwnAuthor(author, reservation.dotyposCustomerId)
    ? author
    : undefined;

const getReservationLocale = (locale: string): Locale =>
  isLocale(locale) ? locale : "cs-CZ";

/**
 * Resolves the customer email language for one reservation: a linked account
 * with a saved language preference uses it, while an unlinked guest or
 * an account without a preference keeps the reservation locale. A preference
 * read failure fails the email send instead of silently guessing a wrong
 * customer preference.
 *
 * Exported for the paid-fulfillment workflow, which must resolve and retain
 * the locale before a generation's first provider send so failed and
 * accepted-but-unrecorded retries keep a locale-stable idempotency key.
 */
export const createCustomerEmailLocaleResolver =
  (emailLocale: CustomerEmailLocaleService["Service"]) =>
  (reservation: WorkspaceReservationDetails) =>
    emailLocale.byDotyposCustomer(reservation.dotyposCustomerId).pipe(
      Effect.flatMap((resolved) =>
        resolved.kind === "account"
          ? Effect.succeed(resolved.locale)
          : Effect.succeed(getReservationLocale(reservation.locale))
      ),
      Effect.mapError(
        (cause) =>
          new EmailServiceError(
            "Workspace reservation customer email language could not be determined.",
            cause
          )
      ),
      Effect.tapError((cause) =>
        Effect.logError(
          "Workspace reservation customer email language read failed",
          { cause, workspaceReservationId: reservation.id }
        )
      )
    );

const accessUrlError = (cause: unknown) =>
  new EmailServiceError(
    "Workspace reservation access URL could not be created.",
    cause
  );

const currentDeploymentEnvironment = deploymentStageConfig.pipe(
  Effect.mapError(
    (cause) =>
      new EmailServiceError(
        "Workspace deployment environment is unavailable.",
        cause
      )
  )
);

const getCustomerName = (customer: DotyposCustomer) =>
  getCustomerDisplayName(customer) ||
  customer.email?.trim() ||
  "Workspace customer";

/** The staff notification's facts: the reservation, price, admin link, and contact. */
const createReservationNotification = (
  reservation: WorkspaceReservationDetails,
  price?: Money
) => ({
  reservation,
  customer: {
    name: getCustomerName(reservation.customer),
    email: reservation.customer.email?.trim(),
    phone: reservation.customer.phone,
  },
  ...(price && { price }),
  adminUrl: getWorkspaceCanonicalUrl(
    `/admin/reservations/${encodeURIComponent(reservation.id)}`
  ),
});

const createWorkspaceNetworkQrAttachment = (
  networkDetails: WorkspaceCheckoutNetworkDetails
): Effect.Effect<EmailAttachment, EmailServiceError> =>
  Effect.tryPromise({
    try: async () => ({
      content: await generateQrCodePngBuffer(
        createWorkspaceCheckoutWifiQrPayload(networkDetails),
        {
          errorCorrectionLevel: "M",
          margin: 2,
          width: 280,
        }
      ),
      contentId: workspaceNetworkQrContentId,
      contentType: "image/png",
      filename: "workspace-wifi-qr.png",
    }),
    catch: (cause) =>
      new EmailServiceError(
        "Workspace reservation Wi-Fi QR code could not be generated.",
        cause
      ),
  });

export const createWorkspaceReservationCustomerEmailPreviewHtml = Effect.fn(
  "WorkspaceReservationEmailService.renderCustomerPreview"
)(
  (input: {
    readonly locale: Locale;
    readonly accessUrl: string;
    readonly invoiceUrl: string;
    readonly reservation: WorkspaceReservationDetails;
  }) =>
    createPreviewNetworkQrPng().pipe(
      Effect.flatMap((networkQrPng) =>
        renderCustomerReservationEmail({
          locale: input.locale,
          reservation: input.reservation,
          accessUrl: input.accessUrl,
          invoiceUrl: input.invoiceUrl,
          network: {
            ssid: workspaceCheckoutCustomerNetworkDetails.ssid,
            password: workspaceCheckoutCustomerNetworkDetails.password,
            qrImageSrc: `data:image/png;base64,${networkQrPng.toString("base64")}`,
          },
        })
      ),
      Effect.map(({ html }) => html)
    )
);

const createPreviewNetworkQrPng = () =>
  Effect.tryPromise({
    try: () =>
      generateQrCodePngBuffer(
        createWorkspaceCheckoutWifiQrPayload(
          workspaceCheckoutCustomerNetworkDetails
        ),
        {
          errorCorrectionLevel: "M",
          margin: 2,
          width: 280,
        }
      ),
    catch: (cause) =>
      new EmailServiceError(
        "Workspace reservation preview Wi-Fi QR code could not be generated.",
        cause
      ),
  });

/**
 * The author's status page link. The author's own session authorizes the
 * page, so the link carries no reservation capability.
 */
const createAuthorStatusUrl = Effect.fn(
  "WorkspaceReservationEmailService.createAuthorStatusUrl"
)(function* (input: {
  readonly reservation: WorkspaceReservationDetails;
  readonly locale: Locale;
}) {
  const origin = yield* workspaceCallbackOriginConfig;
  const path = yield* resolveReservationStatusPath({
    locale: input.locale,
    orderId: input.reservation.id,
    setBypassCookie: true,
  });
  return new URL(path, origin).toString();
});

export const createReservationAuthorEmailPreviewHtml = Effect.fn(
  "WorkspaceReservationEmailService.renderAuthorPreview"
)(
  (input: {
    readonly locale: Locale;
    readonly statusUrl: string;
    readonly reservation: WorkspaceReservationDetails;
  }) => renderReservationAuthorEmail(input).pipe(Effect.map(({ html }) => html))
);

export const createWorkspaceReservationNotificationEmailPreviewHtml = Effect.fn(
  "WorkspaceReservationEmailService.renderNotificationPreview"
)((input: { readonly reservation: WorkspaceReservationDetails }) =>
  renderReservationNotificationEmail(
    createReservationNotification(input.reservation)
  ).pipe(Effect.map(({ html }) => html))
);

export class WorkspaceReservationEmailService extends Context.Service<
  WorkspaceReservationEmailService,
  IWorkspaceReservationEmailService
>()(
  "@deskohub-workspace/checkout/fulfillment/WorkspaceReservationEmailService"
) {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const emailService = yield* EmailServiceTag;
      const emailConfig = yield* EmailConfigTag;
      const networkDetailsService =
        yield* WorkspaceCheckoutNetworkDetailsService;
      const emailLocaleService = yield* CustomerEmailLocaleService;
      const invitations = yield* ReservationInvitations;
      const resolveCustomerEmailLocale =
        createCustomerEmailLocaleResolver(emailLocaleService);

      // Idempotent provider retries resend the same key, so each token must
      // be a pure function of the reservation and its locale; anchor
      // issuance at the reservation's immutable start.
      const createProtectedReservationUrl = Effect.fn(
        "WorkspaceReservationEmailService.createProtectedReservationUrl"
      )(function* (
        reservation: WorkspaceReservationDetails,
        linkLocale: Locale,
        resolvePath: typeof resolveReservationAccessPath
      ) {
        const origin = yield* workspaceCallbackOriginConfig;
        const accessToken = yield* createReservationAccessToken(
          { orderId: reservation.id, locale: linkLocale },
          { now: () => reservation.reservedFrom.epochMilliseconds }
        );
        const path = yield* resolvePath({
          locale: linkLocale,
          orderId: reservation.id,
          accessToken,
          setBypassCookie: true,
        });
        return new URL(path, origin).toString();
      });

      const createCustomerAccessUrls = Effect.fn(
        "WorkspaceReservationEmailService.createCustomerAccessUrls"
      )(function* (reservation: WorkspaceReservationDetails, locale: Locale) {
        return {
          // The access link only needs its token and URL to agree, and the
          // proxy exchanges it before any locale decision, so it follows the
          // email language.
          accessUrl: yield* createProtectedReservationUrl(
            reservation,
            locale,
            resolveReservationAccessPath
          ),
          // The invoice page issues the invoice in the reservation's locale
          // and validates it against the URL, so its link keeps that locale
          // even when the email follows the customer's saved preference.
          invoiceUrl: yield* createProtectedReservationUrl(
            reservation,
            getReservationLocale(reservation.locale),
            resolveReservationInvoicePath
          ),
        };
      });

      /**
       * Sends an administrator's notice about one reservation to its
       * customer, in the customer's email language.
       */
      const sendCustomerNotice = Effect.fn(
        "WorkspaceReservationEmailService.sendCustomerNotice"
      )(function* (input: {
        readonly reservation: WorkspaceReservationDetails;
        readonly cancelledAt: Temporal.Instant;
        readonly category: string;
        readonly render: (
          locale: Locale
        ) => Effect.Effect<
          RenderedWorkspaceEmail & { readonly subject: string },
          EmailSendError
        >;
      }) {
        const { reservation } = input;
        const locale = yield* resolveCustomerEmailLocale(reservation);
        const customerEmail = reservation.customer.email?.trim();
        if (!customerEmail) {
          return yield* new EmailServiceError(
            "Workspace reservation customer email is missing."
          );
        }
        const rendered = yield* input.render(locale);
        const message: EmailMessage = {
          from: emailConfig.defaultFrom,
          to: { email: customerEmail },
          replyTo: workspaceEmailRecipient,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          tags: [input.category],
          idempotencyKey: createCustomerNoticeIdempotencyKey({
            category: input.category,
            reservationId: reservation.id,
            cancelledAt: input.cancelledAt,
          }),
          metadata: {
            deploymentEnvironment: yield* currentDeploymentEnvironment,
            source: "workspace-reservation-administration",
            workspaceReservationId: reservation.id,
            cancelledAtMicroseconds: toCancelledAtMicroseconds(
              input.cancelledAt
            ),
            dotyposReservationId: reservation.dotyposReservationId,
          },
        };
        yield* emailService.send(message).pipe(Effect.asVoid);
      });

      const sendAuthorEmail = (input: {
        readonly reservation: WorkspaceReservationDetails;
        readonly author: ActiveReservationAuthor;
        readonly rendered: Effect.Success<
          ReturnType<typeof renderReservationAuthorEmail>
        >;
      }) =>
        currentDeploymentEnvironment.pipe(
          Effect.flatMap((deploymentEnvironment) =>
            emailService.send({
              from: emailConfig.defaultFrom,
              to: { email: input.author.email },
              replyTo: workspaceEmailRecipient,
              subject: input.rendered.subject,
              html: input.rendered.html,
              text: input.rendered.text,
              tags: [authorConfirmationCategory],
              idempotencyKey: createAuthorConfirmationIdempotencyKey(
                input.reservation.id
              ),
              metadata: {
                deploymentEnvironment,
                source: paidFulfillmentSource,
                workspaceReservationId: input.reservation.id,
              },
            })
          )
        );

      const sendAuthorConfirmation = Effect.fn(
        "WorkspaceReservationEmailService.sendAuthorConfirmation"
      )(
        (input: {
          readonly reservation: WorkspaceReservationDetails;
          readonly author: ActiveReservationAuthor;
        }) =>
          Effect.succeed(input).pipe(
            Effect.let(
              "locale",
              ({ reservation, author }) =>
                author.locale ?? getReservationLocale(reservation.locale)
            ),
            Effect.bind("statusUrl", createAuthorStatusUrl),
            Effect.bind("rendered", ({ locale, reservation, statusUrl }) =>
              renderReservationAuthorEmail({ locale, reservation, statusUrl })
            ),
            Effect.flatMap(sendAuthorEmail)
          )
      );

      return {
        sendCancellationEmail: Effect.fn(
          "WorkspaceReservationEmailService.sendCancellationEmail"
        )(({ reservation, cancelledAt, returnedEntry, refund }) =>
          sendCustomerNotice({
            reservation,
            cancelledAt,
            category: "workspace-reservation-cancellation",
            render: Effect.fn(function* (locale) {
              const statusUrl = yield* createAuthorStatusUrl({
                reservation,
                locale,
              }).pipe(
                Effect.orElseSucceed(() =>
                  getWorkspaceCanonicalUrl(
                    `/${locale}/reservation/status/${encodeURIComponent(reservation.id)}`
                  )
                )
              );
              return yield* renderReservationCancellationEmail({
                locale,
                reservation,
                statusUrl,
                ...(refund && { refund }),
                ...(returnedEntry &&
                  getEntryLastDay(returnedEntry, cancelledAt)),
              });
            }),
          })
        ),
        sendRestorationEmail: Effect.fn(
          "WorkspaceReservationEmailService.sendRestorationEmail"
        )(({ reservation, cancelledAt, accessReissued, entryRetaken }) =>
          sendCustomerNotice({
            reservation,
            cancelledAt,
            category: reservationRestorationEmailKind.category,
            render: Effect.fn(function* (locale) {
              // The same access link as the confirmation's, in the email
              // language; the access page shows the newly issued code.
              const accessUrl = accessReissued
                ? yield* createProtectedReservationUrl(
                    reservation,
                    locale,
                    resolveReservationAccessPath
                  ).pipe(Effect.mapError(accessUrlError))
                : undefined;
              return yield* renderReservationRestorationEmail({
                locale,
                reservation,
                entryRetaken,
                ...(accessUrl && { accessUrl }),
              });
            }),
          })
        ),
        sendPaidReservationEmails: Effect.fn(
          "WorkspaceReservationEmailService.sendPaidReservationEmails"
        )(function* (input) {
          const { reservation } = input;
          const locale = input.customerEmailLocale;
          const customer = reservation.customer;
          const customerName = getCustomerName(customer);
          const customerEmail = customer.email?.trim();
          const networkDetails =
            yield* networkDetailsService.resolveCustomerNetworkDetails({
              reservation,
            });
          const { accessUrl, invoiceUrl } = yield* createCustomerAccessUrls(
            reservation,
            locale
          ).pipe(Effect.mapError(accessUrlError));
          const metadata = {
            deploymentEnvironment: yield* currentDeploymentEnvironment,
            source: paidFulfillmentSource,
            workspaceReservationId: reservation.id,
            dotyposReservationId: reservation.dotyposReservationId,
            dotyposCustomerId: reservation.dotyposCustomerId,
            dotyposReservationStartDate: reservation.reservedFrom.toString(),
            dotyposReservationEndDate: reservation.reservedUntil.toString(),
          };

          if (!customerEmail) {
            yield* Effect.logWarning(
              "Workspace reservation customer email skipped: missing customer email",
              { workspaceReservationId: reservation.id }
            );
            return yield* Effect.fail(
              new EmailServiceError(
                "Workspace reservation customer email is missing."
              )
            );
          }

          const networkQrAttachment = yield* createWorkspaceNetworkQrAttachment(
            networkDetails
          ).pipe(
            Effect.catch((cause) =>
              Effect.logError(
                "Workspace reservation Wi-Fi QR attachment skipped",
                {
                  cause,
                  workspaceReservationId: reservation.id,
                }
              ).pipe(Effect.as(undefined))
            )
          );
          const people = yield* invitations.bookerPeople(reservation);
          const renderedCustomerEmail = yield* renderCustomerReservationEmail({
            locale,
            reservation,
            accessUrl,
            invoiceUrl,
            ...(Option.isSome(people) && { people: people.value }),
            network: {
              ssid: networkDetails.ssid,
              password: networkDetails.password,
              qrImageSrc: networkQrAttachment
                ? `cid:${networkQrAttachment.contentId}`
                : undefined,
            },
          });
          const customerMessage: EmailMessage = {
            from: emailConfig.defaultFrom,
            to: { email: customerEmail },
            replyTo: workspaceEmailRecipient,
            subject: renderedCustomerEmail.subject,
            html: renderedCustomerEmail.html,
            text: renderedCustomerEmail.text,
            attachments: [networkQrAttachment].filter(
              (attachment): attachment is EmailAttachment => Boolean(attachment)
            ),
            ...emailKindTags(customerAccessEmailKind, metadata),
            ...(input.customerEmailIdempotencyKey && {
              idempotencyKey: input.customerEmailIdempotencyKey,
            }),
          };

          const customerSendResult = yield* emailService
            .send(customerMessage)
            .pipe(
              Effect.tapError((cause) =>
                Effect.logError("Workspace reservation customer email failed", {
                  cause,
                  workspaceReservationId: reservation.id,
                })
              )
            );

          // Each invited person gets their own invitation once the booker's
          // confirmation is out; a failed one never fails fulfillment.

          const confirmableAuthor = getConfirmableAuthor(
            input.author,
            reservation
          );
          if (confirmableAuthor) {
            // Best effort: the customer confirmation alone decides the
            // fulfillment outcome.
            yield* sendAuthorConfirmation({
              reservation,
              author: confirmableAuthor,
            }).pipe(
              Effect.catchCause(() =>
                Effect.logError(
                  "Workspace reservation author confirmation failed",
                  {
                    code: "fulfillment.author-confirmation.send-failed",
                    workspaceReservationId: reservation.id,
                  }
                )
              )
            );
          }

          yield* Effect.gen(function* () {
            if (!input.paidAmount) {
              yield* Effect.logWarning(
                "Sending staff paid reservation email without a loaded paid amount",
                {
                  code: "fulfillment.staff-email.paid-amount-unavailable",
                  workspaceReservationId: reservation.id,
                }
              );
            }
            const renderedInternalEmail =
              yield* renderReservationNotificationEmail(
                createReservationNotification(reservation, input.paidAmount)
              );
            const internalMessage: EmailMessage = {
              from: emailConfig.defaultFrom,
              to: internalWorkspaceEmailRecipientFor(customerEmail),
              replyTo: { email: customerEmail, name: customerName },
              subject: renderedInternalEmail.subject,
              html: renderedInternalEmail.html,
              text: renderedInternalEmail.text,
              tags: ["workspace-paid-reservation-internal"],
              metadata,
            };

            yield* emailService.send(internalMessage);
          }).pipe(
            Effect.tapError((cause) =>
              Effect.logError("Workspace reservation internal email failed", {
                cause,
                workspaceReservationId: reservation.id,
              })
            ),
            Effect.ignore
          );

          return customerSendResult.id;
        }),
      };
    })
  );
}
