import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";

export const maxArchiveBytes = 512 * 1024 * 1024;
export const bareDigestPattern = /^[0-9a-f]{64}$/;

/**
 * Verify a bounded, single-link archive. When transferring, hash exactly the
 * bytes copied into a new private file so the publisher uses verified bytes.
 */
const hashArchive = async (archive, target) => {
  if ((await realpath(archive)) !== archive) return undefined;
  const source = await open(archive, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let sink;
  try {
    const before = await source.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size === 0 || before.size > maxArchiveBytes) return undefined;
    if (target !== undefined) {
      sink = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > before.size) return undefined;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      if (sink && (await sink.write(chunk)).bytesWritten !== bytesRead) return undefined;
    }
    await sink?.sync();
    return total === before.size ? hash.digest("hex") : undefined;
  } finally {
    await Promise.all([sink?.close(), source.close()]);
  }
};

export const imageArchiveDigest = (archive) => hashArchive(archive);

export const verifyImageArchive = async (archive, archiveDigest, target) =>
  typeof archiveDigest === "string" && bareDigestPattern.test(archiveDigest) &&
  (await hashArchive(archive, target)) === archiveDigest;

/** Not writable by anyone but this user (or root, for system directories). */
export const privatelyOwned = (stats, uid) =>
  (stats.uid === uid || stats.uid === 0) && (stats.mode & 0o022) === 0;
