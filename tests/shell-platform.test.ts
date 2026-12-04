import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { resolveShellLaunch } from "../src/shell-platform.ts";
import { ShellManager } from "../src/shells.ts";

test("Pi shell launch honors legacy argv and WSL stdin without changing native flags", () => {
  const windowsEnv = { Path: "C:\\Windows\\System32" };
  const argv = resolveShellLaunch("printf 'a b'", undefined, "win32", {
    getShellConfig: () => ({ shell: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"] }),
    getShellEnv: () => windowsEnv
  });
  assert.deepEqual(argv.args, ["-c", "printf 'a b'"]);
  assert.equal(argv.env, windowsEnv);
  const stdin = resolveShellLaunch("echo ready", undefined, "win32", {
    getShellConfig: () => ({ shell: "C:\\Windows\\System32\\bash.exe", args: ["-s"], commandTransport: "stdin" })
  });
  assert.deepEqual(stdin.args, ["-s"]);
  assert.equal(stdin.input, "echo ready\n");
});

test("Pi 1.8 env transport keeps runner argv fixed and replaces inherited Windows key", () => {
  const command = "printf '%s\\n' \"quote; value\"\nexit 7";
  const inherited = { path: "bin", pi_bash_command: "wrong" };
  const launch = resolveShellLaunch(command, undefined, "win32", {
    getShellConfig: () => ({ shell: "bash.exe", args: ["-c", "native runner"], commandTransport: "env" }),
    SHELL_COMMAND_ENV_VAR: "PI_BASH_COMMAND"
  }, inherited);
  assert.deepEqual(launch.args, ["-c", "native runner"]);
  assert.deepEqual(launch.env, { path: "bin", PI_BASH_COMMAND: command });
  assert.equal(launch.input, undefined);
  assert.deepEqual(inherited, { path: "bin", pi_bash_command: "wrong" });
});

test("Windows uses native PowerShell fallback only for automatic discovery; explicit config errors stay visible", () => {
  const env = { SystemRoot: "C:\\Windows" };
  const native = { getShellConfig: () => { throw new Error("shell not found"); } };
  const command = 'Write-Output "ready; literal"\nexit 7';
  const launch = resolveShellLaunch(command, undefined, "win32", native, env);
  assert.equal(launch.kind, "powershell");
  assert.equal(launch.executable, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.match(Buffer.from(launch.args.at(-1)!, "base64").toString("utf16le"), /ready; literal/);
  assert.throws(() => resolveShellLaunch("x".repeat(12_000), undefined, "win32", native, env), /command-line limit/);
  assert.throws(() => resolveShellLaunch(command, "missing.exe", "win32", native, env), /shell not found/);
  assert.deepEqual(resolveShellLaunch("echo ready", undefined, "linux", {}, {}).args, ["-c", "echo ready"]);
});

test("stock Windows PowerShell fallback preserves Unicode, multiline commands, and exit code", { skip: process.platform !== "win32" }, async () => {
  const manager = new ShellManager(() => {}, undefined, { resolveLaunch: (command) => resolveShellLaunch(command, undefined, "win32", {}) });
  try {
    const job = manager.start({ cwd: tmpdir(), command: 'Write-Output "siap 🌏"\nexit 7' });
    assert.equal(await manager.wait([job.id], 10_000), true);
    assert.equal(manager.get(job.id)?.exitCode, 7);
    assert.deepEqual(manager.output(job.id), ["siap 🌏"]);
  } finally { manager.dispose(); }
});

test("Windows stop targets the PowerShell process tree while the leader is alive", { skip: process.platform !== "win32" }, async () => {
  const manager = new ShellManager(() => {}, undefined, { resolveLaunch: (command) => resolveShellLaunch(command, undefined, "win32", {}) });
  let descendant: number | undefined;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail("timed out waiting for Windows process tree");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  try {
    const job = manager.start({ cwd: tmpdir(), command: [
      '$shell = Join-Path $env:SystemRoot "System32\\WindowsPowerShell\\v1.0\\powershell.exe"',
      '$c = Start-Process -FilePath $shell -ArgumentList "-NoProfile", "-Command", "Start-Sleep -Seconds 20" -NoNewWindow -PassThru',
      'Write-Output "child=$($c.Id)"',
      'Start-Sleep -Seconds 20'
    ].join("\n") });
    await waitFor(() => {
      const match = /^child=(\d+)$/.exec(manager.output(job.id).at(-1) ?? "");
      if (match) descendant = Number(match[1]);
      return descendant !== undefined;
    });
    assert.equal(alive(descendant!), true);
    assert.equal(manager.kill(job.id), true);
    assert.equal(await manager.wait([job.id], 10_000), true);
    await waitFor(() => !alive(descendant!));
    assert.equal(manager.get(job.id)?.status, "killed");
  } finally {
    manager.dispose();
    if (descendant !== undefined && alive(descendant)) try { process.kill(descendant); } catch { /* already gone */ }
  }
});
