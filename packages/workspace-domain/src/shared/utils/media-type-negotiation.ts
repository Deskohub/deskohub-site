import Negotiator from "negotiator";

/**
 * The offered media type the request's `Accept` header prefers, by quality
 * and specificity (RFC 9110). Ties go to the earlier offer, so the first one
 * also serves requests without an `Accept` header. `undefined` when the
 * header accepts none of them.
 */
export const preferredMediaType = <const MediaType extends string>(
  headers: Headers,
  offered: readonly [MediaType, ...MediaType[]]
): MediaType | undefined => {
  const accept = headers.get("accept");
  const preferred = new Negotiator({
    headers: accept === null ? {} : { accept },
  }).mediaType([...offered]);
  return offered.find((mediaType) => mediaType === preferred);
};

/**
 * Whether the `Accept` header names the media type itself, rather than only
 * covering it with a wildcard such as `text/*`.
 */
export const namesMediaType = (headers: Headers, mediaType: string): boolean =>
  new Negotiator({ headers: { accept: headers.get("accept") ?? "" } })
    .mediaTypes()
    .some((accepted) => accepted.toLowerCase() === mediaType);
