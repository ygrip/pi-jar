import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type Provider, type Model, type Api, type TranscriptContext, type SimpleStreamOptions, type AssistantMessageEventStream, type Usage } from "@earendil-works/pi-ai";
import { AccountContinuity, ContinuityError } from "./account-continuity.ts";
import { validAccountName, validProviderId } from "./account-settings.ts";
import { validResetTime, type Quota, type QuotaWindow } from "./quota.ts";

type AssistantMessageWithDiagnostics = { diagnostics?: Array<{ type?: string; details?: { transformations?: Array<{ action?: unknown; reason?: unknown }> } }> };

export interface AccountDefinition {
  version: 1;
  name: string;
  provider: string;
  /** Named OAuth credentials are private unless source is the linked Pi login. */
  auth: "oauth" | "env";
  env?: string;
  /** Reuse Pi's primary auth.json and refresh lock; never duplicate its OAuth tokens. */
  source?: "native";
}
export interface AccountHealth { blockedUntil?: number; quota?: Quota; checkedAt?: number; credentialGeneration?: string }
export type HealthReadResult = { ok: true; health: AccountHealth } | { ok: false; error: string };
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** Health updates hold the lock for one small read and write; anything older crashed mid-update. */
const HEALTH_LOCK_STALE_MS = 10_000;
const HEALTH_LOCK_TIMEOUT_MS = 2_000;
const HEALTH_LOCK_RETRY_MS = 5;
const lockWait = new Int32Array(new SharedArrayBuffer(4));

/**
 * Combine a proposed health record with the one on disk. Cooldowns only extend: a stale quota
 * refresh must never clear a 429 cooldown another process recorded meanwhile.
 */
export function mergeHealth(current: AccountHealth, next: AccountHealth): AccountHealth {
  const merged: AccountHealth = { ...current, ...next };
  const blockedUntil = Math.max(current.blockedUntil ?? 0, next.blockedUntil ?? 0);
  if (blockedUntil > 0) merged.blockedUntil = blockedUntil;
  else delete merged.blockedUntil;
  if ((current.checkedAt ?? 0) > (next.checkedAt ?? 0)) {
    merged.quota = current.quota;
    merged.checkedAt = current.checkedAt;
  }
  return merged;
}

function privatePath(path: string, directory: boolean): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (directory && !stat.isDirectory()) || (!directory && !stat.isFile())) {
    throw new Error("Account storage must contain regular files and directories, not links");
  }
  if (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))) {
    throw new Error("Account storage must be owned by you and private (directories 700, files 600)");
  }
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }

