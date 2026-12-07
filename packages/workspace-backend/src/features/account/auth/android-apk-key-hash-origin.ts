/**
 * The WebAuthn origin Android Credential Manager reports for an app signed
 * with the given certificate: the fingerprint bytes in unpadded base64url
 * after `android:apk-key-hash:`.
 */
export const androidApkKeyHashOrigin = (certificateFingerprint: string) =>
  `android:apk-key-hash:${Buffer.from(
    certificateFingerprint.replaceAll(":", ""),
    "hex"
  ).toString("base64url")}`;
