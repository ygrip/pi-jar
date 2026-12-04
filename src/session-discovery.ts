import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type SessionSource = ExtensionContext["sessionManager"] & { getCustomSessionDir?: () => string | undefined };

/** Pi 1.8 can distinguish a custom session directory from the default per-project store. */
export function listProjectSessions(ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
  list: typeof SessionManager.list = SessionManager.list): ReturnType<typeof SessionManager.list> {
  const source = ctx.sessionManager as SessionSource;
  const directory = source.getCustomSessionDir?.();
  return directory ? list(ctx.cwd, directory) : list(ctx.cwd);
}
