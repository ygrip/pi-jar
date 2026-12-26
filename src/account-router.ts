import {
  createAssistantMessageEventStream, type Api, type ApiStreamOptions, type AssistantMessage,
  type AssistantMessageEventStream, type Model, type Provider, type ProviderResponse,
  type SimpleStreamOptions, type TranscriptContext, type AnyModel, type ProviderHeaders
} from "@earendil-works/pi-ai";
import { ContinuityError } from "./account-continuity.ts";
import type { AccountDefinition, AccountHealth, AccountStore, HealthReadResult } from "./account-store.ts";
import { isUnsafeRouting, type AccountRoutingSettings } from "./account-settings.ts";
import {
  activeQuota, fetchQuota, hasStaleExhaustedWindow, isQuotaFresh, normalizeQuota,
  quotaWindowReset, QUOTA_MAX_BACKOFF_MS, QUOTA_TTL_MS, validResetTime,
  type Quota, type QuotaProvider
} from "./quota.ts";

/** Longest a quota-first or stale-exhausted revalidation request waits for probes. */
const COLD_QUOTA_WAIT_MS = 500;
/** One account's catalog or runtime check may not hold up the others: a slow or hung account is skipped after this. */
const CATALOG_CHECK_TIMEOUT_MS = 5000;
/**
 * After a catalog miss the account's catalog is re-discovered, but at most this often per account,
 * so a typo or unsupported model never turns every prompt into a network request.
 */
const CATALOG_REFRESH_MIN_INTERVAL_MS = 30_000;
/**
 * A quota snapshot whose reset time has passed (or whose lookup failed) is re-probed at most this
 * often initially, backing off exponentially on repeated failures up to QUOTA_MAX_BACKOFF_MS.
 */
const QUOTA_RESET_REPROBE_MIN_MS = 30_000;
/** Usage-endpoint lookups running at once per provider; a large pool queues instead of bursting. */
const QUOTA_PROBE_CONCURRENCY = 4;
type StreamOptions = SimpleStreamOptions | ApiStreamOptions<Api>;
type ModelRuntimePromise = ReturnType<AccountStore["models"]>;
export type QuotaState = "ok" | "exhausted" | "stale-exhausted" | "stale" | "cooldown" | "unknown" | "lookup-failed" | "health-error";

interface AccountState {
  definition: AccountDefinition;
  provider: Provider;
  /** Credential identity this runtime was built for; a change means the cached runtime is stale. */
  generation?: string;
  /** Lazily initialized only when this account's runtime is actually needed (catalog, quota auth, dispatch). */
  models?: ModelRuntimePromise;
  health: AccountHealth;
  pending?: Promise<void>;
  invalidated?: boolean;
  disposing?: boolean;
  nextCheck: number;
  quotaFailures: number;
  /** Sanitized result of the last usage lookup; read by the explicit refresh report. */
  quotaOutcome?: QuotaOutcome;
  /** When a snapshot that had already reset was last re-probed. */
  resetProbeAt?: number;
  unavailableUntil?: number;
  quotaError?: string;
  inFlight: number;
  /** Coalesces concurrent catalog refreshes of this account into one network lookup. */
  catalogRefresh?: Promise<void>;
  catalogRefreshedAt?: number;
  /** Sanitized outcome of the last catalog refresh; never contains provider error text. */
  catalogStatus?: string;
}
export interface AccountRouteStatus {
  name: string; provider: string; blockedUntil?: number; remaining?: number; inFlight: number; lastUsed: boolean; warning?: string;
  catalogRefreshedAt?: number; catalogStatus?: string;
  quotaState?: QuotaState; quotaStale?: boolean; resetsAt?: number; healthError?: string;
}
type QuotaOutcome = "updated" | "failed" | "no-data";
export interface ModelRefreshReport { account: string; status: string; ok: boolean }
export interface QuotaRefreshReport { account: string; status: string; ok: boolean }

export function remainingQuota(quota: Quota | undefined, now: number, checkedAt?: number): number | undefined {
  const active = activeQuota(quota, now, checkedAt);
  let remaining: number | undefined;
  for (const window of [active?.fiveHour, active?.week]) {
    if (!window || !Number.isFinite(window.used) || window.used < 0 || window.used > 100) continue;
    const value = 100 - window.used;
    remaining = Math.min(remaining ?? 100, value);
  }
  return remaining;
}

export interface QuotaClassification {
  state: QuotaState;
  remaining?: number;
  stale: boolean;
  resetsAt?: number;
  staleExhausted: boolean;
  activeZeroResetKnown: boolean;
}

/**
 * Classify an account's quota/cooldown health without confusing a stale reset-less 100% snapshot
 * for a confirmed active zero or confusing a failed usage lookup for unlimited allowance.
 */
export function classifyAccountQuota(
  health: AccountHealth,
  now: number,
  quotaOutcome?: QuotaOutcome,
  quotaError?: string
): QuotaClassification {
  const normalized = normalizeQuota(health.quota);
  const hasTimestamp = typeof health.checkedAt === "number" && Number.isFinite(health.checkedAt);
  const fresh = hasTimestamp ? isQuotaFresh(health.checkedAt, now) : undefined;
  const active = activeQuota(normalized, now, hasTimestamp ? health.checkedAt : undefined);
  const activeRemaining = remainingQuota(normalized, now, hasTimestamp ? health.checkedAt : undefined);

  const futureResets = [active?.fiveHour, active?.week]
    .map(w => validResetTime(w?.resetsAt))
    .filter((ts): ts is number => ts !== undefined && ts > now);
  const exhaustedFutureResets = [active?.fiveHour, active?.week]
    .filter(w => w !== undefined && w.used >= 100)
    .map(w => validResetTime(w?.resetsAt))
    .filter((ts): ts is number => ts !== undefined && ts > now);

  if ((health.blockedUntil ?? 0) > now) {
    return {
      state: "cooldown",
      remaining: activeRemaining,
      stale: fresh === false,
      resetsAt: health.blockedUntil,
      staleExhausted: false,
      activeZeroResetKnown: exhaustedFutureResets.length > 0
    };
  }

  // Confirmed active zero: either a window with a valid future resetsAt is at 100%,
  // or a fresh snapshot (within TTL) reports 100%.
  if (exhaustedFutureResets.length > 0 || (activeRemaining === 0 && fresh === true)) {
    return {
      state: "exhausted",
      remaining: 0,
      stale: fresh === false,
      resetsAt: exhaustedFutureResets.length ? Math.max(...exhaustedFutureResets) : undefined,
      staleExhausted: false,
      activeZeroResetKnown: exhaustedFutureResets.length > 0
    };
  }

  // Stale or untimestamped 100%-used window with no confirmed future reset time.
  if (hasStaleExhaustedWindow(normalized, health.checkedAt, now)) {
    return {
      state: "stale-exhausted",
      remaining: undefined,
      stale: true,
      resetsAt: undefined,
      staleExhausted: true,
      activeZeroResetKnown: false
    };
  }

  if (activeRemaining !== undefined) {
    return {
      state: "ok",
      remaining: activeRemaining,
      stale: fresh === false,
      resetsAt: futureResets.length ? Math.min(...futureResets) : undefined,
      staleExhausted: false,
      activeZeroResetKnown: false
    };
  }

  if (quotaOutcome === "failed" || quotaError) {
    return { state: "lookup-failed", remaining: undefined, stale: Boolean(normalized), staleExhausted: false, activeZeroResetKnown: false };
  }
  if (normalized) {
    return { state: "stale", remaining: undefined, stale: true, staleExhausted: false, activeZeroResetKnown: false };
  }
  return { state: "unknown", remaining: undefined, stale: false, staleExhausted: false, activeZeroResetKnown: false };
}

