import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import { Schema } from "effect";
import isEmail from "validator/lib/isEmail.js";

/**
 * One extra test-send address as typed into the dialog, with admin copy. The
 * action validates it again with the customer email rules.
 */
export const createTestRecipientFieldSchema = (locale: Locale) =>
  Schema.Struct({
    email: Schema.Trim.check(
      Schema.isNonEmpty({
        message: m.emailCampaignsTestSendRecipientRequired({}, { locale }),
      }),
      Schema.makeFilter((email) => isEmail(email), {
        message: m.emailCampaignsTestSendRecipientInvalid({}, { locale }),
      })
    ),
  });

export type TestRecipientFieldSchema = ReturnType<
  typeof createTestRecipientFieldSchema
>;

/**
 * The confirmation code as typed: 8 letters or digits in any case, with an
 * optional hyphen in the middle. The send service normalizes it.
 */
export const createConfirmationCodeFieldSchema = (locale: Locale) =>
  Schema.Struct({
    code: Schema.Trim.check(
      Schema.isPattern(/^[a-z0-9]{4}-?[a-z0-9]{4}$/i, {
        message: m.emailCampaignsSendConfirmCodeInvalid({}, { locale }),
      })
    ),
  });

export type ConfirmationCodeFieldSchema = ReturnType<
  typeof createConfirmationCodeFieldSchema
>;
