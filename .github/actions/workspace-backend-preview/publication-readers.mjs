import { accessTokenPattern, ownEnumerableValue } from "./inventory-evidence.mjs";

// Retain the presence of the reader, even when it is malformed. A broken
// installation can never turn into a standalone publication.
export const optionalPublicationReader = (input, name) =>
  name in input ? { [name]: ownEnumerableValue(input, name) } : {};

export const bindingReaders = (input) =>
  optionalPublicationReader(input, "bindingJournalToken");

export const publicationTokens = (context) => [
  context.approvalAccessToken,
  context.sandboxAccessToken,
  context.changeAccessToken,
  context.progressAccessToken,
  ...Object.values(bindingReaders(context)),
];

export function separateRecordReader(input) {
  if (!Object.hasOwn(input, "bindingJournalToken")) return true;
  const { bindingJournalToken: token } = input;
  return (
    typeof token === "string" &&
    accessTokenPattern.test(token) &&
    ![
      input.approvalAccessToken,
      input.sandboxAccessToken,
      input.changeAccessToken,
      input.progressAccessToken,
      input.receiptAccessToken,
      input.journalAccessToken,
      input.retirementAccessToken,
      ...Object.values(input.credentials),
    ].includes(token)
  );
}