/** Only global, private account files are trusted. No project credentials, commands or custom endpoints. */
export class AccountStore {
  readonly root: string;
  readonly agentDirectory: string;
  readonly continuity: AccountContinuity;
  currentSession?: () => { id: string; hasHistory: () => boolean } | undefined;
  readonly usage = new Map<string, { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; unknownCost: number; drops: number; mismatch: number }>();
  private continuityRejections = 0;
  private countedContinuityErrors = new WeakSet<ContinuityError>();
  constructor(directory: string) { this.agentDirectory = directory; this.root = join(directory, "pi-jar-accounts"); this.continuity = new AccountContinuity(this.root); }
  private directory(name: string): string {
    if (!validAccountName(name)) throw new Error("Account names must be lowercase letters, digits and hyphens (1–32 characters)");
    return join(this.root, name);
  }
  private ensureRoot(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    privatePath(this.root, true);
  }
  list(): AccountDefinition[] {
    try { privatePath(this.root, true); }
    catch (error) { if (missing(error)) return []; throw error; }
    const accounts: AccountDefinition[] = [];
    for (const name of readdirSync(this.root).sort()) {
      if (!validAccountName(name)) continue;
      const directory = this.directory(name);
      privatePath(directory, true);
      const path = join(directory, "account.json");
      try { privatePath(path, false); }
      catch (error) { if (missing(error)) continue; throw error; }
      let value: unknown;
      try { value = JSON.parse(readFileSync(path, "utf8")); }
      catch { throw new Error(`Invalid account metadata: ${name}`); }
      const raw = value as Partial<AccountDefinition> | undefined;
      if (!raw || raw.version !== 1 || raw.name !== name || typeof raw.provider !== "string"
        || raw.provider.length === 0 || raw.provider.length > 256 || /[\u0000-\u001f\u007f]/.test(raw.provider) || !["oauth", "env"].includes(raw.auth ?? "")
        || (raw.auth === "env" && (typeof raw.env !== "string" || !ENV_NAME.test(raw.env)))
        || (raw.source !== undefined && (raw.source !== "native" || raw.auth !== "oauth"))) {
        throw new Error(`Invalid account metadata: ${name}`);
      }
      this.credentialPath(name);
      accounts.push({ version: 1, name, provider: raw.provider, auth: raw.auth!, env: raw.env, source: raw.source });
    }
    return accounts;
  }
  /**
   * Auto-link OAuth logins already held by native Pi. Only the credential metadata
   * (provider and type) is enumerated via Pi's public ModelRuntime API. Never read,
   * copy, or persist the native access/refresh tokens in an account directory.
   *
   * Registration is idempotent, preserves user-created names, and is safe when
   * multiple Pi processes start at once. A Pi sign-out leaves the linked label
   * disconnected until native Pi signs in again.
   */
  async discoverNativeAccounts(supportsOAuth: (providerId: string) => boolean): Promise<AccountDefinition[]> {
    const authPath = join(this.agentDirectory, "auth.json");
    if (!existsSync(authPath)) return [];
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
    const known = this.list();
    for (const credential of await runtime.listCredentials()) {
      const provider = credential.providerId;
      if (credential.type !== "oauth" || !validProviderId(provider) || !supportsOAuth(provider)) continue;
      if (known.some(account => account.source === "native" && account.provider === provider)) continue;
      const simple = "pi-" + provider.toLowerCase().replace(/[^a-z0-9-]/g, "-");
      const hash = createHash("sha256").update(provider).digest("hex").slice(0, 8);
      const fallback = "pi-" + provider.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 20) + "-" + hash;
      const name = validAccountName(simple) && !known.some(account => account.name === simple) ? simple : fallback;
      if (!validAccountName(name) || known.some(account => account.name === name)) continue;
      try { this.reserve(name); }
      catch (error) {
        // Another Pi process may have registered the same native account first.
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      const account: AccountDefinition = { version: 1, name, provider, auth: "oauth", source: "native" };
      try { this.save(account); }
      catch (error) {
        // A failed registration is never allowed to delete existing credentials.
        try { this.discardEmptyReservation(name); } catch { /* retain unexpected files for manual inspection */ }
        throw error;
      }
      known.push(account);
    }
    return known.filter(account => account.source === "native");
  }
  /**
   * Share Pi's installation identity when its global settings already have one.
   * Otherwise persist a private stable ID for native provider login flows that need it.
   * Never modify Pi's own settings or primary credentials.
   */
  deviceId(): string {
    try {
      const raw = JSON.parse(readFileSync(join(this.root, "..", "settings.json"), "utf8")) as { deviceId?: unknown };
      if (typeof raw?.deviceId === "string" && /^[\da-f-]{36}$/i.test(raw.deviceId)) return raw.deviceId;
    } catch { /* Pi has not assigned an installation ID yet. */ }
    this.ensureRoot();
    const path = join(this.root, ".device-id");
    try {
      privatePath(path, false);
      const id = readFileSync(path, "utf8").trim();
      if (!/^[\da-f-]{36}$/i.test(id)) throw new Error("Invalid private account device ID");
      return id;
    } catch (error) { if (!missing(error)) throw error; }
    const id = randomUUID();
    try { writeFileSync(path, id + "\n", { flag: "wx", mode: 0o600 }); return id; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return this.deviceId();
      throw error;
    }
  }

