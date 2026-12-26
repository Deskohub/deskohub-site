// Reads the checked-out repository's history for the OTA release scripts.

export const runGit = (
  args: readonly string[]
): {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
} => {
  const proc = Bun.spawnSync(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
};

export const readGitFile = (ref: string, path: string): string | null => {
  const result = runGit(["show", `${ref}:${path}`]);
  return result.ok ? result.stdout : null;
};

export const readChangedFiles = (
  fromRef: string,
  toRef: string
): readonly string[] => {
  // `--no-renames` reports both the deleted source and added destination when a
  // file is renamed (e.g. moving `widget.native.tsx` to `widget.web.tsx`), and
  // `-z` avoids path quoting.
  const result = runGit([
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    fromRef,
    toRef,
  ]);
  if (!result.ok) {
    throw new Error(
      `git diff --no-renames --name-only -z ${fromRef} ${toRef} failed: ${result.stderr.trim()}`
    );
  }
  return result.stdout.split("\0").filter((line) => line !== "");
};

export const resolveCommit = (ref: string): string => {
  const result = runGit(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!result.ok) {
    throw new Error(`Could not resolve commit ${ref}: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
};

export const isAncestor = (ancestor: string, descendant: string): boolean =>
  runGit(["merge-base", "--is-ancestor", ancestor, descendant]).ok;
