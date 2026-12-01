/** A list row that marks an invoice whose document could not be read. */
interface UnreadableListEntry {
  readonly documentUnavailable: true;
}

/** Whether the list row is an invoice whose document could not be read. */
export const isUnreadableInvoiceListEntry = <Entry extends object>(
  entry: Entry
): entry is Extract<Entry, UnreadableListEntry> =>
  "documentUnavailable" in entry;
