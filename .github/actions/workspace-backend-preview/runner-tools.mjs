import { spawn } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

/** Not writable by anyone but this user (or root, for system directories). */
export const privatelyOwned = (stats, uid) =>
  (stats.uid === uid || stats.uid === 0) && (stats.mode & 0o022) === 0;

/** The caller's canonical, empty directory, private to this user. */
export const privateEmptyDirectory = async (directory) => {
  const uid = process.getuid?.();
  if (uid === undefined || typeof directory !== "string" || !isAbsolute(directory)) return false;
  try {
    if ((await realpath(directory)) !== directory) return false;
    const stats = await lstat(directory);
    return stats.isDirectory() && stats.uid === uid && (stats.mode & 0o077) === 0 &&
      (await readdir(directory)).length === 0;
  } catch {
    return false;
  }
};

// Installed Git and Docker may be root-owned. The downloaded Crane binary
// must belong to this runner user.
export async function trustedTool(tool, { allowRoot = false } = {}) {
  const uid = process.getuid?.();
  if (uid === undefined || typeof tool !== "string" || !isAbsolute(tool)) return false;
  try {
    if ((await realpath(tool)) !== tool) return false;
    const file = await lstat(tool);
    if (!file.isFile() || !privatelyOwned(file, uid) || (file.mode & 0o100) === 0) return false;
    if (!allowRoot && file.uid !== uid) return false;
    const parent = await lstat(dirname(tool));
    return parent.isDirectory() && privatelyOwned(parent, uid);
  } catch {
    return false;
  }
}

/**
 * Runs a tool once without a shell. Resolves to its stdout (at most
 * `maxOutput` bytes; 0 discards it) on a clean exit 0 in time, else undefined.
 * Stderr is always discarded: it can hold provider or build output.
 */
export const runTool = (tool, args, { cwd, env, timeoutMs, input, maxOutput = 0 }) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn(tool, args, {
        cwd,
        env,
        shell: false,
        stdio: [input === undefined ? "ignore" : "pipe", maxOutput > 0 ? "pipe" : "ignore", "ignore"],
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
      });
    } catch {
      resolve(undefined);
      return;
    }
    const chunks = [];
    let size = 0;
    let overflow = false;
    child.stdout?.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxOutput) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
    child.on("error", () => resolve(undefined));
    child.on("close", (code, signal) => {
      resolve(code === 0 && signal === null && !overflow ? Buffer.concat(chunks).toString("utf8") : undefined);
    });
  });
