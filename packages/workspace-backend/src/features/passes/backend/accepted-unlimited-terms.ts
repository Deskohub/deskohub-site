import archive from "./unlimited-renewal-terms.json";

// Retain every accepted revision so delayed delivery uses the checkout text.
export const acceptedUnlimitedTerms = (hash: string) =>
  Object.entries(archive).find(([key]) => key === hash)?.[1];
