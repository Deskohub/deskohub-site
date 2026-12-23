#!/usr/bin/env node
// @ts-check
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

// Usage: run-while-pr-head.mjs <pr-number> <sha> <command> [args...]
//
// Runs the command and exits with its exit code. Once the PR has a head other
// than <sha>, stops the command with everything it started and exits with 1.
// An empty PR number, as for a nightly target, only runs the command.
//
// The command can be the PR's own code, which could read this process's
// environment. So this never takes a GitHub token: it reads the PR head from
// the repository's public refs, and stopping the command needs no permission.

const run = promisify(execFile);
const [prNumber, targetSha, command, ...commandArgs] = process.argv.slice(2);
const pollSeconds = Number(process.env.RUN_WHILE_PR_HEAD_POLL_SECONDS ?? 15);
const graceSeconds = Number(process.env.RUN_WHILE_PR_HEAD_GRACE_SECONDS ?? 10);

if (!command) {
  console.error("run-while-pr-head needs a PR number, a SHA and a command");
  process.exit(2);
}

/** Reads the PR head, or returns undefined when the lookup fails. */
const readPrHead = async () => {
  try {
    const { stdout } = await run(
      "git",
      [
        "ls-remote",
        `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}.git`,
        `refs/pull/${prNumber}/head`,
      ],
      {
        // Outside the checkout, whose Git configuration belongs to the PR.
        cwd: "/",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        timeout: 20_000,
      }
    );
    // Git also lists refs that only end this way, such as a branch named
    // `x/refs/pull/7/head`.
    return stdout
      .split("\n")
      .map((line) => line.split("\t"))
      .find(([, ref]) => ref === `refs/pull/${prNumber}/head`)?.[0]
      ?.match(/^[0-9a-f]{40}$/)?.[0];
  } catch {
    return undefined;
  }
};

/** Resolves with the newer head. Only a real other SHA counts. */
const newerHead = async () => {
  while (true) {
    const head = await readPrHead();
    if (head === undefined) {
      console.error(`Could not read the head of PR #${prNumber}; will retry`);
    } else if (head !== targetSha) {
      return head;
    }
    await sleep(pollSeconds * 1000);
  }
};

/**
 * Stops a process and its descendants. Turbo and Playwright start theirs in
 * separate process groups, so this follows parent links. It remembers every
 * process it found, because one whose parent has exited loses its link.
 * @param {number} rootPid
 */
const stopTree = async (rootPid) => {
  const found = new Set([rootPid]);
  const findRunning = async () => {
    const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,stat="]);
    const processes = stdout
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .map(([pid, parent, state]) => ({
        parent: Number(parent),
        pid: Number(pid),
        running: !state?.startsWith("Z"),
      }));
    let known = 0;
    while (known !== found.size) {
      known = found.size;
      for (const { parent, pid } of processes) {
        if (found.has(parent)) found.add(pid);
      }
    }
    return processes
      .filter(({ pid, running }) => running && found.has(pid))
      .map(({ pid }) => pid);
  };
  /** @param {readonly number[]} pids @param {NodeJS.Signals} signal */
  const signalAll = (pids, signal) => {
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        // It exited in the meantime.
      }
    }
  };

  signalAll(await findRunning(), "SIGTERM");
  const deadline = Date.now() + graceSeconds * 1000;
  let running = await findRunning();
  while (running.length > 0) {
    if (Date.now() >= deadline) signalAll(running, "SIGKILL");
    await sleep(100);
    running = await findRunning();
  }
};

const child = spawn(command, commandArgs, { stdio: "inherit" });
// The Node types this project resolves leave out that a child process is an
// event emitter.
const childEvents = /** @type {import("node:events").EventEmitter} */ (
  /** @type {unknown} */ (child)
);
// Rejects, and so fails the step, if the command can't start.
const finished = once(childEvents, "exit").then(([code]) => ({
  exitCode: Number(code ?? 1),
}));

const outcome = await Promise.race([
  finished,
  ...(prNumber ? [newerHead().then((head) => ({ head }))] : []),
]);
if ("head" in outcome) {
  console.error(
    `PR #${prNumber} moved to ${outcome.head.slice(0, 7)}; stopping this run for ${targetSha?.slice(0, 7)}`
  );
  if (child.pid !== undefined) await stopTree(child.pid);
  process.exit(1);
}
process.exit(outcome.exitCode);
