import "server-only";

import { parseSetCookieHeader, toCookieOptions } from "better-auth/cookies";
import { cookies } from "next/headers";

/** Applies cookies explicitly from a Better Auth API call in a Server Action. */
export const applySetCookies = async (values: readonly string[]) => {
  if (values.length === 0) return;

  const store = await cookies();
  for (const value of values) {
    for (const [name, attributes] of parseSetCookieHeader(value)) {
      store.set(name, attributes.value, toCookieOptions(attributes));
    }
  }
};
