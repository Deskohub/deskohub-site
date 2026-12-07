import {
  Caller,
  ContactRpcs,
  ContactSubmissionUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { ReportedWorkspaceEmail } from "../../shared/backend/config/reported-email.config";
import { ContactService } from "./backend/contact.service";

/**
 * Delivers contact submissions the website validated over `delivery`. It is
 * built per call, so a process without email configuration still starts and
 * answers submissions as unavailable.
 */
export const contactRpcHandlersOver = <E, R>(
  delivery: Layer.Layer<ContactService, E, R>
) =>
  ContactRpcs.toLayer(
    ContactRpcs.of({
      "Contact.submit": Effect.fnUntraced(
        function* (submission) {
          const { locale } = yield* Caller;
          const contact = yield* ContactService;
          yield* contact.submit(submission, locale);
        },
        Effect.provide(delivery),
        Effect.tapCause((cause) =>
          Effect.logWarning("Contact submission could not be delivered", cause)
        ),
        Effect.mapError(() => new ContactSubmissionUnavailable()),
        Effect.catchDefect(() =>
          Effect.fail(new ContactSubmissionUnavailable())
        )
      ),
    })
  );

export const ContactRpcHandlers = contactRpcHandlersOver(
  ContactService.Default.pipe(
    Layer.provide(ReportedWorkspaceEmail.LiveOverDatabase)
  )
);
