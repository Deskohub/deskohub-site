// Shape of a Cloud provider timestamp, including nanosecond fractions.
// A caller comparing instants must separately validate the calendar date.
export const providerTimestampPattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
