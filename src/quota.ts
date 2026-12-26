export type QuotaProvider = "openai-codex" | "anthropic";
export interface QuotaWindow { used: number; resetsAt?: number }
export interface Quota { fiveHour?: QuotaWindow; week?: QuotaWindow }

export const QUOTA_TTL_MS = 5 * 60_000;
/** Consecutive failures double the retry delay from the TTL up to this, so a broken lookup cannot hot-loop. */
export const QUOTA_MAX_BACKOFF_MS = 30 * 60_000;
export const QUOTA_PREFIX = "pi-jar.quota.";

export interface QuotaProviderStats {
  provider: QuotaProvider;
  pending: boolean;
  /** Consecutive failed lookups. */
  failures: number;
  /** Last settled lookup, if any: whether it produced a value, how long ago it started, when the next may start. */
  ok?: boolean;
  ageMs?: number;
  retryInMs?: number;
}
export interface QuotaStats { enabled: boolean; requests: number; failures: number; providers: QuotaProviderStats[] }

export function validResetTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function isQuotaFresh(checkedAt: number | undefined, now: number): boolean {
  return typeof checkedAt === "number" && Number.isFinite(checkedAt) && checkedAt <= now && checkedAt + QUOTA_TTL_MS > now;
}

function windowValue(value: unknown): QuotaWindow | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.used !== "number" || !Number.isFinite(item.used) || item.used < 0 || item.used > 100) return undefined;
  const resetsAt = validResetTime(item.resetsAt);
  return { used: item.used, ...(resetsAt !== undefined ? { resetsAt } : {}) };
}

export function normalizeQuota(value: unknown): Quota | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const object = value as Record<string, unknown>;
  const fiveHour = windowValue(object.fiveHour);
  const week = windowValue(object.week);
  return fiveHour || week ? { ...(fiveHour ? { fiveHour } : {}), ...(week ? { week } : {}) } : undefined;
}

function parseQuota(value: unknown): Quota | undefined {
  return normalizeQuota(value);
}

/** True when a window's reset time has passed, so the snapshot no longer describes the provider's current limits. */
export function quotaWindowReset(quota: Quota | undefined, now: number): boolean {
  return [quota?.fiveHour, quota?.week].some(window => {
    const reset = validResetTime(window?.resetsAt);
    return reset !== undefined && reset <= now;
  });
}
/**
 * The snapshot without windows that already reset; undefined when nothing known remains.
 * When `checkedAt` is supplied and the snapshot TTL has expired, windows lacking a confirmed
 * future `resetsAt` are also dropped so stale reset-less snapshots are not presented as current.
 */
export function activeQuota(quota: Quota | undefined, now: number, checkedAt?: number): Quota | undefined {
  const normalized = normalizeQuota(quota);
  if (!normalized) return undefined;
  const fresh = checkedAt === undefined ? true : isQuotaFresh(checkedAt, now);
  const active: Quota = {};
  for (const key of ["fiveHour", "week"] as const) {
    const window = normalized[key];
    if (!window) continue;
    const reset = validResetTime(window.resetsAt);
    if (reset !== undefined && reset <= now) continue;
    if (reset === undefined && !fresh) continue;
    active[key] = reset !== undefined ? { used: window.used, resetsAt: reset } : { used: window.used };
  }
  if (!active.fiveHour && !active.week) return undefined;
  return active;
}

/** True when a snapshot has a 100%-used window with no confirmed future reset time and its TTL expired. */
export function hasStaleExhaustedWindow(quota: Quota | undefined, checkedAt: number | undefined, now: number): boolean {
  if (isQuotaFresh(checkedAt, now)) return false;
  const normalized = normalizeQuota(quota);
  if (!normalized) return false;
  return [normalized.fiveHour, normalized.week].some(window =>
    window !== undefined && window.used >= 100 && validResetTime(window.resetsAt) === undefined);
}

const publishedCache = new Map<string, { raw: string; expiresAt?: number; value?: Quota }>();

/** Public statuses are authoritative only when valid and fresh. No arbitrary status prose is parsed. */
export function publishedQuota(statuses: ReadonlyMap<string, string>, provider: string, now: number): Quota | undefined {
  const raw = statuses.get(QUOTA_PREFIX + provider);
  if (typeof raw !== "string" || raw.length > 2048) return undefined;
  const cached = publishedCache.get(provider);
  if (cached?.raw === raw) {
    const { expiresAt, value } = cached;
    if (value && expiresAt != null && expiresAt > now && expiresAt <= now + QUOTA_TTL_MS) return activeQuota(value, now);
    return undefined;
  }
  try {
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== "object") { publishedCache.set(provider, { raw }); return undefined; }
    const obj = data as Record<string, unknown>;
    const expiresAt = obj.expiresAt;
    const value = parseQuota(obj);
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || !value) { publishedCache.set(provider, { raw }); return undefined; }
    publishedCache.set(provider, { raw, expiresAt, value });
    if (expiresAt > now && expiresAt <= now + QUOTA_TTL_MS) return activeQuota(value, now);
    return undefined;
  } catch { publishedCache.set(provider, { raw }); return undefined; }
}

