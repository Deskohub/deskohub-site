export const runPageSize = 100;
// GitHub's filtered workflow run search reports at most 1000 runs. At that
// total the listing may be truncated, so it can never prove completeness.
const runSearchCeiling = 1000;

/** The exact length of each page of a complete run listing, or undefined when no listing of this total can be complete. */
export function runPageLengths(total) {
  if (!Number.isSafeInteger(total) || total < 0 || total >= runSearchCeiling) return undefined;
  const lengths = [];
  for (let left = total; left > runPageSize; left -= runPageSize) lengths.push(runPageSize);
  lengths.push(total - runPageSize * lengths.length);
  return lengths;
}