export function retryAfter(response: ProviderResponse, now: number): number {
  const headers = new Headers(response.headers);
  const value = headers.get("retry-after");
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return now + Math.max(1000, seconds * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date) && date > now) return date;
  }
  return now + 60_000;
}
function failureMessage(model: Model<Api>, error: unknown, signal?: AbortSignal): AssistantMessage {
  let stopReason: "aborted" | "error" = "error";
  let errorMessage = "Account routing failed; check /jar accounts and account credentials";
  if (signal?.aborted) { stopReason = "aborted"; errorMessage = "Request aborted"; }
  else if (error instanceof RoutingError || error instanceof ContinuityError) errorMessage = error.message;
  return { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    timestamp: Date.now(), stopReason, errorMessage,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
class RoutingError extends Error {}
function waitForQuota(pending: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return pending;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Keeps canonical provider/model IDs. Account authentication never mutates Pi's main auth.json. */
export class AccountRouter {
  onRoute?: (account: string, provider: string, health: AccountHealth) => void;
  onQuotaChange?: () => void;
  configurationError?: string;

  private states = new Map<string, AccountState>();
  private sticky = new Map<string, string>();
  private cursor = new Map<string, number>();
  private sessionInFlight = new Map<string, number>();
  private store: AccountStore;
  private settings: () => AccountRoutingSettings;
  private now: () => number;
  private quotaFetcher: typeof fetchQuota;
  private catalogTimeoutMs: number;
  private probeSlots = new Map<string, { active: number; waiting: Array<() => void> }>();
  constructor(store: AccountStore, settings: () => AccountRoutingSettings,
    now: () => number = Date.now, quotaFetcher = fetchQuota, catalogTimeoutMs = CATALOG_CHECK_TIMEOUT_MS) {
    this.catalogTimeoutMs = catalogTimeoutMs;
    this.store = store;
    this.settings = settings;
    this.now = now;
    this.quotaFetcher = quotaFetcher;
  }

  /** Whether any routed request is currently in-flight for the given logical session ID. */
  hasInFlightSession(sessionId: string | undefined): boolean {
    return Boolean(sessionId && (this.sessionInFlight.get(sessionId) ?? 0) > 0);
  }
  /** The account last dispatched for this provider in this process, if any. */
  lastDispatchedAccount(providerId: string | undefined): string | undefined {
    return providerId ? this.sticky.get(providerId) : undefined;
  }
  private enterSession(sessionId: string | undefined): void {
    if (!sessionId) return;
    this.sessionInFlight.set(sessionId, (this.sessionInFlight.get(sessionId) ?? 0) + 1);
  }
  private leaveSession(sessionId: string | undefined): void {
    if (!sessionId) return;
    const next = (this.sessionInFlight.get(sessionId) ?? 1) - 1;
    if (next <= 0) this.sessionInFlight.delete(sessionId);
    else this.sessionInFlight.set(sessionId, next);
  }

  private readHealthSafe(name: string): HealthReadResult {
    if (typeof this.store.readHealth === "function") return this.store.readHealth(name);
    try { return { ok: true, health: this.store.health(name) }; }
    catch { return { ok: false, error: "health cache is unreadable or corrupt" }; }
  }

  /**
   * Lazily initialize an account's native ModelRuntime only when needed, with immediate rejection
   * attachment so unused or aborted candidates can never trigger an unhandledRejection.
   */
  private getModels(state: AccountState, signal?: AbortSignal): ModelRuntimePromise {
    if (state.invalidated) return Promise.reject(new RoutingError("Account runtime was invalidated before use"));
    if (!state.models) {
      const created = Promise.resolve().then(() => this.store.models(state.definition, state.provider));
      // Immediately observe rejections so a skipped, timed-out or aborted candidate never crashes Node.
      created.catch(() => {
        if (state.models === created) state.models = undefined;
      });
      state.models = created;
    }
    const pending = state.models;
    return this.withinCatalogTimeout(signal, () => pending);
  }

  /**
   * One state per account label, isolated from health errors on other accounts.
   * Another Pi process can remove and re-create a label under a different provider, auth type,
   * variable or identity, so a cached runtime is reused only while all of those still match;
   * otherwise it is retired and rebuilt lazily on next use.
   */
  private tryState(account: AccountDefinition, provider: Provider): { ok: true; state: AccountState } | { ok: false; error: string } {
    let read = this.readHealthSafe(account.name);
    if (!read.ok) {
      const stale = this.states.get(account.name);
      if (stale) {
        this.retire(stale);
        this.states.delete(account.name);
        this.dropLastUsed(account.name);
      }
      return read;
    }
    let health = read.health;
    if (!health.credentialGeneration) {
      try {
        this.store.ensureCredentialGeneration(account.name);
        read = this.readHealthSafe(account.name);
        if (!read.ok) return read;
        health = read.health;
      } catch {
        return { ok: false, error: "health cache could not be initialized" };
      }
    }
    let state = this.states.get(account.name);
    if (state && !this.sameIdentity(state, account, health)) {
      this.retire(state);
      this.states.delete(account.name);
      this.dropLastUsed(account.name);
      state = undefined;
    }
    if (!state) {
      state = {
        definition: account,
        provider,
        generation: health.credentialGeneration,
        models: undefined,
        health,
        nextCheck: 0,
        quotaFailures: 0,
        inFlight: 0
      };
      this.states.set(account.name, state);
    } else {
      state.provider = provider;
    }
    state.health = health;
    return { ok: true, state };
  }

  /** Pi 1.11 exposes native runtime disposal; older supported runtimes do not.
   * Retire only once after active provider calls have drained. Native disposal
   * fences pending refresh/persistence; existing generation guards remain authoritative.
   */
  private retire(state: AccountState): void {
    state.invalidated = true;
    if (state.inFlight || state.disposing) return;
    state.disposing = true;
    const models = state.models;
    if (!models) return;
    void models.then(runtime => {
      const disposable = runtime as typeof runtime & { dispose?: () => void | Promise<void> };
      return disposable.dispose?.();
    }).catch(() => { /* retired runtime must not fail a later account request */ });
  }
  private release(state: AccountState): void {
    state.inFlight--;
    if (state.invalidated) this.retire(state);
  }
  private sameIdentity(state: AccountState, account: AccountDefinition, health: AccountHealth): boolean {
    const known = state.definition;
    return known.provider === account.provider && known.auth === account.auth && known.env === account.env && known.source === account.source
      && state.generation === health.credentialGeneration;
  }
  private dropLastUsed(name: string): void {
    for (const [provider, selected] of this.sticky) if (selected === name) this.sticky.delete(provider);
  }
  /** Runs `work` once a probe slot for this provider is free, so a large pool never bursts the usage endpoint. */
  private async withProbeSlot<T>(provider: string, work: () => Promise<T>): Promise<T> {
    let slot = this.probeSlots.get(provider);
    if (!slot) { slot = { active: 0, waiting: [] }; this.probeSlots.set(provider, slot); }
    if (slot.active < QUOTA_PROBE_CONCURRENCY) slot.active++;
    else await new Promise<void>(resolve => slot.waiting.push(resolve)); // the finishing probe hands its slot over
    try { return await work(); }
    finally {
      const next = slot.waiting.shift();
      if (next) next(); else slot.active--;
    }
  }
  /** `force` (an explicit user refresh) ignores the snapshot TTL and backoff. */
  private async refreshQuota(state: AccountState, signal?: AbortSignal, force = false): Promise<void> {
    const provider = state.definition.provider;
    if (state.definition.auth !== "oauth" || !["anthropic", "openai-codex"].includes(provider)) return;
    const now = this.now();
    if (state.pending) return waitForQuota(state.pending, signal);
    if (state.invalidated || this.states.get(state.definition.name) !== state) return;
    const read = this.readHealthSafe(state.definition.name);
    if (!read.ok) {
      state.quotaOutcome = "failed";
      state.quotaError = read.error;
      return;
    }
    const shared = read.health;
    if (shared.credentialGeneration !== state.generation) {
      this.invalidate(state.definition.name);
      return;
    }
    state.health = shared;
    const reset = this.resetSnapshotDue(state, shared.quota, now);
    if (!force && !reset && isQuotaFresh(shared.checkedAt, now)) {
      if (this.isCurrentRoute(state)) this.onRoute?.(state.definition.name, provider, shared);
      return;
    }
    if (!force && !reset && state.nextCheck > now) return;
    if (reset) state.resetProbeAt = now;
    const generation = shared.credentialGeneration;
    const pending = (async () => {
      let quota: Quota | undefined;
      try {
        quota = await this.withProbeSlot(provider, async () => {
          // Queued behind other probes: the account may have been signed out or replaced meanwhile.
          if (state.invalidated || this.states.get(state.definition.name) !== state) return undefined;
          const probeSignal = AbortSignal.timeout(5000);
          return this.quotaFetcher(provider as QuotaProvider, async (id) => (await this.getModels(state, probeSignal)).getAuth(id), probeSignal);
        });
        state.quotaError = undefined;
        state.quotaOutcome = quota ? "updated" : "no-data";
        if (quota) state.quotaFailures = 0;
      } catch {
        state.quotaOutcome = "failed";
        state.quotaFailures++;
        // Preserve known limits during endpoint outages; do not mistake unknown quota for zero or unlimited.
        state.quotaError = "Quota lookup unavailable; provider limits still apply";
      }
      // An idle session can sign out/reconnect while an unbilled quota probe is
      // still running. Guard both this process's runtime and the persisted
      // identity epoch, so another Pi process cannot resurrect old credentials' quota.
      if (state.invalidated || this.states.get(state.definition.name) !== state) return;
      const settledAt = this.now();
      let nextCheck = settledAt + QUOTA_TTL_MS;
      if (quota) {
        try {
          state.health = this.store.updateHealth(state.definition.name, current =>
            state.invalidated || this.states.get(state.definition.name) !== state
              || current.credentialGeneration !== generation
              ? current : { ...current, quota, checkedAt: settledAt });
        } catch {
          state.quotaOutcome = "failed";
          state.quotaError = "Quota snapshot could not be saved; health cache may be corrupt";
        }
        if (!state.invalidated && this.states.get(state.definition.name) === state
          && state.health.credentialGeneration === generation && this.isCurrentRoute(state)) {
          this.onRoute?.(state.definition.name, provider, state.health);
        }
      } else if (state.quotaOutcome === "failed") {
        // Bounded exponential backoff so transient outages recover promptly without hot-looping.
        const backoff = Math.min(QUOTA_MAX_BACKOFF_MS, QUOTA_RESET_REPROBE_MIN_MS * 2 ** Math.max(0, state.quotaFailures - 1));
        nextCheck = settledAt + backoff;
      }
      if (!state.invalidated) {
        state.nextCheck = nextCheck;
        this.onQuotaChange?.();
      }
    })().finally(() => { state.pending = undefined; });
    pending.catch(() => {});
    state.pending = pending;
    return waitForQuota(state.pending, signal);
  }
  /** True when the stored snapshot has a window that already reset and a re-probe is not rate-limited. */
  private resetSnapshotDue(state: AccountState, quota: Quota | undefined, now: number): boolean {
    if (!quotaWindowReset(quota, now)) return false;
    return state.resetProbeAt === undefined || now - state.resetProbeAt >= QUOTA_RESET_REPROBE_MIN_MS;
  }
  /** `settings` is the policy captured when the request was dispatched. */
  private async select(provider: Provider, model: AnyModel, settings: AccountRoutingSettings, signal?: AbortSignal, bound?: string): Promise<AccountState> {
    if (this.configurationError) throw new RoutingError(this.configurationError);
    if (isUnsafeRouting(settings)) throw new RoutingError(`Account routing policy is unsafe (${settings.invalid}); reset it with /jar accounts mode`);
    // Provider IDs are the credential boundary. Model IDs are not globally unique,
    // so a same-named model from another provider must never select these credentials.
    if (model.provider !== provider.id) {
      throw new RoutingError(`Model ${model.provider}/${model.id} does not belong to routed provider ${provider.id}`);
    }
    const pinnedName = settings.pinned?.[provider.id];
    const unreadable: string[] = [];
    // Sanitized per-account reasons, so a rejection says which rule excluded which account.
    const rejections: string[] = [];
    const accounts: AccountDefinition[] = [];
    const providerAccounts = this.store.list().filter(account => account.provider === provider.id);
    if (bound && !providerAccounts.some(account => account.name === bound)) {
      rejections.push(`${bound}: bound session account is no longer configured for ${provider.id} (use /jar accounts handoff ${provider.id} <name> [portable] or /jar accounts to transition)`);
    }
    for (const account of providerAccounts) {
      if (bound && account.name !== bound) continue;
      const exclusion = this.exclusionReason(account, settings, pinnedName, bound);
      if (exclusion) {
        rejections.push(`${account.name}: ${exclusion}`);
        continue;
      }
      if (this.hasUsableCredentials(account, unreadable)) {
        accounts.push(account);
        continue;
      }
      if (!unreadable.includes(account.name)) {
        const hint = bound === account.name ? " (reconnect or use /jar accounts handoff to transition)" : "";
        rejections.push(`${account.name}: not signed in or credential missing${hint}`);
      }
    }
    const states: AccountState[] = [];
    for (const account of accounts) {
      const built = this.tryState(account, provider);
      if (!built.ok) {
        const hint = bound === account.name
          ? ` (run /jar accounts repair ${account.name}, reconnect, or use /jar accounts handoff)`
          : ` (run /jar accounts repair ${account.name} or reconnect)`;
        rejections.push(`${account.name}: ${built.error}${hint}`);
        continue;
      }
      states.push(built.state);
    }
    // Remote quota endpoints can stall for seconds. Routing uses the latest shared
    // quota snapshot and starts coalesced refreshes asynchronously, never gating
    // a healthy request on a usage endpoint. Provider 429 remains authoritative.
    const now = this.now();
    const coldProbes: Promise<void>[] = [];
    const revalidationProbes: Promise<void>[] = [];
    for (const state of states) {
      const needsRevalidation = state.definition.auth === "oauth"
        && ["anthropic", "openai-codex"].includes(provider.id)
        && hasStaleExhaustedWindow(state.health.quota, state.health.checkedAt, now);
      const probe = this.refreshQuota(state).catch(() => {
        state.quotaError = "Quota lookup unavailable; provider limits still apply";
      });
      if (state.health.quota === undefined) coldProbes.push(probe);
      if (needsRevalidation) revalidationProbes.push(probe);
    }
    // Give stale-exhausted snapshots a bounded head start to revalidate before rejecting,
    // and give quota-first cold probes a bounded head start so ranking isn't arbitrary.
    const waitList = [...revalidationProbes, ...(settings.mode === "quota-first" ? coldProbes : [])];
    if (waitList.length) {
      await this.waitBriefly(Promise.all(waitList), COLD_QUOTA_WAIT_MS);
    }
    signal?.throwIfAborted();
    const candidates: AccountState[] = [];
    for (const state of states) {
      const freshRead = this.readHealthSafe(state.definition.name);
      if (!freshRead.ok) {
        rejections.push(`${state.definition.name}: ${freshRead.error} (run /jar accounts repair ${state.definition.name} or reconnect)`);
        continue;
      }
      state.health = freshRead.health;
      const unavailable = this.unavailableReason(state);
      if (unavailable) rejections.push(`${state.definition.name}: ${unavailable}`);
      else candidates.push(state);
    }
    const selected = await this.firstEligible(this.preferenceOrder(candidates, provider.id, settings), provider, model, rejections, signal);
    if (!selected) {
      const skipped = unreadable.length ? ` (skipped accounts with unreadable credentials: ${unreadable.join(", ")})` : "";
      const reasons = rejections.length ? ` Rejected: ${rejections.join("; ")}.` : "";
      throw new RoutingError(`No eligible ${provider.id} account for ${model.id}; check /jar accounts, profile allowlist, login and quota resets${skipped}.${reasons}`);
    }
    this.sticky.set(provider.id, selected.definition.name);
    const finalHealth = this.readHealthSafe(selected.definition.name);
    if (finalHealth.ok) selected.health = finalHealth.health;
    if (this.isCurrentRoute(selected)) this.onRoute?.(selected.definition.name, provider.id, selected.health);
    selected.inFlight++;
    return selected;
  }
  /** Why the profile allowlist or a pin excludes this account; undefined when none does. */
  private exclusionReason(account: AccountDefinition, settings: AccountRoutingSettings, pinnedName: string | undefined, bound?: string): string | undefined {
    if (settings.accounts.length && !settings.accounts.includes(account.name)) {
      return bound === account.name
        ? "bound session account is excluded by profile allowlist (adjust allowlist or use /jar accounts handoff)"
        : "excluded by profile allowlist";
    }
    if (pinnedName && account.name !== pinnedName) {
      return bound === account.name
        ? `session is bound to ${account.provider}/${account.name}, which conflicts with profile pin ${pinnedName} (use /jar accounts handoff ${account.provider} ${pinnedName} [portable], /jar accounts auto ${account.provider}, or /jar accounts)`
        : `provider is pinned to ${pinnedName}`;
    }
    return undefined;
  }
  /** Why a credentialed account cannot take the request right now; undefined when it can. */
  private unavailableReason(state: AccountState): string | undefined {
    const now = this.now();
    const classified = classifyAccountQuota(state.health, now, state.quotaOutcome, state.quotaError);
    if (classified.state === "cooldown") return "cooling down after a provider rate limit";
    if (classified.state === "exhausted") {
      return classified.activeZeroResetKnown
        ? "quota exhausted until its window resets"
        : "quota exhausted (reset time unknown)";
    }
    if (classified.state === "stale-exhausted") {
      if (state.quotaOutcome === "failed") {
        return "stale exhausted quota (reset time unknown) and usage lookup failed; provider limits still apply — retry shortly or run /jar accounts refresh-models";
      }
      if (state.quotaOutcome === "no-data") {
        return "stale exhausted quota (reset time unknown); usage endpoint returned no limits — run /jar accounts refresh-models";
      }
      return "stale exhausted quota (reset time unknown); awaiting fresh usage check — retry shortly or run /jar accounts refresh-models";
    }
    if ((state.unavailableUntil ?? 0) > now) return "model catalog lookup failed or timed out; retrying shortly";
    return undefined;
  }
  /**
   * The ModelRuntime may hold a credential in memory after another Pi process signs out or an
   * API-key variable disappears, so a fresh request re-checks the configured credential source.
   * One account with a broken file must not fail the whole provider: skip it and report it.
   */
  private hasUsableCredentials(account: AccountDefinition, unreadable: string[]): boolean {
    try { return this.store.hasCredentials(account); }
    catch { unreadable.push(account.name); return false; }
  }
  private async waitBriefly(work: Promise<unknown>, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, ms); });
    try { await Promise.race([work, timeout]); }
    finally { if (timer) clearTimeout(timer); }
  }
  /** Most preferred first for initial selection; catalog validation walks this list so only the winner is initialized. */
  private preferenceOrder(candidates: AccountState[], providerId: string, settings: AccountRoutingSettings): AccountState[] {
    const ordered = [...candidates];
    if (!ordered.length) return ordered;
    if (settings.mode === "quota-first") {
      const now = this.now();
      ordered.sort((a, b) => {
        const qa = classifyAccountQuota(a.health, now, a.quotaOutcome, a.quotaError).remaining ?? -1;
        const qb = classifyAccountQuota(b.health, now, b.quotaOutcome, b.quotaError).remaining ?? -1;
        return qb - qa || a.inFlight - b.inFlight || a.definition.name.localeCompare(b.definition.name);
      });
    } else if (settings.mode === "sticky") {
      const name = this.sticky.get(providerId);
      const index = ordered.findIndex(state => state.definition.name === name);
      if (index > 0) ordered.unshift(ordered.splice(index, 1)[0]!);
    } else if (settings.mode === "round-robin" && ordered.length > 1) {
      const cursor = this.cursor.get(providerId) ?? 0;
      this.cursor.set(providerId, cursor + 1);
      ordered.push(...ordered.splice(0, cursor % ordered.length));
    }
    return ordered;
  }
  /**
   * Credential-scoped catalog validation: the first account that serves this exact model wins.
   * Each check is time-limited, so a hung or failing account is skipped (and cooled down) instead of
   * blocking healthy accounts behind it.
   */
  private async firstEligible(ordered: AccountState[], provider: Provider, model: AnyModel, rejections: string[], signal?: AbortSignal): Promise<AccountState | undefined> {
    // Pass 1 reads catalogs only, in preference order: a healthy candidate is never delayed by
    // another account's runtime initialization or network discovery.
    const misses: AccountState[] = [];
    for (const state of ordered) {
      signal?.throwIfAborted();
      try {
        const miss = await this.checkCatalog(state, provider, model, signal);
        if (!miss) return state;
        misses.push(state);
      } catch {
        signal?.throwIfAborted();
        this.recordCatalogFailure(state, rejections);
      }
    }
    return this.recoverFromStaleCatalogs(misses, provider, model, rejections, signal);
  }
  private recordCatalogFailure(state: AccountState, rejections: string[]): void {
    state.unavailableUntil = this.now() + 60_000;
    rejections.push(`${state.definition.name}: model catalog lookup failed or timed out`);
  }
  /**
   * Pass 2, only when no account serves the model: a model released after the runtime was built is
   * missing from a stale catalog. Every missed account is re-discovered at once (each bounded,
   * coalesced and rate-limited, so the wait is one timeout, not one per account), then re-checked in
   * preference order.
   */
  private async recoverFromStaleCatalogs(misses: AccountState[], provider: Provider, model: AnyModel, rejections: string[], signal?: AbortSignal): Promise<AccountState | undefined> {
    if (!misses.length) return undefined;
    await Promise.all(misses.map(state => this.refreshCatalog(state, provider, false, signal)));
    for (const state of misses) {
      signal?.throwIfAborted();
      try {
        const miss = await this.checkCatalog(state, provider, model, signal);
        if (!miss) return state;
        rejections.push(`${state.definition.name}: ${this.withRefreshStatus(miss, state)}`);
      } catch {
        signal?.throwIfAborted();
        this.recordCatalogFailure(state, rejections);
      }
    }
    return undefined;
  }
  private withRefreshStatus(miss: string, state: AccountState): string {
    if (state.catalogStatus?.startsWith("refresh failed") || state.catalogStatus?.startsWith("refresh timed out")) {
      return `${miss}; ${state.catalogStatus}`;
    }
    return miss;
  }
  /** A reason string when the account catalog does not serve this exact model, undefined when it does. */
  private checkCatalog(state: AccountState, provider: Provider, model: AnyModel, signal?: AbortSignal): Promise<string | undefined> {
    return this.withinCatalogTimeout(signal, async checkSignal => {
      const models = await (await this.getModels(state, checkSignal)).getAllAvailable(provider.id, { signal: checkSignal });
      const sameId = models.filter(candidate => candidate.provider === provider.id && candidate.id === model.id);
      if (!sameId.length) return "model missing from the account's catalog";
      const requestedType = model.type ?? "chat";
      if (sameId.some(candidate => (candidate.type ?? "chat") === requestedType && candidate.api === model.api)) return undefined;
      const offered = sameId.map(candidate => `${candidate.api}/${candidate.type ?? "chat"}`).join(", ");
      return `API/type mismatch (account catalog offers ${offered}; request uses ${model.api}/${requestedType})`;
    });
  }
  private async withinCatalogTimeout<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const limit = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const checkSignal = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal;
    // A ref'd timer ensures hung promises reliably time out without allowing the event loop to exit early.
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error("model catalog check timed out");
        limit.abort(err);
        reject(err);
      }, this.catalogTimeoutMs);
      if (signal) {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    const task = Promise.resolve().then(() => work(checkSignal));
    // Observe late rejections from `task` if the timeout or abort wins the race.
    task.catch(() => {});
    try {
      return await Promise.race([task, timedOut]);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
  /**
   * Re-discovers one account's model catalog with that account's own credentials. Concurrent callers
   * share one lookup. Unless `force`, an account refreshed recently is left alone. Failures are
   * recorded in `catalogStatus` (sanitized) and never block routing to other accounts.
   */
  private refreshCatalog(state: AccountState, provider: Provider, force: boolean, signal?: AbortSignal): Promise<void> {
    if (state.catalogRefresh) return waitForQuota(state.catalogRefresh, signal);
    const last = state.catalogRefreshedAt;
    if (!force && last !== undefined && this.now() - last < CATALOG_REFRESH_MIN_INTERVAL_MS) return Promise.resolve();
    const pending = (async () => {
      try {
        const result = await this.withinCatalogTimeout(undefined, async refreshSignal => {
          const models = await this.getModels(state, refreshSignal);
          return models.refresh({ providers: [provider.id], allowNetwork: true, force: true, signal: refreshSignal });
        });
        if (result.errors.has(provider.id)) state.catalogStatus = "refresh failed (provider discovery error)";
        else if (result.aborted) state.catalogStatus = "refresh timed out";
        else state.catalogStatus = "refreshed";
      } catch {
        state.catalogStatus = "refresh failed or timed out";
      }
      state.catalogRefreshedAt = this.now();
    })().finally(() => { state.catalogRefresh = undefined; });
    pending.catch(() => {});
    state.catalogRefresh = pending;
    return waitForQuota(state.catalogRefresh, signal);
  }
  /** Explicit refresh of every credentialed account of one provider; the result is reported per account. */
  async refreshModels(providerId: string, provider: Provider): Promise<ModelRefreshReport[]> {
    const unreadable: string[] = [];
    const accounts = this.store.list().filter(account => account.provider === providerId);
    return Promise.all(accounts.map(async account => {
      if (!this.hasUsableCredentials(account, unreadable)) return { account: account.name, status: "skipped: not signed in or credential unreadable", ok: false };
      const built = this.tryState(account, provider);
      if (!built.ok) return { account: account.name, status: `skipped: ${built.error}`, ok: false };
      const state = built.state;
      await this.refreshCatalog(state, provider, true);
      // A successful refresh also clears a catalog-failure cooldown so the account is tried again at once.
      if (state.catalogStatus === "refreshed") state.unavailableUntil = undefined;
      return { account: account.name, status: state.catalogStatus ?? "unknown", ok: state.catalogStatus === "refreshed" };
    }));
  }
  private isCurrentRoute(state: AccountState): boolean {
    const policy = this.settings();
    const provider = state.definition.provider;
    return !isUnsafeRouting(policy) && policy.mode !== "off"
      && this.sticky.get(provider) === state.definition.name
      && (!policy.accounts.length || policy.accounts.includes(state.definition.name))
      && (!policy.pinned?.[provider] || policy.pinned[provider] === state.definition.name);
  }
  async refreshActiveQuota(provider?: string): Promise<void> {
    const active = [...this.sticky.entries()].filter(([id]) => provider === undefined || id === provider);
    await Promise.all(active.map(([id, name]) => {
      const state = this.states.get(name);
      if (state && !state.invalidated && state.definition.provider === id && this.isCurrentRoute(state)) return this.refreshQuota(state);
    }));
  }
  async refreshConfiguredQuota(providerId: string, provider: Provider, skipNative = false): Promise<void> {
    const definitions = this.store.list().filter(account => account.provider === providerId && account.auth === "oauth"
      && !(skipNative && account.source === "native"));
    await Promise.all(definitions.map(account => {
      if (account.provider !== provider.id || !["anthropic", "openai-codex"].includes(provider.id)) return;
      const built = this.tryState(account, provider);
      if (!built.ok) return;
      return this.refreshQuota(built.state);
    }));
  }
  /**
   * Explicit refresh: probes every OAuth account of one provider now, ignoring the snapshot TTL, and
   * reports a sanitized per-account outcome. A lookup that returned nothing or failed is not "ok".
   */
  async refreshQuotaNow(providerId: string, provider: Provider): Promise<QuotaRefreshReport[]> {
    const accounts = this.store.list().filter(account => account.provider === providerId);
    const supported = ["anthropic", "openai-codex"].includes(providerId) && provider.id === providerId;
    const unreadable: string[] = [];
    return Promise.all(accounts.map(async (account): Promise<QuotaRefreshReport> => {
      if (!supported) return { account: account.name, status: "skipped: provider has no usage endpoint", ok: false };
      if (account.auth !== "oauth") return { account: account.name, status: "skipped: usage lookup needs an OAuth login", ok: false };
      if (!this.hasUsableCredentials(account, unreadable)) return { account: account.name, status: "skipped: not signed in or credential unreadable", ok: false };
      const built = this.tryState(account, provider);
      if (!built.ok) return { account: account.name, status: `skipped: ${built.error}`, ok: false };
      const state = built.state;
      state.quotaOutcome = undefined;
      await this.refreshQuota(state, undefined, true);
      if (state.quotaOutcome === "updated") return { account: account.name, status: "updated", ok: true };
      if (state.quotaOutcome === "failed") return { account: account.name, status: "failed or timed out; provider limits still apply", ok: false };
      if (state.quotaOutcome === "no-data") return { account: account.name, status: "usage endpoint returned no limits", ok: false };
      return { account: account.name, status: "skipped: account was replaced during refresh", ok: false };
    }));
  }
  invalidate(name: string): void {
    const state = this.states.get(name);
    if (state) {
      this.retire(state);
      if (this.sticky.get(state.definition.provider) === name) {
        this.onRoute?.(name, state.definition.provider, {});
      }
    }
    this.states.delete(name);
    // Re-login, sign-out, or deletion invalidates the account's last-used marker.
    this.dropLastUsed(name);
  }
  status(): AccountRouteStatus[] {
    const now = this.now();
    const policy = this.settings();
    return this.store.list().map(account => {
      const state = this.states.get(account.name);
      const read = this.readHealthSafe(account.name);
      if (!read.ok) {
        return {
          name: account.name,
          provider: account.provider,
          inFlight: state?.inFlight ?? 0,
          lastUsed: false,
          quotaState: "health-error",
          healthError: read.error,
          warning: read.error,
          catalogRefreshedAt: state?.catalogRefreshedAt,
          catalogStatus: state?.catalogStatus
        };
      }
      const health = read.health;
      const classified = classifyAccountQuota(health, now, state?.quotaOutcome, state?.quotaError);
      return {
        name: account.name,
        provider: account.provider,
        blockedUntil: health.blockedUntil,
        remaining: classified.remaining,
        inFlight: state?.inFlight ?? 0,
        lastUsed: policy.mode !== "off" && !isUnsafeRouting(policy) && this.sticky.get(account.provider) === account.name,
        warning: state?.quotaError,
        catalogRefreshedAt: state?.catalogRefreshedAt,
        catalogStatus: state?.catalogStatus,
        quotaState: classified.state,
        quotaStale: classified.stale,
        resetsAt: classified.resetsAt
      };
    });
  }
  private cleanOptions<T extends { apiKey?: string; headers?: ProviderHeaders; env?: Record<string, string> }>(options: T = {} as T): T {
    const headers: ProviderHeaders = {};
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      if (["authorization", "proxy-authorization", "x-api-key", "api-key", "chatgpt-account-id", "openai-organization", "openai-project", "x-organization-id", "x-account-id", "x-goog-api-key", "cookie"].includes(key.toLowerCase())) continue;
      headers[key] = value;
    }
    return { ...options, apiKey: undefined, env: undefined, headers };
  }
  private observeResponse<TModel>(state: AccountState,
    callback?: (response: ProviderResponse, model: TModel) => void | Promise<void>) {
    // The identity this request was dispatched with. A late 429 must not cool down a different
    // credential that was reconnected under the same label (possibly by another Pi process).
    const generation = state.health.credentialGeneration;
    return async (response: ProviderResponse, model: TModel): Promise<void> => {
      if (response.status === 429) {
        const blockedUntil = retryAfter(response, this.now());
        try {
          state.health = this.store.updateHealth(state.definition.name, current =>
            current.credentialGeneration !== generation ? current : { ...current, blockedUntil });
        } catch {
          // Keep in-memory cooldown even if disk health cache became unreadable mid-request.
          state.health = { ...state.health, blockedUntil: Math.max(state.health.blockedUntil ?? 0, blockedUntil) };
        }
      }
      await callback?.(response, model);
    };
  }
  private routingOAuth(provider: Provider, active: () => boolean): Provider["auth"]["oauth"] {
    const oauth = provider.auth.oauth;
    if (!oauth) return undefined;
    return { ...oauth,
      // The main credential is not used while routing. Returning it unchanged avoids both
      // refreshing an unrelated login and ever persisting fake token/expiry data to auth.json.
      refresh: async (credential, signal) => {
        if (active()) return credential;
        return oauth.refresh(credential, signal);
      },
      toAuth: async credential => {
        if (active()) return {};
        return oauth.toAuth(credential);
      }
    };
  }
  wrap(provider: Provider, managed: () => boolean = () => true): Provider {
    const active = () => this.settings().mode !== "off" && managed();
    const originalKey = provider.auth.apiKey;
    return { ...provider,
      auth: { oauth: this.routingOAuth(provider, active), apiKey: {
        name: originalKey?.name ?? "Pi-jar accounts",
        login: originalKey?.login,
        check: async input => {
          if (active()) return { type: "api_key", source: "Pi-jar accounts" };
          if (originalKey?.check) return originalKey.check(input);
          const auth = await originalKey?.resolve(input);
          if (auth) return { type: "api_key", source: auth.source };
          return undefined;
        },
        resolve: async input => {
          if (active()) return { auth: {}, source: "Pi-jar accounts" };
          return originalKey?.resolve(input);
        }
      } },
      getModels: () => provider.getModels(),
      getAllModels: provider.getAllModels?.bind(provider),
      refreshModels: provider.refreshModels?.bind(provider),
      filterModels: provider.filterModels && ((models, credential) => {
        if (active()) return models;
        return provider.filterModels!(models, credential);
      }),
      filterAllModels: provider.filterAllModels && ((models, credential) => {
        if (active()) return models;
        return provider.filterAllModels!(models, credential);
      }),
      generateImages: provider.generateImages && (async (model, context, options) => {
        try {
          const guarded = this.store.continuityOptions(provider.id, options as unknown as SimpleStreamOptions, active());
          const bound = this.store.continuity.binding(provider.id, guarded?.sessionId);
          if (!active()) return provider.generateImages!(model, context, options);
          const state = await this.select(provider, model, this.settings(), options?.signal, bound?.account);
          this.enterSession(guarded?.sessionId);
          try { return await (await this.getModels(state, options?.signal)).generateImages(model, context, {
            ...this.cleanOptions(options), onResponse: this.observeResponse(state, options?.onResponse)
          }); }
          finally { this.leaveSession(guarded?.sessionId); this.release(state); }
        } catch (error) {
          if (error instanceof ContinuityError) this.store.recordContinuityRejection?.(error);
          let stopReason: "error" | "aborted" = "error";
          if (options?.signal?.aborted) stopReason = "aborted";
          const errorMessage = stopReason === "aborted" ? "Request aborted"
            : error instanceof RoutingError || error instanceof ContinuityError ? error.message
            : "Image account routing failed; check /jar accounts";
          return { api: model.api, output: [], model: model.id, provider: model.provider,
            stopReason, errorMessage, timestamp: this.now() };
        }
      }),
      classify: provider.classify && (async (model, context, options) => {
        try {
          const guarded = this.store.continuityOptions(provider.id, options as unknown as SimpleStreamOptions, active());
          const bound = this.store.continuity.binding(provider.id, guarded?.sessionId);
          if (!active()) return provider.classify!(model, context, options);
          const state = await this.select(provider, model, this.settings(), options?.signal, bound?.account);
          this.enterSession(guarded?.sessionId);
          try { return await (await this.getModels(state, options?.signal)).classify(model, context, {
            ...this.cleanOptions(options), onResponse: this.observeResponse(state, options?.onResponse)
          }); }
          finally { this.leaveSession(guarded?.sessionId); this.release(state); }
        } catch (error) {
          if (error instanceof ContinuityError) this.store.recordContinuityRejection?.(error);
          let stopReason: "error" | "aborted" = "error";
          if (options?.signal?.aborted) stopReason = "aborted";
          const errorMessage = stopReason === "aborted" ? "Request aborted"
            : error instanceof RoutingError || error instanceof ContinuityError ? error.message
            : "Classifier account routing failed; check /jar accounts";
          return { api: model.api, answers: {}, model: model.id, provider: model.provider,
            stopReason, errorMessage, timestamp: this.now() };
        }
      }),
      fetchDeferred: provider.fetchDeferred && ((model, handle, options) => {
        if (active()) throw new RoutingError("Deferred requests require account routing off");
        return provider.fetchDeferred!(model, handle, options);
      }),
      cancelDeferred: provider.cancelDeferred && ((model, handle, options) => {
        if (active()) throw new RoutingError("Deferred requests require account routing off");
        return provider.cancelDeferred!(model, handle, options);
      }),
      stream: (model, context, options) => {
        if (!active()) return this.nativeStream(provider, model, context, options, false);
        return this.route(provider, model, context, options, false);
      },
      streamSimple: (model, context, options) => {
        if (!active()) return this.nativeStream(provider, model, context, options, true);
        return this.route(provider, model, context, options, true);
      }
    };
  }
  private nativeStream(provider: Provider, model: Model<Api>, context: TranscriptContext, options: StreamOptions | undefined, simple: boolean): AssistantMessageEventStream {
    try {
      const guarded = this.store.continuityOptions(provider.id, options as SimpleStreamOptions, false);
      const continuity = this.store.continuity;
      const routed = continuity.hasRoutedHistory(model, context, guarded);
      // Ordinary native-only sessions retain Pi's exact behavior. Once routed history is
      // encountered, isolate its portable transcript from opaque state and native transport cache.
      const identity = routed ? continuity.nativeIdentity(model, options as SimpleStreamOptions) : undefined;
      const safe = routed ? continuity.portableContext(model, context, identity) : context;
      const wire = routed ? continuity.wireOptions(options as SimpleStreamOptions, identity, model) : options;
      const stream = simple ? provider.streamSimple(model, safe, wire as SimpleStreamOptions) : provider.stream(model, safe, wire as ApiStreamOptions<Api>);
      if (!identity) return stream;
      const output = createAssistantMessageEventStream();
      void (async () => {
        try {
          for await (const event of stream) {
            if (event.type === "done" || event.type === "error")
              continuity.record(event.type === "done" ? event.message : event.error, identity);
            output.push(event);
          }
        } catch {
          const message = failureMessage(model, new ContinuityError("Failed to record native account continuity"), options?.signal);
          output.push({ type: "error", reason: message.stopReason as "error" | "aborted", error: message });
        } finally { output.end(); }
      })();
      return output;
    } catch (error) {
      if (error instanceof ContinuityError) this.store.recordContinuityRejection?.(error);
      const output = createAssistantMessageEventStream();
      const message = failureMessage(model, error, options?.signal);
      output.push({ type: "error", reason: message.stopReason as "error" | "aborted", error: message });
      output.end();
      return output;
    }
  }
  private route(provider: Provider, model: Model<Api>, context: TranscriptContext, options: StreamOptions = {}, simple: boolean): AssistantMessageEventStream {
    const output = createAssistantMessageEventStream();
    // One policy per request: a mode or allowlist change applies to the next request, never an in-flight call.
    const settings = this.settings();
    void (async () => {
      let started = false;
      try {
        options.signal?.throwIfAborted();
        if ("deferred" in options && options.deferred) throw new RoutingError("Deferred requests require account routing off");
        const guarded = this.store.continuityOptions(provider.id, options as SimpleStreamOptions, true);
        const bound = this.store.continuity.binding(provider.id, guarded?.sessionId);
        const state = await this.select(provider, model, settings, options.signal, bound?.account);
        let response: ProviderResponse | undefined;
        let exposed = false;
        let rateLimitedBeforeOutput = false;
        let terminal = false;
        const attemptOptions = { ...this.cleanOptions(options),
          maxRetries: 0, maxRetryDelayMs: 0,
          onResponse: this.observeResponse(state, async (value: ProviderResponse, selected: Model<Api>) => {
            response = value;
            await options.onResponse?.(value, selected);
          }) };
        this.enterSession(guarded?.sessionId);
        let released = false;
        const releaseOnce = () => {
          if (released) return;
          released = true;
          this.leaveSession(guarded?.sessionId);
          this.release(state);
        };
        try {
          const models = await this.getModels(state, options.signal);
          let attempt: AssistantMessageEventStream;
          if (simple) attempt = models.streamSimple(model, context, attemptOptions as SimpleStreamOptions);
          else attempt = models.stream(model, context, attemptOptions as ApiStreamOptions<Api>);
          for await (const event of attempt) {
            if (event.type === "start") {
              if (event.partial.content.length) exposed = true;
              if (!started) { output.push(event); started = true; }
              continue;
            }
            if (event.type === "error" && !exposed && !options.signal?.aborted
              && event.reason !== "aborted" && event.error.usage.totalTokens === 0 && event.error.usage.cost.total === 0 && response?.status === 429) {
              rateLimitedBeforeOutput = true;
              break;
            }
            exposed = true;
            terminal = event.type === "done" || event.type === "error";
            if (terminal) releaseOnce();
            output.push(event);
            if (terminal) break;
          }
        } finally {
          releaseOnce();
        }
        if (rateLimitedBeforeOutput) {
          // A clean HTTP 429 records a shared cooldown and returns an explicit error; it never
          // replays or transfers a transcript across account boundaries.
          throw new RoutingError(`Account ${state.definition.name} was rate limited by ${provider.id} (HTTP 429) before output; cooldown recorded. Automatic cross-account 429 failover is disabled — wait for reset or use /jar accounts handoff ${provider.id} <name> [portable] to switch explicitly`);
        }
        if (!terminal) throw new RoutingError("Provider stream ended without a final response; request was not replayed");
        output.end();
      } catch (error) {
        if (error instanceof ContinuityError) this.store.recordContinuityRejection?.(error);
        const message = failureMessage(model, error, options.signal);
        output.push({ type: "error", reason: message.stopReason as "error" | "aborted", error: message });
        output.end();
      }
    })();
    return output;
  }
}