/** The expiry of a validated published value, for scheduling the next lookup. */
export function publishedQuotaExpiry(statuses: ReadonlyMap<string, string>, provider: string, now: number): number | undefined {
  if (!publishedQuota(statuses, provider, now)) return undefined;
  return publishedCache.get(provider)?.expiresAt;
}

function codexAccountId(token: string): string | undefined {
  try {
    const payload = token.split(".")[1];
    if (!payload) return undefined;
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object") return undefined;
    const auth = (claims as Record<string, unknown>)["https://api.openai.com/auth"];
    const id = auth && typeof auth === "object" ? (auth as Record<string, unknown>).chatgpt_account_id : undefined;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch { return undefined; }
}

/**
 * Never persist credentials; resolve through Pi's public model registry only on explicit opt-in.
 * Resolves undefined only when cancelled; every other miss throws a short, user-facing reason.
 */
export async function fetchQuota(provider: QuotaProvider, resolveAuth: (provider: string) => Promise<{ auth: { apiKey?: string }; source?: string } | undefined>, signal: AbortSignal): Promise<Quota | undefined> {
  const resolved = await resolveAuth(provider);
  if (signal.aborted) return undefined;
  if (!resolved?.source?.toLowerCase().includes("oauth") || !resolved.auth.apiKey) throw new Error("needs a subscription login (/login), not an API key");
  const token = resolved.auth.apiKey;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  let url: string;
  if (provider === "openai-codex") {
    const id = codexAccountId(token);
    if (!id) throw new Error("login token has no ChatGPT account id");
    headers["ChatGPT-Account-Id"] = id;
    url = "https://chatgpt.com/backend-api/wham/usage";
  } else {
    headers["anthropic-beta"] = "oauth-2025-04-20";
    url = "https://api.anthropic.com/api/oauth/usage";
  }
  let response: Response;
  try {
    response = await fetch(url, { method: "GET", headers, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  } catch (error) {
    if (signal.aborted) return undefined;
    throw new Error(error instanceof Error && error.name === "TimeoutError" ? "request timed out" : "request failed: " + String(error instanceof Error ? error.message : error));
  }
  // The Anthropic usage endpoint is shared with Claude Code and rate-limits aggressively.
  if (!response.ok) throw new Error(response.status === 429 ? "rate limited by the provider (HTTP 429)" : `HTTP ${response.status}`);
  const data: unknown = await response.json().catch(() => undefined);
  if (!data || typeof data !== "object") throw new Error("unreadable usage response");
  const body = data as Record<string, unknown>;
  let quota: Quota | undefined;
  if (provider === "openai-codex") {
    const rate = body.rate_limit && typeof body.rate_limit === "object" ? body.rate_limit as Record<string, unknown> : {};
    const parse = (window: unknown): QuotaWindow | undefined => {
      if (!window || typeof window !== "object") return undefined;
      const item = window as Record<string, unknown>;
      return windowValue({ used: item.used_percent, resetsAt: typeof item.reset_at === "number" ? item.reset_at * 1000 : undefined });
    };
    // Window slots are not fixed: Plus accounts get a single weekly `primary_window` and a null
    // secondary. Classify by `limit_window_seconds` (≤ 1 day is the short window), falling back
    // to position only when the duration is absent.
    const windows: Quota = {};
    for (const [window, fallback] of [[rate.primary_window, "fiveHour"], [rate.secondary_window, "week"]] as const) {
      const value = parse(window);
      if (!value) continue;
      const seconds = (window as Record<string, unknown>).limit_window_seconds;
      const slot = typeof seconds === "number" && seconds > 0 ? (seconds <= 24 * 60 * 60 ? "fiveHour" : "week") : fallback;
      if (!windows[slot]) windows[slot] = value;
    }
    quota = parseQuota(windows);
  } else {
    // `utilization` is already a percentage (7.0 means 7%), not a fraction.
    const parse = (window: unknown): QuotaWindow | undefined => {
      if (!window || typeof window !== "object") return undefined;
      const item = window as Record<string, unknown>;
      const resetsAt = typeof item.resets_at === "string" ? Date.parse(item.resets_at) : undefined;
      return windowValue({ used: item.utilization, resetsAt });
    };
    quota = parseQuota({ fiveHour: parse(body.five_hour), week: parse(body.seven_day) });
  }
  if (!quota) throw new Error("no plan limits in the usage response");
  return quota;
}

/**
 * One in-flight request per provider; failures are negative-cached with exponential backoff;
 * expired values are never shown. Reads never start IO: renders call `get` on every frame, and
 * lookups start only from `refresh` at session boundaries.
 */
export class QuotaCache {
  private entries = new Map<QuotaProvider, { value?: Quota; error?: string; requestedAt: number; expiresAt: number; failures: number }>();
  private pending = new Map<QuotaProvider, AbortController>();
  private listeners = new Map<QuotaProvider, Set<() => void>>();
  private requests = 0;
  private failures = 0;
  enabled = false;
  private readonly fetcher: (provider: QuotaProvider, signal: AbortSignal) => Promise<Quota | undefined>;
  private readonly changed: () => void;
  constructor(fetcher: (provider: QuotaProvider, signal: AbortSignal) => Promise<Quota | undefined>, changed: () => void) {
    this.fetcher = fetcher;
    this.changed = changed;
  }
  get(provider: string | undefined, statuses: ReadonlyMap<string, string>, now: number): Quota | undefined {
    if (provider !== "openai-codex" && provider !== "anthropic") return undefined;
    const published = publishedQuota(statuses, provider, now);
    if (published) return published;
    if (!this.enabled) return undefined;
    const cached = this.entries.get(provider);
    return cached && cached.expiresAt > now ? cached.value : undefined;
  }
  /** Why the last lookup failed and when the next may start; undefined while pending, fresh, or never tried. */
  failure(provider: string | undefined, now: number): { error: string; retryInMs: number } | undefined {
    if (provider !== "openai-codex" && provider !== "anthropic" || !this.enabled || this.pending.has(provider)) return undefined;
    const cached = this.entries.get(provider);
    return cached?.error !== undefined && cached.expiresAt > now ? { error: cached.error, retryInMs: cached.expiresAt - now } : undefined;
  }
  /** Start one background lookup when nothing fresh is cached and no retry delay is pending; true if it started. */
  refresh(provider: string | undefined, statuses: ReadonlyMap<string, string>, now: number, onChange?: () => void): boolean {
    if (provider !== "openai-codex" && provider !== "anthropic" || !this.enabled) return false;
    if (publishedQuota(statuses, provider, now)) {
      // A publisher is authoritative; an authenticated fallback would only duplicate it.
      this.pending.get(provider)?.abort();
      this.pending.delete(provider);
      this.listeners.delete(provider);
      return false;
    }
    const cached = this.entries.get(provider);
    if (cached && cached.expiresAt > now) return false;
    if (onChange) {
      const listeners = this.listeners.get(provider) ?? new Set<() => void>();
      listeners.add(onChange);
      this.listeners.set(provider, listeners);
    }
    if (this.pending.has(provider)) return false;
    const controller = new AbortController();
    this.pending.set(provider, controller);
    this.requests++;
    // A microtask keeps IO outside the caller's synchronous event handler.
    queueMicrotask(() => {
      if (controller.signal.aborted) {
        if (this.pending.get(provider) === controller) this.pending.delete(provider);
        return;
      }
      // A rejected lookup backs off instead of retrying at once; its reason is kept for the usage panel.
      void this.fetcher(provider, controller.signal).then(
        (value) => ({ value, error: value ? undefined : "no usage returned" }),
        (error: unknown) => ({ value: undefined, error: error instanceof Error ? error.message : String(error) })
      ).then(({ value, error }) => {
        if (controller.signal.aborted) return;
        const failures = value ? 0 : (this.entries.get(provider)?.failures ?? 0) + 1;
        if (!value) this.failures++;
        const ttl = value ? QUOTA_TTL_MS : Math.min(QUOTA_MAX_BACKOFF_MS, QUOTA_TTL_MS * 2 ** (failures - 1));
        this.entries.set(provider, { ...(value ? { value } : { error: error ?? "no usage returned" }), requestedAt: now, expiresAt: now + ttl, failures });
        // Clear pending first so observers can read a failed lookup immediately.
        if (this.pending.get(provider) === controller) this.pending.delete(provider);
        const listeners = this.listeners.get(provider);
        this.listeners.delete(provider);
        this.changed();
        for (const listener of listeners ?? []) listener();
      }).finally(() => {
        if (this.pending.get(provider) === controller) this.pending.delete(provider);
      });
    });
    return true;
  }
  /** Diagnostics: per-provider cache age and retry delay, computed on demand. */
  stats(now = Date.now()): QuotaStats {
    const providers = new Set<QuotaProvider>([...this.entries.keys(), ...this.pending.keys()]);
    return { enabled: this.enabled, requests: this.requests, failures: this.failures, providers: [...providers].map((provider) => {
      const entry = this.entries.get(provider);
      return { provider, pending: this.pending.has(provider), failures: entry?.failures ?? 0,
        ...(entry ? { ok: entry.value !== undefined, ageMs: now - entry.requestedAt, retryInMs: Math.max(0, entry.expiresAt - now) } : {}) };
    }) };
  }
  stop(): void { for (const controller of this.pending.values()) controller.abort(); this.pending.clear(); this.listeners.clear(); this.entries.clear(); }
}
