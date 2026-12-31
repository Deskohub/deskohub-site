import { Predicate } from "effect";

type PageOutcome<A> =
  | { readonly kind: "ok"; readonly value: A }
  | { readonly kind: "redirect"; readonly location: string }
  | { readonly kind: "not-found" };

export const pageOutcome = async <A>(
  load: () => Promise<A>
): Promise<PageOutcome<A>> => {
  try {
    return { kind: "ok", value: await load() };
  } catch (signal) {
    const digest = Predicate.hasProperty(signal, "digest")
      ? signal.digest
      : undefined;
    if (!Predicate.isString(digest)) throw signal;
    const redirect = /^NEXT_REDIRECT;\w+;(.*);\d+;$/.exec(digest);
    if (redirect?.[1] !== undefined)
      return { kind: "redirect", location: redirect[1] };
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") {
      return { kind: "not-found" };
    }
    throw signal;
  }
};
