import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

/** A contact form submission the website already validated. */
export const ContactSubmissionRequest = Schema.Struct({
  name: Schema.String,
  email: Schema.String,
  phone: Schema.optional(Schema.String),
  message: Schema.String,
});

export class ContactSubmissionUnavailable extends Schema.TaggedError<ContactSubmissionUnavailable>()(
  "ContactSubmissionUnavailable",
  {}
) {}

export class ContactRpcs extends RpcGroup.make(
  Rpc.make("Contact.submit", {
    payload: ContactSubmissionRequest,
    error: ContactSubmissionUnavailable,
  })
).middleware(CallerContext) {}
