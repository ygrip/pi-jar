import * as pi from "@earendil-works/pi-coding-agent";

interface NativeShellConfig { shell: string; args: readonly string[]; commandTransport?: "argv" | "stdin" | "env" }
interface NativeShellAPI {
  getShellConfig?: (shellPath?: string) => NativeShellConfig;
  getShellEnv?: () => NodeJS.ProcessEnv;
  SHELL_COMMAND_ENV_VAR?: string;
}
export interface ShellLaunch { executable: string; args: string[]; env: NodeJS.ProcessEnv; input?: string; kind: "native" | "posix" | "powershell" }

/** Share Pi's shell and environment when available. Keep optional exports off the static ESM import
 * list so Pi 1.5 can load this module even though it doesn't export SHELL_COMMAND_ENV_VAR. */
export function resolveShellLaunch(command: string, shellPath?: string, platform = process.platform,
  native: NativeShellAPI = pi as NativeShellAPI, env = process.env): ShellLaunch {
  const shellEnv = native.getShellEnv?.() ?? env;
  let config: NativeShellConfig | undefined;
  if (native.getShellConfig) {
    try { config = native.getShellConfig(shellPath); }
    catch (error) {
      // An explicit user setting is authoritative; a typo must not silently select another shell.
      if (shellPath || platform !== "win32") throw error;
    }
  }
  if (config) {
    const args = [...config.args];
    switch (config.commandTransport) {
      case "stdin": return { executable: config.shell, args, env: shellEnv, input: command + "\n", kind: "native" };
      case "env": {
        const key = native.SHELL_COMMAND_ENV_VAR;
        if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error("Pi's environment-command shell transport is missing its variable name.");
        // Windows environment keys are case insensitive. Don't let a stale inherited key win.
        const commandEnv = Object.fromEntries(Object.entries(shellEnv).filter(([name]) => name.toLowerCase() !== key.toLowerCase()));
        return { executable: config.shell, args, env: { ...commandEnv, [key]: command }, kind: "native" };
      }
      default: {
        // Pi 1.5 has to pass Git Bash commands as Windows argv. Refuse long commands instead
        // of risking silent truncation by legacy MSYS, even when Node accepts the argument.
        if (platform === "win32" && /(?:^|[\\\\/])bash(?:\.exe)?$/i.test(config.shell) && command.length > 4096) {
          throw new Error("legacy Windows Bash command exceeds 4096 characters; use a script or Pi 1.8+");
        }
        return { executable: config.shell, args: [...args, command], env: shellEnv, kind: "native" };
      }
    }
  }
  if (platform === "win32") {
    // Windows PowerShell is built into normal Windows installs. Use UTF-16LE EncodedCommand to
    // keep quotes/newlines out of Windows argv reparsing; no cmd.exe and no policy bypass.
    const executable = env.SystemRoot ? env.SystemRoot.replace(/[\\/]$/, "") + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" : "powershell.exe";
    const script = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; & {\n" + command + "\n}; if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }";
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    if (encoded.length > 30_000) throw new Error("PowerShell fallback command exceeds the Windows command-line limit; put it in a script");
    return { executable, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      env: shellEnv, kind: "powershell" };
  }
  return { executable: shellPath || "/bin/sh", args: ["-c", command], env: shellEnv, kind: "posix" };
}
