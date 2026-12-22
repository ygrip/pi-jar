import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, Model, Api, TranscriptContext, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AccountDefinition } from "./account-store.ts";

interface Binding { version: 1; provider: string; account: string; identity: string }
export class ContinuityError extends Error {}
function missing(e: unknown) { return (e as NodeJS.ErrnoException)?.code === "ENOENT"; }
function privatePath(path: string, dir: boolean) {
  const s = lstatSync(path);
  if (s.isSymbolicLink() || (dir ? !s.isDirectory() : !s.isFile()) ||
    (process.platform !== "win32" && ((s.mode & 0o077) !== 0 || (process.getuid && s.uid !== process.getuid()))))
    throw new ContinuityError("Unsafe account continuity storage");
}
function read(path: string): string | undefined {
  try { privatePath(path, false); return readFileSync(path, "utf8"); }
  catch (e) { if (missing(e)) return undefined; throw e; }
}
/** Atomic immutable records: link publishes only completely written data and cannot replace a winner. */
function create(path: string, value: string): string {
  const existing = read(path);
  if (existing !== undefined) return existing;
  const tmp = path + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, value, { flag: "wx", mode: 0o600 });
  try {
    try { linkSync(tmp, path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    const actual = read(path);
    if (actual === undefined) throw new ContinuityError("Account continuity record unavailable");
    return actual;
  } finally { unlinkSync(tmp); }
}
function claims(key: string): Record<string, unknown> | undefined {
  try {
    const pieces = key.split(".");
    if (pieces.length !== 3 || key.length > 32768) return undefined;
    const value = JSON.parse(Buffer.from(pieces[1]!, "base64url").toString("utf8"));
    return value && typeof value === "object" ? value : undefined;
  } catch { return undefined; }
}
/** All hashes are keyed to this local installation. Never persist key material, account claims or transcripts. */
export class AccountContinuity {
  private readonly root: string;
  private readonly accountsRoot: string;
  constructor(accountsRoot: string) { this.accountsRoot = accountsRoot; this.root = join(accountsRoot, ".continuity-v1"); }
  exists(): boolean { return existsSync(this.root); }
  private init() {
    mkdirSync(this.accountsRoot, { recursive: true, mode: 0o700 }); privatePath(this.accountsRoot, true);
    mkdirSync(this.root, { mode: 0o700, recursive: true }); privatePath(this.root, true);
    const key = create(join(this.root, "key"), randomBytes(32).toString("hex"));
    if (!/^[a-f0-9]{64}$/.test(key)) throw new ContinuityError("Invalid account continuity key");
    return key;
  }
  private hash(value: unknown) { return createHmac("sha256", this.init()).update(JSON.stringify(value)).digest("hex"); }
  private path(kind: string, value: unknown) { return join(this.root, kind + "-" + this.hash(value)); }
  private bindingPath(_provider: string, session: string) { return this.path("session", session); }
  binding(provider: string, session?: string): Binding | undefined {
    if (!session || !existsSync(this.root)) return undefined;
    const raw = read(this.bindingPath(provider, session));
    if (raw === undefined) return undefined;
    const value = JSON.parse(raw) as Binding;
    if (value.version !== 1 || typeof value.provider !== "string" || typeof value.account !== "string" || !/^[a-f0-9]{64}$/.test(value.identity))
      throw new ContinuityError("Invalid session binding");
    return value;
  }
  /** Use only the credential provided to the original provider after native ModelRuntime auth resolution.
   * Claims are not proof that different labels share an organization; label, generation, endpoint and
   * provider are always part of identity. An opaque credential is conservatively bound to its exact bytes.
   */
  identity(account: AccountDefinition, generation: string | undefined, model: Model<Api>, options?: SimpleStreamOptions) {
    const key = options?.apiKey;
    if (!key || !generation) throw new ContinuityError("Cannot establish dispatched account identity");
    const jwt = account.provider === "openai-codex" && account.auth === "oauth" ? claims(key) : undefined;
    const auth = jwt?.["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
    const principal = auth?.chatgpt_user_id ?? auth?.user_id ?? jwt?.sub;
    const workspace = auth?.chatgpt_account_id;
    const issuer = jwt?.iss;
    const stable = typeof principal === "string" && principal && typeof workspace === "string" && workspace && typeof issuer === "string" && issuer
      ? ["oauth-principal", issuer, principal, workspace] : ["exact-credential", key];
    return this.hash([account.provider, account.name, generation, account.auth, account.source, account.env, model.baseUrl, stable]);
  }
  private messagePath(m: AssistantMessage) {
    // Pi may attach duration, diagnostics or token usage later. Only replay-bearing content and source fields identify it.
    return this.path("message", [m.provider, m.api, m.model, m.timestamp, m.responseId, m.content]);
  }
  private messages(_model: Model<Api>, context: TranscriptContext) {
    return context.messages.filter((m): m is AssistantMessage => m.role === "assistant" && m.content.length > 0);
  }
  authorize(account: AccountDefinition, generation: string | undefined, model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
    const session = options?.sessionId;
    const history = this.messages(model, context);
    // Stateless legacy calls are not made sticky. OpenAI replay-bearing messages must still prove origin.
    const protectedHistory = /openai.*responses/.test(model.api);
    const requireIdentity = Boolean(session) || protectedHistory || history.some(m => read(this.messagePath(m)) !== undefined);
    if (!options?.apiKey && !requireIdentity) return undefined;
    const identity = this.identity(account, generation, model, options);
    for (const m of history) {
      if (read(this.messagePath(m)) !== identity)
        throw new ContinuityError("Account continuity cannot verify prior assistant history; use a fresh session with the intended account");
    }
    if (session) {
      const record = JSON.stringify({ version: 1, provider: model.provider, account: account.name, identity });
      const actual = create(this.bindingPath(model.provider, session), record);
      if (actual !== record) throw new ContinuityError("Session is bound to a different or replaced account; use a fresh session");
    }
    return identity;
  }
  record(message: AssistantMessage, identity?: string) {
    if (identity && message.content.length) {
      if (create(this.messagePath(message), identity) !== identity)
        throw new ContinuityError("Assistant message identity collision");
    }
  }
  rejectNative(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
    if (!existsSync(this.root)) return;
    if (this.binding(model.provider, options?.sessionId) ||
        this.messages(model, context).some(m => read(this.messagePath(m)) !== undefined))
      throw new ContinuityError("This history belongs to a routed account; start a fresh session before disabling account routing");
  }
}
