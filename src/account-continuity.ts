import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, Model, Api, TranscriptContext, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AccountDefinition } from "./account-store.ts";

export interface Binding { version: 1; provider: string; account: string; identity: string; revision?: number }
export class ContinuityError extends Error {}
const BINDING_LOCK_STALE_MS = 10_000;
const BINDING_LOCK_TIMEOUT_MS = 2_000;
const BINDING_LOCK_RETRY_MS = 5;
const bindingLockWait = new Int32Array(new SharedArrayBuffer(4));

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
/** Atomic replacement used only under the per-binding lock during an explicit CAS transition. */
function replace(path: string, value: string): void {
  try { privatePath(path, false); } catch (e) { if (!missing(e)) throw e; }
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, value, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch (cleanup) { if (!missing(cleanup)) throw cleanup; }
    throw e;
  }
}
function claims(key: string): Record<string, unknown> | undefined {
  try {
    const pieces = key.split(".");
    if (pieces.length !== 3 || key.length > 32768) return undefined;
    const value = JSON.parse(Buffer.from(pieces[1]!, "base64url").toString("utf8"));
    return value && typeof value === "object" ? value : undefined;
  } catch { return undefined; }
}
function credentialPrincipal(provider: string, key: string, allowOAuthClaims: boolean): unknown[] {
  const jwt = allowOAuthClaims && provider === "openai-codex" ? claims(key) : undefined;
  const auth = jwt?.["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
  const principal = auth?.chatgpt_user_id ?? auth?.user_id ?? jwt?.sub;
  const workspace = auth?.chatgpt_account_id;
  const issuer = jwt?.iss;
  return typeof principal === "string" && principal && typeof workspace === "string" && workspace && typeof issuer === "string" && issuer
    ? ["oauth-principal", issuer, principal, workspace] : ["exact-credential", key];
}
function canonicalValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => item === undefined ? null : canonicalValue(item));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) out[key] = canonicalValue(entry);
  }
  return out;
}
function canonicalContent(content: AssistantMessage["content"]): unknown[] {
  const blocks: unknown[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as unknown as Record<string, unknown>;
    if (block.type === "text") {
      blocks.push(["text", typeof block.text === "string" ? block.text : "", block.textSignature ?? null]);
    } else if (block.type === "thinking") {
      const thinking = typeof block.thinking === "string" ? block.thinking : "";
      const signature = block.thinkingSignature ?? null;
      const redacted = Boolean(block.redacted);
      // Pi's transformMessages drops empty unsigned thinking blocks during normalization.
      if (!redacted && !signature && !thinking.trim()) continue;
      blocks.push(["thinking", thinking, signature, redacted]);
    } else if (block.type === "toolCall") {
      blocks.push([
        "toolCall",
        typeof block.id === "string" ? block.id : "",
        typeof block.name === "string" ? block.name : "",
        canonicalValue(block.arguments),
        block.thoughtSignature ?? null
      ]);
    } else {
      blocks.push([String(block.type ?? "unknown"), canonicalValue(block)]);
    }
  }
  return blocks;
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
  private bindingPath(provider: string, session: string) { return this.path("session-provider", [session, provider]); }
  private withBindingLock<T>(provider: string, session: string, work: () => T): T {
    this.init();
    const lockPath = this.path("lock-session-provider", [session, provider]);
    const deadline = Date.now() + BINDING_LOCK_TIMEOUT_MS;
    while (true) {
      try {
        closeSync(openSync(lockPath, "wx", 0o600));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      try {
        if (Date.now() - statSync(lockPath).mtimeMs >= BINDING_LOCK_STALE_MS) {
          try { unlinkSync(lockPath); } catch (e) { if (!missing(e)) throw e; }
        }
      } catch (e) { if (!missing(e)) throw e; }
      if (Date.now() > deadline) throw new ContinuityError("Session continuity binding is locked by another process");
      Atomics.wait(bindingLockWait, 0, 0, BINDING_LOCK_RETRY_MS);
    }
    try { return work(); }
    finally {
      try { unlinkSync(lockPath); } catch (e) { if (!missing(e)) throw e; }
    }
  }
  private readBinding(raw: string | undefined): Binding | undefined {
    if (raw === undefined) return undefined;
    let value: Binding;
    try { value = JSON.parse(raw) as Binding; }
    catch { throw new ContinuityError("Invalid session binding"); }
    if (!value || typeof value !== "object" || Array.isArray(value)
      || value.version !== 1 || typeof value.provider !== "string" || typeof value.account !== "string"
      || !/^[a-f0-9]{64}$/.test(value.identity)
      || (value.revision !== undefined && (typeof value.revision !== "number" || !Number.isInteger(value.revision) || value.revision < 0)))
      throw new ContinuityError("Invalid session binding");
    return value;
  }
  private legacyBinding(session: string) { return this.readBinding(read(this.path("session", session))); }
  binding(provider: string, session?: string): Binding | undefined {
    if (!session || !existsSync(this.root)) return undefined;
    const scoped = this.readBinding(read(this.bindingPath(provider, session)));
    if (scoped) {
      if (scoped.provider !== provider) throw new ContinuityError("Invalid provider session binding");
      return scoped;
    }
    // v1 used a single session-wide record. Retain its affinity only for its own provider.
    const legacy = this.legacyBinding(session);
    return legacy?.provider === provider ? legacy : undefined;
  }
  /**
   * Explicitly transition an existing session's provider binding to another account under a
   * cross-process lock and compare-and-swap (CAS) revision fence. Never deletes continuity records
   * or replays foreign provider state: the pending identity marker ensures prior messages from
   * the former account are stripped to portable text and tool exchanges on the next dispatch.
   */
  transition(provider: string, session: string, fromAccount: string, toAccount: string, expectedRevision?: number): Binding {
    if (!provider || !session || !fromAccount || !toAccount) {
      throw new ContinuityError("Session transition requires provider, session, source and target accounts");
    }
    return this.withBindingLock(provider, session, () => {
      const current = this.binding(provider, session);
      if (!current) throw new ContinuityError("Session has no existing binding to transition");
      if (current.provider !== provider) throw new ContinuityError("Invalid provider session binding");
      const currentRevision = current.revision ?? 0;
      if (current.account !== fromAccount || (expectedRevision !== undefined && currentRevision !== expectedRevision)) {
        throw new ContinuityError("Session account binding changed concurrently; transition aborted");
      }
      if (toAccount === fromAccount) return current;
      const nextRevision = currentRevision + 1;
      const pendingIdentity = this.hash(["pending-transition", provider, session, toAccount, nextRevision]);
      const next: Binding = { version: 1, provider, account: toAccount, identity: pendingIdentity, revision: nextRevision };
      replace(this.bindingPath(provider, session), JSON.stringify(next));
      create(this.path("routed-session", session), "1");
      return next;
    });
  }
  /** Use only the credential provided to the original provider after native ModelRuntime auth resolution.
   * Claims are not proof that different labels share an organization; label, generation, endpoint and
   * provider are always part of identity. An opaque credential is conservatively bound to its exact bytes.
   */
  identity(account: AccountDefinition, generation: string | undefined, model: Model<Api>, options?: SimpleStreamOptions) {
    const key = options?.apiKey;
    if (!key || !generation) throw new ContinuityError("Cannot establish dispatched account identity");
    const stable = credentialPrincipal(account.provider, key, account.auth === "oauth");
    return this.hash([account.provider, account.name, generation, account.auth, account.source, account.env, model.baseUrl, stable]);
  }
  private canonicalMessagePath(m: AssistantMessage) {
    // Pi may attach duration, diagnostics, usage, or normalize content blocks/keys on reload.
    return this.path("message-v2", [m.provider, m.api, m.model, m.timestamp ?? null, m.responseId ?? null, canonicalContent(m.content)]);
  }
  private messagePath(m: AssistantMessage) {
    // Legacy v1 path retained for backward-compatible reads of existing continuity records.
    return this.path("message", [m.provider, m.api, m.model, m.timestamp, m.responseId, m.content]);
  }
  private lookupMessage(m: AssistantMessage): string | undefined {
    if (!this.exists()) return undefined;
    return read(this.canonicalMessagePath(m)) ?? read(this.messagePath(m));
  }
  private messages(context: TranscriptContext) {
    return context.messages.filter((m): m is AssistantMessage => m.role === "assistant" && m.content.length > 0);
  }
  authorize(account: AccountDefinition, generation: string | undefined, model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
    const session = options?.sessionId;
    const history = this.messages(context);
    const requireIdentity = Boolean(session) || /openai.*responses/.test(model.api) ||
      (this.exists() && history.some(m => this.lookupMessage(m) !== undefined));
    if (!options?.apiKey && !requireIdentity) return undefined;
    const identity = this.identity(account, generation, model, options);
    if (session) {
      this.withBindingLock(model.provider, session, () => {
        const old = this.binding(model.provider, session);
        if (old && old.account !== account.name)
          throw new ContinuityError("Session is bound to a different account; explicitly select a fresh account session or transition while idle");
        const record = JSON.stringify(old ?? { version: 1, provider: model.provider, account: account.name, identity, revision: 0 });
        const actual = this.readBinding(create(this.bindingPath(model.provider, session), record));
        create(this.path("routed-session", session), "1");
        // Account selection stays pinned; an OAuth/key/endpoint change may continue with portable
        // history, but never with replay state from the former credential.
        if (actual?.provider !== model.provider || actual.account !== account.name)
          throw new ContinuityError("Session is bound to a different account; explicitly select a fresh account session or transition while idle");
      });
    }
    return identity;
  }
  /** Only transport state proven to belong to this exact dispatched account and model is replayable.
   * Ordinary text and completed tool exchanges are portable, as in Pi's native model switching.
   * Neither the saved transcript nor the original message objects are changed or re-attributed.
   */
  portableContext(model: Model<Api>, context: TranscriptContext, identity?: string): TranscriptContext {
    const toolIds = new Map<string, string>();
    const messages: TranscriptContext["messages"] = [];
    let dirty = false;
    for (const [index, m] of context.messages.entries()) {
      if (m.role === "assistant") {
        toolIds.clear();
        if (m.stopReason === "error" || m.stopReason === "aborted") { dirty = true; continue; }
        const trusted = identity !== undefined && m.provider === model.provider && m.api === model.api &&
          m.model === model.id && m.content.length > 0 && this.lookupMessage(m) === identity;
        if (trusted) {
          for (const block of m.content) if (block.type === "toolCall") toolIds.set(block.id, block.id);
          messages.push(m);
          continue;
        }
        dirty = true;
        const content: AssistantMessage["content"] = [];
        for (const [blockIndex, block] of m.content.entries()) {
          if (block.type === "text") content.push({ type: "text", text: block.text });
          else if (block.type === "toolCall") {
            // A Responses ID may contain both call_id and a provider-owned item_id. Generate
            // a local deterministic ID and remap its tool result as a pair, even on same model.
            const id = "call_jar_" + this.hash(["portable-call", m.timestamp, index, blockIndex, block.id]).slice(0, 32);
            toolIds.set(block.id, id);
            content.push({ type: "toolCall", id, name: block.name, arguments: block.arguments });
          }
          // Never forward foreign/unknown thinking, signatures, or redacted blocks.
        }
        if (content.length) messages.push({
          role: "assistant", content, provider: m.provider, api: m.api, model: m.model,
          timestamp: m.timestamp, usage: m.usage, stopReason: m.stopReason
        });
      } else if (m.role === "toolResult") {
        const id = toolIds.get(m.toolCallId);
        if (id && id !== m.toolCallId) {
          dirty = true;
          messages.push({ role: "toolResult", toolCallId: id, toolName: m.toolName,
            isError: m.isError, timestamp: m.timestamp, content: m.content.map(block =>
              block.type === "text" ? { type: "text" as const, text: block.text } : block) });
        } else if (!id) {
          dirty = true;
          // An orphan result cannot be validly replayed as a tool response. Keep it in
          // the saved transcript, but don't elevate tool output to a user instruction.
        } else messages.push(m);
      } else {
        if (m.role === "user") toolIds.clear();
        messages.push(m);
      }
    }
    return dirty ? { ...context, messages } : context;
  }
  /** Separate wire cache/continuation IDs by actual auth, independently of Pi's visible session ID.
   * This also isolates stale transport state created by older Jar releases and native auth.
   */
  wireOptions<T extends SimpleStreamOptions>(options: T | undefined, identity?: string, model?: Model<Api>): T | undefined {
    if (!options?.sessionId) return options;
    return { ...options, sessionId: "jar-" + this.hash(["wire-v2", options.sessionId, identity ?? randomUUID(), model?.provider, model?.api, model?.id]).slice(0, 48) };
  }
  nativeIdentity(model: Model<Api>, options?: SimpleStreamOptions): string | undefined {
    if (!options?.apiKey) return undefined;
    return this.hash(["native", model.provider, model.baseUrl, credentialPrincipal(model.provider, options.apiKey, true)]);
  }
  hasRoutedHistory(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): boolean {
    if (!this.exists()) return false;
    const session = options?.sessionId;
    return Boolean(session && (this.binding(model.provider, session) || this.legacyBinding(session) || read(this.path("routed-session", session)) !== undefined)) ||
      this.messages(context).some(m => this.lookupMessage(m) !== undefined);
  }
  record(message: AssistantMessage, identity?: string) {
    if (identity && message.content.length) {
      if (create(this.canonicalMessagePath(message), identity) !== identity)
        throw new ContinuityError("Assistant message identity collision");
    }
  }
}
