import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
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
    const stale = await verifyGoalCheck(root, [process.execPath, "-e", "process.exit(37)"], undefined, "0".repeat(40));
    assert.deepEqual(stale, { kind: "precondition", error: "verification candidate changed before the check" });
    const check = await verifyGoalCheck(root, [process.execPath, "-e", [
      'const fs = require("node:fs"); const cwd = process.cwd();',
      'if (cwd === process.argv[1] || fs.readFileSync("candidate.txt", "utf8") !== "original") process.exit(2);',
      'fs.writeFileSync("candidate.txt", "verification-only");'
    ].join(" "), root]);
    assert.deepEqual(check, { commit });
    assert.equal(await readFile(join(root, "candidate.txt"), "utf8"), "original");
    assert.equal(git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1);

    const nested = join(root, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "verify.mjs"), [
      'import { mkdir, writeFile } from "node:fs/promises";',
      'import { spawnSync } from "node:child_process";',
      'import { join } from "node:path";',
      'await mkdir("node_modules/.bin", { recursive: true });',
      'await writeFile("node_modules/.bin/app-test.mjs", "if (process.cwd().endsWith(\\"packages/app\\")) process.exit(0); process.exit(4);\\n");',
      'const result = spawnSync(process.execPath, [join("node_modules/.bin", "app-test.mjs")], { stdio: "inherit" });',
      'process.exit(result.status ?? 1);'
    ].join("\n"));
    git("add", "packages/app/verify.mjs");
    git("-c", "user.name=Pi Jar Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "-m", "nested verification wrapper");
    const nestedCheck = await verifyGoalCheck(nested, [process.execPath, "verify.mjs"]);
    assert.deepEqual(nestedCheck, { commit: git("rev-parse", "HEAD") });

    const failedCheck = await verifyGoalCheck(root, [process.execPath, "-e", "process.exit(9)"]);
    assert.equal(failedCheck.kind, "check");
    assert.match(failedCheck.error ?? "", /approved check failed/);
    const signaled = await verifyGoalCheck(root, [process.execPath, "-e", 'process.kill(process.pid, "SIGTERM")']);
    assert.equal(signaled.kind, "infrastructure");
    assert.match(signaled.error ?? "", /terminated by SIGTERM/);
    assert.equal((await verifyGoalCheck(root, [])).kind, "precondition");
    const background = [
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { detached: true, stdio: ["ignore", 1, 2] });',
      'child.unref();'
    ].join(" ");
    const drainFailure = await verifyGoalCheck(root, [process.execPath, "-e", background]);
    assert.equal(drainFailure.kind, "infrastructure");
    assert.match(drainFailure.error ?? "", /process output did not close/);
    const aborted = await verifyGoalCheck(root, [process.execPath, "-e", "process.exit(0)"], AbortSignal.abort());
    assert.equal("commit" in aborted, false);
    assert.equal(aborted.kind, "precondition");
    await writeFile(join(root, "candidate.txt"), "changed after receipt");
    assert.equal(await goalCandidate(root), undefined);
    const dirtyCandidate = await verifyGoalCheck(root, [process.execPath, "-e", "process.exit(0)"]);
    assert.equal(dirtyCandidate.kind, "precondition");
    assert.match(dirtyCandidate.error ?? "", /clean, committed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
