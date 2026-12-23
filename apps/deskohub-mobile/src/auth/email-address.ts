import isEmail from "validator/lib/isEmail.js";

/**
 * Whether the Workspace takes a trimmed value as an email address: the check
 * its contact, invitee and account schemas apply.
 */
export const isEmailAddress = (value: string): boolean => isEmail(value);
