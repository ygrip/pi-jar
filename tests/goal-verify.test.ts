import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { goalCandidate, verifyGoalCheck } from "../src/goal-verify.ts";

test("approved check runs on exact committed contents away from the normal checkout", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-jar-verify-test-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init", "-q");
    await writeFile(join(root, "candidate.txt"), "original");
    git("add", "candidate.txt");
    git("-c", "user.name=Pi Jar Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "-m", "candidate");
    const commit = git("rev-parse", "HEAD");
    assert.equal(await goalCandidate(root), commit);
    const check = await verifyGoalCheck(root, [process.execPath, "-e", [
      'const fs = require("node:fs"); const cwd = process.cwd();',
      'if (cwd === process.argv[1] || fs.readFileSync("candidate.txt", "utf8") !== "original") process.exit(2);',
      'fs.writeFileSync("candidate.txt", "verification-only");'
    ].join("\n"), root]);
    assert.deepEqual(check, { commit });
    assert.equal(await readFile(join(root, "candidate.txt"), "utf8"), "original");
    assert.equal(git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1);

    assert.match((await verifyGoalCheck(root, [process.execPath, "-e", "process.exit(9)"])).error ?? "", /approved check failed/);
    const background = [
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { detached: true, stdio: ["ignore", 1, 2] });',
      'child.unref();'
    ].join("\n");
    assert.match((await verifyGoalCheck(root, [process.execPath, "-e", background])).error ?? "", /process output did not close/);
    const aborted = AbortSignal.abort();
    assert.equal((await verifyGoalCheck(root, [process.execPath, "-e", "process.exit(0)"], aborted)).commit, undefined);
    await writeFile(join(root, "candidate.txt"), "changed after receipt");
    assert.equal(await goalCandidate(root), undefined);
    assert.match((await verifyGoalCheck(root, [process.execPath, "-e", "process.exit(0)"])).error ?? "", /clean, committed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