  /**
   * Check that a usable credential exists without exposing secret values. An OAuth account counts only
   * if its private auth file holds an OAuth entry for this account's provider: Pi creates an empty
   * `{}` file on first use, and a file for another provider proves nothing.
   */
  hasCredentials(account: AccountDefinition): boolean {
    if (account.auth === "env") return Boolean(account.env && process.env[account.env]);
    const path = account.source === "native" ? join(this.agentDirectory, "auth.json") : this.credentialPath(account.name);
    let raw: string;
    try { privatePath(path, false); raw = readFileSync(path, "utf8"); }
    catch (error) { if (missing(error)) return false; throw error; }
    return this.holdsOAuthEntry(raw, account);
  }
  /** Read an optional email claim locally; no profile request or identity is persisted. */
  email(account: AccountDefinition): string | undefined {
    if (account.auth !== "oauth" || account.provider !== "openai-codex") return undefined;
    const path = account.source === "native" ? join(this.agentDirectory, "auth.json") : this.credentialPath(account.name);
    let raw: string;
    try { privatePath(path, false); raw = readFileSync(path, "utf8"); }
    catch (error) { if (missing(error)) return undefined; throw error; }
    let data: Record<string, unknown>;
    try { data = JSON.parse(raw) as Record<string, unknown>; }
    catch { throw new Error(`Account ${account.name} has an unreadable credential file`); }
    const entry = data?.[account.provider];
    if (!entry || typeof entry !== "object") return undefined;
    const credential = entry as Record<string, unknown>;
    if (credential.type !== "oauth") return undefined;
    const token = credential.access;
    if (typeof token !== "string" || token.length > 32768) return undefined;
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[1]) return undefined;
    let claims: Record<string, unknown>;
    try { claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>; }
    catch { return undefined; }
    const profile = claims?.["https://api.openai.com/profile"];
    let email = claims?.email;
    if (profile && typeof profile === "object") email = (profile as Record<string, unknown>).email ?? email;
    if (typeof email !== "string" || email.length > 254 || !/^[\x21-\x3f\x41-\x7e]+@[\x21-\x3f\x41-\x7e]+$/.test(email)) return undefined;
    return email;
  }
  private holdsOAuthEntry(raw: string, account: AccountDefinition): boolean {
    let stored: unknown;
    try { stored = JSON.parse(raw); }
    catch { throw new Error(`Account ${account.name} has an unreadable credential file`); }
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return false;
    const entry = (stored as Record<string, unknown>)[account.provider];
    if (!entry || typeof entry !== "object") return false;
    // The structure Pi's own credential loader requires; anything less cannot sign a request.
    const { type, access, refresh, expires } = entry as Record<string, unknown>;
    return type === "oauth" && typeof access === "string" && typeof refresh === "string"
      && typeof expires === "number" && Number.isFinite(expires);
  }

  /**
   * Sign out one OAuth account while keeping its label for reconnect. The credential is deleted
   * through Pi's own credential store, under the same auth-file lock a native OAuth refresh holds:
   * another Pi process that is mid-refresh finishes first, so its write can never bring the
   * credential back after sign-out.
   */
  async logout(name: string): Promise<void> {
    const account = this.list().find(item => item.name === name);
    if (!account) throw new Error("Unknown account: " + name);
    if (account.source === "native") throw new Error("This is Pi\'s primary login; use Pi /logout to sign out, not /jar accounts logout");
    if (account.auth !== "oauth") throw new Error("API-key accounts must be removed or their environment changed");
    const runtime = await ModelRuntime.create({ authPath: this.credentialPath(name), modelsPath: null, refreshOnCreate: false });
    await runtime.logout(account.provider);
    this.resetHealthForCredentialChange(name);
  }

  /** Remove one account's private credentials, never Pi's main login or arbitrary files. */
  remove(name: string): void {
    const account = this.list().find(account => account.name === name);
    if (!account) throw new Error("Unknown account: " + name);
    if (account.source === "native") throw new Error("Pi\'s native login cannot be removed here; sign out through Pi /logout");
    const directory = this.directory(name);
    privatePath(directory, true);
    const files = readdirSync(directory);
    const expected = new Set(["account.json", "auth.json", "health.json"]);
    for (const file of files) {
      if (!expected.has(file)) throw new Error(`Account ${name} has unexpected files or active locks; close other Pi sessions before removing it`);
      privatePath(join(directory, file), false);
    }
    for (const file of files) unlinkSync(join(directory, file));
    rmdirSync(directory);
  }

  /**
   * Reserve the name before login so another session cannot silently reuse it.
   * Incomplete older reservations must be explicitly recovered, never overwritten.
   */
  reserve(name: string): void {
    this.ensureRoot();
    mkdirSync(this.directory(name), { mode: 0o700 });
  }
  /**
   * Remove only an empty, private, incomplete reservation. Never delete a
   * credential, account metadata, lock or other file left by a partial login.
   * This is safe for automatic cleanup after an unsuccessful first login and
   * explicit /jar accounts recover NAME for older interrupted attempts.
   */
  discardEmptyReservation(name: string): void {
    this.ensureRoot();
    const directory = this.directory(name);
    privatePath(directory, true);
    const files = readdirSync(directory);
    // Pi ModelRuntime creates an empty auth.json as part of initialization,
    // even when browser authorization fails before any credential is issued.
    // Only an empty JSON object is provably credential-free. Never remove
    // populated/malformed auth files, metadata, locks or unknown files.
    if (files.length === 1 && files[0] === "auth.json") {
      const path = join(directory, "auth.json");
      privatePath(path, false);
      const raw = readFileSync(path, "utf8");
      let auth: unknown;
      try { auth = JSON.parse(raw); }
      catch { throw new Error(`Reservation ${name} contains an unreadable auth file; no credentials were removed`); }
      if (!auth || typeof auth !== "object" || Array.isArray(auth) || Object.keys(auth).length > 0) {
        throw new Error(`Reservation ${name} contains credential data; inspect it manually before reuse (nothing deleted)`);
      }
      unlinkSync(path);
    } else if (files.length > 0) {
      throw new Error(`Reservation ${name} contains files; inspect it manually before reuse (no credentials were removed)`);
    }
    rmdirSync(directory);
  }
  /** Advance an identity epoch when OAuth changes, invalidating old quota probes across processes. */
  resetHealthForCredentialChange(name: string): void {
    this.saveHealth(name, { credentialGeneration: randomUUID() });
  }
  save(account: AccountDefinition): void {
    privatePath(this.directory(account.name), true);
    writeFileSync(join(this.directory(account.name), "account.json"), JSON.stringify(account) + "\n", { flag: "wx", mode: 0o600 });
    // Every new account gets its own identity epoch. Without one, a label removed and re-created
    // (even for the same provider) would look identical to a stale in-flight quota probe or 429.
    this.resetHealthForCredentialChange(account.name);
  }
  /** Give an account created before identity epochs existed one, without touching its other health data. */
  ensureCredentialGeneration(name: string): void {
    this.updateHealth(name, current => current.credentialGeneration ? current : { ...current, credentialGeneration: randomUUID() });
  }
  private credentialPath(name: string): string {
    privatePath(this.root, true);
    privatePath(this.directory(name), true);
    const path = join(this.directory(name), "auth.json");
    try { privatePath(path, false); }
    catch (error) { if (!missing(error)) throw error; }
    return path;
  }
  /** A synthetic/absent ID can be a compaction or role request. Inherit the parent
   * affinity only for the requested provider, never across unrelated provider pools.
   */
  continuityOptions(provider: string, options: SimpleStreamOptions | undefined, _routed: boolean): SimpleStreamOptions | undefined {
    const parent = this.currentSession?.();
    if (!parent || parent.id === options?.sessionId) return options;
    const bound = this.continuity.binding(provider, parent.id);
    // Auxiliary models may deliberately use another provider. Only inherit affinity when
    // that provider already has a parent binding; otherwise keep the auxiliary request's ID.
    if (!bound) return options;
    return { ...options, sessionId: parent.id };
  }
  private recordUsage(account: string, identity: string, u: Usage | undefined, diagnostic?: AssistantMessageWithDiagnostics["diagnostics"]) {
    const key = account + ":" + identity;
    const totals = this.usage.get(key) ?? { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unknownCost: 0, drops: 0, mismatch: 0 };
    totals.requests++;
    if (u) {
      totals.input += u.input; totals.output += u.output;
      totals.cacheRead += u.cacheRead; totals.cacheWrite += u.cacheWrite;
      if (Number.isFinite(u.cost?.total)) { totals.cost += u.cost.total; if (u.totalTokens > 0 && u.cost.total === 0) totals.unknownCost++; }
      else totals.unknownCost++;
    } else totals.unknownCost++;
    if (Array.isArray(diagnostic)) for (const d of diagnostic) {
      if (d?.type !== "openai_input_transformations" || !Array.isArray(d.details?.transformations)) continue;
      const removals = d.details.transformations.filter(t => t?.action === "removed" || t?.action === undefined);
      totals.drops += removals.length;
      totals.mismatch += removals.filter(t => t?.reason === "organization_mismatch").length;
    }
    this.usage.set(key, totals);
  }
  recordContinuityRejection(error?: unknown): void {
    if (error instanceof ContinuityError) {
      if (this.countedContinuityErrors.has(error)) return;
      this.countedContinuityErrors.add(error);
    }
    this.continuityRejections++;
  }
  usageReport(): string[] {
    const rows = [...this.usage.entries()].map(([key, u]) => {
      // Never display the local identity fingerprint or raw provider metadata.
      const account = key.split(":")[0];
      const denominator = u.input + u.cacheRead + u.cacheWrite;
      return account + ": " + u.requests + " requests · input " + u.input + " · output " + u.output + " · cache read " + u.cacheRead + " · cache write " + u.cacheWrite + " · cache-read ratio " + (denominator > 0 ? (100 * u.cacheRead / denominator).toFixed(1) + "%" : "n/a") + " · Pi catalog cost estimate $" + u.cost.toFixed(4) + " · unknown cost requests " + u.unknownCost + " · provider reasoning removal observations " + u.drops + " (organization mismatch " + u.mismatch + ")";
    });
    if (rows.length || this.continuityRejections) rows.push("Local continuity refusals: " + this.continuityRejections + ". Provider removals count observations, not unique items; cache reads are reported separately. Older adapters may not emit removal data.");
    return rows;
  }
  async models(account: AccountDefinition, provider: Provider): Promise<ModelRuntime> {
    // Pi 1.5's public runtime owns file locking and rotated OAuth-token persistence.
    // Disable catalog IO and models.json: only this account's captured provider is used.
    const authPath = account.source === "native" ? join(this.agentDirectory, "auth.json") : this.credentialPath(account.name);
    const models = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
    const generation = this.health(account.name).credentialGeneration;
    const dispatch = (model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined, start: (context: TranscriptContext, options: SimpleStreamOptions | undefined) => AssistantMessageEventStream): AssistantMessageEventStream => {
      if (this.health(account.name).credentialGeneration !== generation) throw new ContinuityError("Account was replaced before dispatch");
      let identity: string | undefined;
      try { identity = this.continuity.authorize(account, generation, model, context, this.continuityOptions(model.provider, options, true)); }
      catch (error) { if (error instanceof ContinuityError) this.recordContinuityRejection(error); throw error; }
      const native = start(this.continuity.portableContext(model, context, identity), this.continuity.wireOptions(options, identity, model));
      const result = createAssistantMessageEventStream();
      void (async () => {
        try {
          for await (const event of native) {
            if (event.type === "done" || event.type === "error") {
              const message = event.type === "done" ? event.message : event.error;
              this.continuity.record(message, identity);
              this.recordUsage(account.name, identity ?? generation ?? "unknown", message.usage, (message as AssistantMessageWithDiagnostics).diagnostics);
            }
            result.push(event);
          }
        } catch {
          // Do not release an unrecorded terminal response for later replay.
          result.push({ type: "error", reason: "error", error: {
            role: "assistant", content: [], provider: model.provider, api: model.api, model: model.id, timestamp: Date.now(),
            stopReason: "error", errorMessage: "Failed to record account continuity; check account storage and retry",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0} }
          } });
        } finally { result.end(); }
      })();
      return result;
    };
    const auxIdentity = (m: Model<Api>, o: SimpleStreamOptions | undefined) => {
      try {
        if (this.health(account.name).credentialGeneration !== generation) throw new ContinuityError("Account was replaced before dispatch");
        return this.continuity.authorize(account, generation, m, { messages: [] } as unknown as TranscriptContext, this.continuityOptions(m.provider, o, true));
      } catch (error) {
        if (error instanceof ContinuityError) this.recordContinuityRejection(error);
        throw error;
      }
    };
    const wrapped: Provider = { ...provider,
      stream: (m, c, o) => dispatch(m, c, o as SimpleStreamOptions, (safe, wire) => provider.stream(m, safe, wire as typeof o)),
      streamSimple: (m, c, o) => dispatch(m, c, o, (safe, wire) => provider.streamSimple(m, safe, wire)),
      generateImages: provider.generateImages && (async (m, c, o) => {
        const id = auxIdentity(m as unknown as Model<Api>, o as unknown as SimpleStreamOptions);
        const response = await provider.generateImages!(m,c,o);
        this.recordUsage(account.name, id ?? generation ?? "unknown", response.usage);
        return response;
      }),
      classify: provider.classify && (async (m,c,o) => {
        const id = auxIdentity(m as unknown as Model<Api>, o as unknown as SimpleStreamOptions);
        const response = await provider.classify!(m,c,o);
        this.recordUsage(account.name, id ?? generation ?? "unknown", response.usage);
        return response;
      })
    };
    if (account.auth === "env") {
      models.registerNativeProvider({ ...wrapped, auth: { apiKey: {
        name: "Account environment key",
        resolve: async () => {
          const key = process.env[account.env!];
          if (!key) throw new Error(`Missing environment variable for account ${account.name}`);
          return { auth: { apiKey: key }, source: account.env };
        }
      } } });
    } else models.registerNativeProvider({ ...wrapped, auth: { oauth: provider.auth.oauth } });
    return models;
  }
  private parseHealth(raw: unknown): AccountHealth {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid account health cache");
    const data = raw as Record<string, unknown>;
    const health: AccountHealth = {};
    if (data.blockedUntil !== undefined) {
      if (typeof data.blockedUntil !== "number" || !Number.isFinite(data.blockedUntil) || data.blockedUntil < 0) {
        throw new Error("Invalid account health cache");
      }
      health.blockedUntil = data.blockedUntil;
    }
    if (data.checkedAt !== undefined) {
      if (typeof data.checkedAt !== "number" || !Number.isFinite(data.checkedAt) || data.checkedAt < 0) {
        throw new Error("Invalid account health cache");
      }
      health.checkedAt = data.checkedAt;
    }
    if (data.credentialGeneration !== undefined) {
      if (typeof data.credentialGeneration !== "string" || !data.credentialGeneration.trim()) {
        throw new Error("Invalid account health cache");
      }
      health.credentialGeneration = data.credentialGeneration;
    }
    if (data.quota !== undefined) {
      if (!data.quota || typeof data.quota !== "object" || Array.isArray(data.quota)) {
        throw new Error("Invalid account health cache");
      }
      const rawQuota = data.quota as Record<string, unknown>;
      const parseWindow = (entry: unknown): QuotaWindow | undefined => {
        if (entry === undefined) return undefined;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid account health cache");
        const item = entry as Record<string, unknown>;
        if (typeof item.used !== "number" || !Number.isFinite(item.used) || item.used < 0) {
          throw new Error("Invalid account health cache");
        }
        const resetsAt = validResetTime(item.resetsAt);
        return { used: item.used, ...(resetsAt !== undefined ? { resetsAt } : {}) };
      };
      const fiveHour = parseWindow(rawQuota.fiveHour);
      const week = parseWindow(rawQuota.week);
      if (fiveHour || week) health.quota = { ...(fiveHour ? { fiveHour } : {}), ...(week ? { week } : {}) };
    }
    return health;
  }
  health(name: string): AccountHealth {
    const path = join(this.directory(name), "health.json");
    try {
      privatePath(this.root, true); privatePath(this.directory(name), true); privatePath(path, false);
      return this.parseHealth(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) { if (missing(error)) return {}; throw error; }
  }
  /** Per-account isolated health read; returns a sanitized error instead of throwing across the pool. */
  readHealth(name: string): HealthReadResult {
    try { return { ok: true, health: this.health(name) }; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const message = error instanceof Error ? error.message : "";
      if (message.includes("not links") || message.includes("private")) {
        return { ok: false, error: "health cache has unsafe permissions or symlink" };
      }
      if (code === "EACCES" || code === "EPERM" || code === "EISDIR") {
        return { ok: false, error: "health cache is inaccessible" };
      }
      if (error instanceof SyntaxError || message.includes("Invalid account health cache")) {
        return { ok: false, error: "health cache is corrupt or malformed" };
      }
      return { ok: false, error: "health cache is unreadable" };
    }
  }
  /**
   * Locked, validated health recovery for one account. Preserves valid health (including active
   * cooldowns) and refuses unsafe symlinks/permissions. Never touches auth.json, account.json or
   * continuity files; rotates credentialGeneration when replacing corrupt health so stale probes
   * and cached runtimes are fenced out.
   */
  repairHealth(name: string): AccountHealth {
    const account = this.list().find(item => item.name === name);
    if (!account) throw new Error("Unknown account: " + name);
    privatePath(this.root, true); privatePath(this.directory(name), true);
    const release = this.lockHealth(name);
    try {
      const path = join(this.directory(name), "health.json");
      try { privatePath(path, false); }
      catch (error) { if (!missing(error)) throw error; }
      try {
        const existing = this.health(name);
        if (existing.credentialGeneration) return existing;
        const upgraded: AccountHealth = { ...existing, credentialGeneration: randomUUID() };
        this.writeHealth(name, upgraded);
        return upgraded;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const code = (error as NodeJS.ErrnoException)?.code;
        if (message.includes("not links") || message.includes("private") || code === "EACCES" || code === "EPERM") {
          throw error;
        }
        const repaired: AccountHealth = { credentialGeneration: randomUUID() };
        this.writeHealth(name, repaired);
        return repaired;
      }
    } finally { release(); }
  }
  /**
   * Read, change and write `health.json` under a per-account lock file, so concurrent Pi
   * processes (main session and subagents) cannot overwrite each other's quota or cooldown.
   */
  updateHealth(name: string, change: (current: AccountHealth) => AccountHealth): AccountHealth {
    privatePath(this.root, true); privatePath(this.directory(name), true);
    const release = this.lockHealth(name);
    try {
      const current = this.health(name);
      const next = mergeHealth(current, change(current));
      this.writeHealth(name, next);
      return next;
    } finally { release(); }
  }
  private lockHealth(name: string): () => void {
    const path = join(this.directory(name), "health.lock");
    const deadline = Date.now() + HEALTH_LOCK_TIMEOUT_MS;
    while (true) {
      try {
        closeSync(openSync(path, "wx", 0o600));
        return () => {
          try { unlinkSync(path); } catch (error) { if (!missing(error)) throw error; }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      this.removeStaleLock(path);
      if (Date.now() > deadline) throw new Error(`Account health is locked by another process: ${name}`);
      Atomics.wait(lockWait, 0, 0, HEALTH_LOCK_RETRY_MS);
    }
  }
  private removeStaleLock(path: string): void {
    let age: number;
    try { age = Date.now() - statSync(path).mtimeMs; }
    catch (error) { if (missing(error)) return; throw error; }
    if (age < HEALTH_LOCK_STALE_MS) return;
    try { unlinkSync(path); } catch (error) { if (!missing(error)) throw error; }
  }
  /** Replace health outright (e.g. clear a cooldown after re-login), still serialized by the lock. */
  saveHealth(name: string, health: AccountHealth): void {
    privatePath(this.root, true); privatePath(this.directory(name), true);
    const release = this.lockHealth(name);
    try { this.writeHealth(name, health); } finally { release(); }
  }
  private writeHealth(name: string, health: AccountHealth): void {
    const path = join(this.directory(name), "health.json");
    const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(health) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(temporary, path);
    } catch (error) {
      try { unlinkSync(temporary); } catch (cleanup) { if (!missing(cleanup)) throw cleanup; }
      throw error;
    }
  }
}
