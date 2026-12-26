import type { AuthInteraction, Provider } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Binding } from "./account-continuity.ts";
import { AccountStore, type AccountDefinition } from "./account-store.ts";
import { AccountRouter, type AccountRouteStatus } from "./account-router.ts";
import { activeQuota, isQuotaFresh, QUOTA_PREFIX, QUOTA_TTL_MS } from "./quota.ts";
import { promptChoice, promptText } from "./dialogs.ts";
import { showDeviceCodeDialog } from "./device-login.ts";
import { cleanText } from "./status.ts";
import { formatLoginLink, openLoginBrowser } from "./login-browser.ts";
import { getCapabilities } from "@earendil-works/pi-tui";
import { ACCOUNT_ROUTING_ENV, ACCOUNT_ROUTING_MODES, isUnsafeRouting, parseAccountRouting, unsafeAccountRouting, withRoutingMode, type AccountRoutingSettings } from "./account-settings.ts";

export type ProviderRoutingKind = "managed" | "blocked" | "off" | "native";
export interface ProviderRoutingInfo {
  kind: ProviderRoutingKind;
  routed: boolean;
  continuityWrapped: boolean;
  reason?: string;
}
export interface AccountsOptions {
  readOnly?: boolean | (() => boolean);
  readOnlyReason?: string;
}

function policyMatches(actual: AccountRoutingSettings, expected: AccountRoutingSettings): boolean {
  if (actual.mode !== expected.mode || actual.invalid !== expected.invalid) return false;
  if (actual.accounts.length !== expected.accounts.length) return false;
  for (let index = 0; index < actual.accounts.length; index++) {
    if (actual.accounts[index] !== expected.accounts[index]) return false;
  }
  const actualPins = Object.entries(actual.pinned ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const expectedPins = Object.entries(expected.pinned ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (actualPins.length !== expectedPins.length) return false;
  for (let index = 0; index < actualPins.length; index++) {
    if (actualPins[index]![0] !== expectedPins[index]![0] || actualPins[index]![1] !== expectedPins[index]![1]) return false;
  }
  return true;
}

function formatQuotaSummary(account: AccountRouteStatus, now: number): string {
  if (account.quotaState === "health-error") return `health error (${account.healthError ?? "unreadable"}; run /jar accounts repair ${account.name})`;
  if ((account.blockedUntil ?? 0) > now) return `cooldown until ${new Date(account.blockedUntil!).toISOString()}`;
  if (account.quotaState === "exhausted") {
    return account.resetsAt
      ? `0% remaining (resets ${new Date(account.resetsAt).toISOString()})`
      : "0% remaining (reset time unknown)";
  }
  if (account.quotaState === "stale-exhausted") {
    return account.warning ? "stale quota (0% last seen, reset unknown; lookup failed)" : "stale quota (0% last seen, reset unknown)";
  }
  if (account.remaining !== undefined) {
    return `${account.quotaStale ? "stale " : ""}${account.remaining}% remaining`;
  }
  if (account.quotaState === "lookup-failed") return "quota lookup failed";
  if (account.quotaState === "stale") return "quota stale";
  return "quota unknown";
}

/** Parent settings are captured at each child launch; no secrets travel in the environment. */
export function inheritedAccountRouting(): AccountRoutingSettings | undefined {
  const value = process.env[ACCOUNT_ROUTING_ENV];
  if (!value) return undefined;
  // A child that cannot read its parent's policy must refuse requests, not start unrouted on Pi's own login.
  try { return parseAccountRouting(JSON.parse(value)); }
  catch { return unsafeAccountRouting("inherited account-routing settings are not valid JSON"); }
}
export class Accounts {
  readonly store: AccountStore;
  readonly router: AccountRouter;
  private originals = new Map<string, Provider>();
  private pi: ExtensionAPI;
  private settings: () => AccountRoutingSettings;
  private update: (settings: AccountRoutingSettings, ctx: ExtensionContext) => void;
  private openBrowser: (url: string) => void;
  private readOnly?: boolean | (() => boolean);
  private readOnlyReason?: string;
  onQuotaChange?: () => void;
  constructor(pi: ExtensionAPI, settings: () => AccountRoutingSettings,
    update: (settings: AccountRoutingSettings, ctx: ExtensionContext) => void, directory = getAgentDir(),
    openBrowser: (url: string) => void = openLoginBrowser, options?: AccountsOptions) {
    this.pi = pi;
    this.settings = settings;
    this.update = update;
    this.openBrowser = openBrowser;
    this.readOnly = options?.readOnly;
    this.readOnlyReason = options?.readOnlyReason;
    this.store = new AccountStore(directory);
    this.router = new AccountRouter(this.store, settings);
  }
  environment(): Record<string, string> { return { [ACCOUNT_ROUTING_ENV]: JSON.stringify(this.settings()) }; }
  policy(): AccountRoutingSettings { return this.settings(); }
  isReadOnlyPolicy(): boolean {
    return typeof this.readOnly === "function" ? this.readOnly() : Boolean(this.readOnly);
  }
  readOnlyPolicyReason(): string | undefined {
    if (!this.isReadOnlyPolicy()) return undefined;
    return this.readOnlyReason ?? "Account routing policy is inherited from the parent session and is read-only in this worker";
  }
  private assertWritablePolicy(): void {
    const reason = this.readOnlyPolicyReason();
    if (reason) throw new Error(reason);
  }
  private applyPolicyUpdate(next: AccountRoutingSettings, ctx: ExtensionContext): void {
    this.assertWritablePolicy();
    this.update(next, ctx);
    if (!policyMatches(this.settings(), next)) {
      throw new Error("Account routing policy is inherited or read-only; the requested change did not take effect");
    }
  }
  /**
   * Single effective routing predicate shared across provider wrappers, footer, quota lookup,
   * /usage, status and account UI. Distinguishes managed routing, fail-closed policy lock,
   * routing off, and native/unmanaged providers (including continuity-only wrappers).
   */
  providerRouting(provider: string | undefined): ProviderRoutingInfo {
    const continuityWrapped = provider !== undefined && this.originals.has(provider);
    if (!provider) return { kind: "native", routed: false, continuityWrapped: false };
    if (this.router.configurationError) {
      return { kind: "blocked", routed: true, continuityWrapped, reason: this.router.configurationError };
    }
    const policy = this.settings();
    if (isUnsafeRouting(policy)) {
      let hasAccounts = true;
      try { hasAccounts = this.store.list().length > 0; } catch { /* fail closed */ }
      if (hasAccounts) return { kind: "blocked", routed: true, continuityWrapped, reason: policy.invalid };
      return { kind: "native", routed: false, continuityWrapped };
    }
    if (policy.mode === "off") {
      return { kind: "off", routed: false, continuityWrapped };
    }
    try {
      const hasProviderAccount = this.store.list().some(account => account.provider === provider);
      if (hasProviderAccount) return { kind: "managed", routed: true, continuityWrapped };
      return { kind: "native", routed: false, continuityWrapped };
    } catch {
      return { kind: "blocked", routed: true, continuityWrapped, reason: "Account configuration is unreadable" };
    }
  }
  routesProvider(provider: string | undefined): boolean {
    return this.providerRouting(provider).routed;
  }
  /** Current session's persisted continuity binding for `providerId`, if any. */
  sessionBinding(providerId: string): Binding | undefined {
    const session = this.store.currentSession?.();
    if (!session) return undefined;
    try { return this.store.continuity.binding(providerId, session.id); }
    catch { return undefined; }
  }
  clearQuotaStatuses(ctx: ExtensionContext, keepProvider?: string): void {
    if (!ctx.hasUI || typeof ctx.ui.setStatus !== "function") return;
    let providers: string[] = [];
    try { providers = [...new Set([...this.originals.keys(), ...this.store.list().map(account => account.provider)])]; }
    catch { providers = [...new Set([...this.originals.keys(), ...ctx.modelRegistry.getAll().map(model => model.provider)])]; }
    for (const provider of providers) {
      if (provider !== keepProvider || !this.routesProvider(provider)) {
        ctx.ui.setStatus(QUOTA_PREFIX + provider, undefined);
      }
    }
  }
  /** Keep footer account marker and quota statuses consistent with the active model and effective routing state. */
  syncModelStatus(ctx: ExtensionContext): void {
    const provider = ctx.model?.provider;
    this.clearQuotaStatuses(ctx, provider);
    if (!ctx.hasUI || typeof ctx.ui.setStatus !== "function") return;
    if (!provider || !this.routesProvider(provider)) {
      ctx.ui.setStatus("pi-jar.account", undefined);
      return;
    }
    const dispatched = this.router.lastDispatchedAccount(provider);
    const bound = this.sessionBinding(provider);
    const policy = this.settings();
    const stillValid = Boolean(dispatched)
      && !isUnsafeRouting(policy)
      && (!bound || bound.account === dispatched)
      && (!policy.accounts.length || policy.accounts.includes(dispatched!))
      && (!policy.pinned?.[provider] || policy.pinned[provider] === dispatched);
    ctx.ui.setStatus("pi-jar.account", stillValid ? `account:${dispatched}` : undefined);
  }
  async refreshQuota(provider?: string): Promise<void> {
    if (this.settings().mode === "off" || isUnsafeRouting(this.settings())) return;
    if (provider !== undefined && !this.routesProvider(provider)) return;
    await this.router.refreshActiveQuota(provider);
  }
  async refreshConfiguredQuota(providerId: string, ctx: ExtensionContext, skipNative = false): Promise<void> {
    const provider = this.originals.get(providerId) ?? ctx.modelRegistry.getProvider(providerId);
    if (!provider) return;
    await this.router.refreshConfiguredQuota(providerId, provider, skipNative);
  }
  /**
   * Credential variables a subagent must not inherit: keys of environment-backed accounts the
   * routing allowlist excludes. Variables also used by an allowed account stay. With routing off
   * or no allowlist nothing is withheld, because the child may need them for Pi's own login.
   */
  withheldEnvironment(): string[] {
    const settings = this.settings();
    if (settings.mode === "off" || !settings.accounts.length) return [];
    let definitions: AccountDefinition[];
    try { definitions = this.store.list(); }
    catch (error) {
      // Launching without knowing which credentials are excluded would expose every key to the child.
      console.error("pi-jar: cannot read account storage to scope subagent credentials", error);
      throw new Error("Cannot safely launch subagent: account storage is unreadable");
    }
    const allowed = new Set(settings.accounts);
    const kept = new Set(definitions.filter(account => allowed.has(account.name)).map(account => account.env));
    const withheld = definitions
      .filter(account => account.auth === "env" && !allowed.has(account.name) && !kept.has(account.env))
      .map(account => account.env!);
    return [...new Set(withheld)];
  }
  sync(ctx: ExtensionContext): void {
    this.store.currentSession = () => {
      const id = ctx.sessionManager?.getSessionId?.();
      if (!id) return undefined;
      return { id, hasHistory: () => ctx.sessionManager.getEntries().some(entry => entry.type === "message" && entry.message.role === "assistant") };
    };
    this.router.onQuotaChange = () => this.onQuotaChange?.();
    this.router.onRoute = (name, provider, health) => {
      if (!ctx.hasUI || typeof ctx.ui.setStatus !== "function") return;
      if (!this.routesProvider(provider)) return;
      if (ctx.model?.provider && ctx.model.provider !== provider) return;
      ctx.ui.setStatus("pi-jar.account", `account:${name}`);
      let status: string | undefined;
      const now = Date.now();
      const quota = activeQuota(health.quota, now, health.checkedAt);
      if (quota && isQuotaFresh(health.checkedAt, now)) {
        status = JSON.stringify({ ...quota, expiresAt: health.checkedAt! + QUOTA_TTL_MS });
      }
      ctx.ui.setStatus(QUOTA_PREFIX + provider, status);
      this.onQuotaChange?.();
    };
    const policy = this.settings();
    if (isUnsafeRouting(policy)) {
      this.blockUnsafePolicy(ctx, policy.invalid!);
      this.syncModelStatus(ctx);
      return;
    }
    if (policy.mode === "off") {
      this.restoreNativeProviders(ctx);
      this.syncModelStatus(ctx);
      return;
    }
    let definitions: AccountDefinition[];
    try { definitions = this.store.list(); }
    catch (error) {
      // Startup event errors must not silently send a prompt using Pi's unrelated primary login.
      this.router.configurationError = "Account configuration is unsafe or malformed; fix storage or turn routing off";
      this.installProviders(ctx, new Set(ctx.modelRegistry.getAll().map(model => model.provider)));
      this.syncModelStatus(ctx);
      throw error;
    }
    this.router.configurationError = undefined;
    const providers = new Set(definitions.map(account => account.provider));
    for (const [id, original] of this.originals) {
      if (providers.has(id) || this.store.continuity.exists()) continue;
      this.pi.registerProvider(original);
      this.originals.delete(id);
    }
    this.installProviders(ctx, this.store.continuity.exists() ? new Set([...providers, ...ctx.modelRegistry.getAll().map(model => model.provider)]) : providers);
    this.syncModelStatus(ctx);
  }
  private restoreNativeProviders(ctx: ExtensionContext): void {
    if (ctx.hasUI && this.originals.size && typeof ctx.ui.setStatus === "function") {
      ctx.ui.setStatus("pi-jar.account", undefined);
      for (const id of this.originals.keys()) ctx.ui.setStatus(QUOTA_PREFIX + id, undefined);
    }
    if (this.store.continuity.exists()) {
      // Native auth remains active; the wrapper makes previously routed history portable.
      this.installProviders(ctx, new Set(ctx.modelRegistry.getAll().map(model => model.provider)));
    } else {
      for (const provider of this.originals.values()) this.pi.registerProvider(provider);
      this.originals.clear();
    }
    this.router.configurationError = undefined;
  }
  /**
   * The configured policy is present but unreadable or malformed. Block every provider so no request
   * silently falls back to Pi's own login. With no accounts configured there is nothing a policy could
   * restrict, so Pi is left alone rather than locked out of its only credentials.
   */
  private blockUnsafePolicy(ctx: ExtensionContext, reason: string): void {
    let hasAccounts = true;
    try { hasAccounts = this.store.list().length > 0; }
    catch { /* unreadable account storage counts as "has accounts": fail closed */ }
    if (!hasAccounts) {
      this.restoreNativeProviders(ctx);
      return;
    }
    this.router.configurationError = `Account routing policy is unsafe (${reason}); requests are blocked so Pi's main login is not used. ` +
      "Reset it with /jar accounts mode off|sticky|round-robin|quota-first";
    this.installProviders(ctx, new Set(ctx.modelRegistry.getAll().map(model => model.provider)));
    if (ctx.hasUI) ctx.ui.notify(this.router.configurationError, "error");
  }
  private requireTrustedPolicy(): AccountRoutingSettings {
    const policy = this.settings();
    if (isUnsafeRouting(policy)) {
      throw new Error(`Account routing policy is unsafe (${policy.invalid}). Reset it first with /jar accounts mode off|sticky|round-robin|quota-first`);
    }
    return policy;
  }
  private installProviders(ctx: ExtensionContext, providers: ReadonlySet<string>): void {
    for (const id of providers) {
      if (this.originals.has(id)) continue;
      const provider = ctx.modelRegistry.getProvider(id);
      if (!provider) continue;
      this.originals.set(id, provider);
      this.pi.registerProvider(this.router.wrap(provider, () => this.routesProvider(id)));
    }
  }
  async ready(ctx: ExtensionContext): Promise<void> {
    // Discover native Pi OAuth before provider routing is installed, including while routing is off.
    // Recheck on account manager open so a recent native /login is detected without a restart.
    try {
      await this.store.discoverNativeAccounts(id => Boolean(ctx.modelRegistry.getProvider(id)?.auth.oauth));
    } catch (error) {
      const policy = this.settings();
      if (policy.mode === "off" && !isUnsafeRouting(policy)) {
        this.restoreNativeProviders(ctx);
      } else {
        // Pi continues after a session-start error, so discovery must never leave
        // its primary credentials available when account routing is enforced.
        this.router.configurationError = "Native account discovery failed; account routing is blocked until the error is fixed";
        this.installProviders(ctx, new Set(ctx.modelRegistry.getAll().map(model => model.provider)));
      }
      throw error;
    }
    this.sync(ctx);
    if (this.settings().mode === "off" || !this.originals.size) return;
    const managed = [...this.originals.keys()].filter(id => this.routesProvider(id));
    if (!managed.length) return;
    // Publish account-backed availability before default/profile role activation; no catalog IO.
    await ctx.modelRegistry.refresh({ providers: managed, allowNetwork: false });
  }
  private interaction(ctx: ExtensionContext, controller: AbortController, preferDeviceCode = false): AuthInteraction & { dispose(): void } {
    let closeDeviceCode: (() => void) | undefined;
    const interaction: AuthInteraction & { dispose(): void } = {
      signal: controller.signal,
      dispose() { closeDeviceCode?.(); closeDeviceCode = undefined; },
      prompt: async prompt => {
        prompt.signal?.throwIfAborted();
        if (prompt.type === "secret") throw new Error("Use an environment-backed account for API keys");
        let value: string | undefined;
        if (prompt.type === "select") {
          // The provider owns the available login methods. In headless/SSH terminals,
          // prefer its native device-code flow instead of a localhost browser callback.
          if (preferDeviceCode) {
            const device = prompt.options.find(option => option.id === "device_code");
            if (!device) throw new Error("This provider does not offer a native device-code login");
            value = device.id;
          } else {
            const labels = prompt.options.map(option => option.label);
            const selected = await ctx.ui.select(prompt.message, labels);
            value = prompt.options.find(option => option.label === selected)?.id;
          }
        } else if (prompt.type === "manual_code") {
          // Unlike ctx.ui.input(), this popup can close itself when Pi's local OAuth
          // callback wins the race. The native provider parses the pasted redirect URL.
          value = await promptText(ctx, "Complete provider sign-in", prompt.message, "", prompt.signal);
        } else value = await ctx.ui.input(prompt.message, prompt.placeholder);
        prompt.signal?.throwIfAborted();
        if (value === undefined) throw new Error("Account login cancelled");
        return value;
      },
      notify: event => {
        if (event.type === "auth_url") {
          const linked = getCapabilities().hyperlinks;
          const link = formatLoginLink(event.url, "Open provider login", linked);
          const hint = linked ? (process.platform === "darwin" ? "Cmd+click the link to open it." : "Ctrl+click the link to open it.")
            : "Copy the URL above into your browser.";
          ctx.ui.notify(`Sign in: ${link}\n${hint}\n${event.instructions ?? "If the callback is unreachable (SSH/container), paste the redirected URL when prompted."}`, "info");
          this.openBrowser(event.url);
        }
        else if (event.type === "device_code") {
          closeDeviceCode?.();
          closeDeviceCode = showDeviceCodeDialog(ctx, event.verificationUri, event.userCode,
            this.openBrowser, () => controller.abort(), controller.signal, {
              openBrowser: event.openBrowserOnConfirm,
              copyCode: event.copyCodeOnConfirm,
            });
          ctx.ui.notify("Device login is waiting for approval. Use the sign-in dialog to open the page, copy the code, or cancel.", "info");
        }
        else if (event.type === "info" || event.type === "progress") ctx.ui.notify(event.message, "info");
      }
    };
    return interaction;
  }
  private validateTargetAccount(providerId: string, name: string, policy: AccountRoutingSettings): AccountDefinition {
    const account = this.store.list().find(item => item.name === name);
    if (!account || account.provider !== providerId) {
      throw new Error(`Account ${name} is not configured for provider ${providerId}`);
    }
    if (!this.store.hasCredentials(account)) {
      throw new Error(`Account ${name} has no available credentials. Sign in again or restore its environment variable first`);
    }
    if (policy.accounts.length && !policy.accounts.includes(name)) {
      throw new Error(`Account ${name} is excluded by this profile's allowlist`);
    }
    const health = this.store.readHealth(name);
    if (!health.ok) {
      throw new Error(`Account ${name} has an unreadable health cache (${health.error}); repair it with /jar accounts repair ${name} first`);
    }
    return account;
  }
  private buildPinPolicy(current: AccountRoutingSettings, providerId: string, name: string | undefined): AccountRoutingSettings {
    const nextPinned = { ...current.pinned };
    if (name) nextPinned[providerId] = name;
    else delete nextPinned[providerId];
    const { pinned: _previous, ...rest } = current;
    // Explicitly pinning an account turns routing on. Unpinning / choosing
    // Automatic while routing is off must preserve native Pi authentication.
    const active = { ...rest, mode: name && rest.mode === "off" ? "sticky" as const : rest.mode };
    return Object.keys(nextPinned).length ? { ...active, pinned: nextPinned } : active;
  }
  /**
   * Pin a named account for future routing on one provider, or clear the pin to restore automatic
   * initial selection. Refuses to silently create a pin that conflicts with the current session's
   * persisted binding (unless explicitly invoked for a fresh session).
   */
  pin(providerId: string, name: string | undefined, ctx: ExtensionContext, options?: { allowConflict?: boolean }): void {
    this.assertWritablePolicy();
    const current = this.requireTrustedPolicy();
    if (name) {
      this.validateTargetAccount(providerId, name, current);
    } else if (!this.store.list().some(account => account.provider === providerId)) {
      throw new Error(`No configured accounts for ${providerId}`);
    }
    const bound = this.sessionBinding(providerId);
    if (name && bound && bound.account !== name && !options?.allowConflict) {
      throw new Error(
        `Current session is bound to ${providerId}/${bound.account}; pinning ${providerId}/${name} would conflict with this session's binding. ` +
        `Use /jar accounts handoff ${providerId} ${name} (fresh private session), /jar accounts handoff ${providerId} ${name} portable (continue with portable history), or /jar accounts to transition interactively.`
      );
    }
    if (!name && current.mode === "off" && !current.pinned?.[providerId]) {
      ctx.ui.notify(`Routing is off (${providerId} uses native Pi auth). Choose a routing strategy with /jar accounts mode sticky|round-robin|quota-first to enable automatic account selection.`, "info");
      return;
    }
    const next = this.buildPinPolicy(current, providerId, name);
    this.applyPolicyUpdate(next, ctx);
    this.syncModelStatus(ctx);
    let notice: string;
    if (name) {
      const sessionNote = bound
        ? ` Matches current session binding (${bound.provider}/${bound.account}).`
        : ` Current session is unbound; the next ${providerId} request will select ${name}.`;
      notice = `Default pin for ${providerId} set to ${name}.${sessionNote}`;
    } else if (current.mode === "off") {
      notice = `Cleared saved default pin for ${providerId}; routing remains off (native Pi auth).`;
    } else {
      notice = `Automatic account selection restored for ${providerId} (${current.mode} for new sessions).` +
        (bound ? ` Current session stays bound to ${bound.provider}/${bound.account}.` : "");
    }
    ctx.ui.notify(notice, "info");
  }

  /**
   * Explicitly transition an idle bound session to another account of the same provider with
   * user-approved portable history (stripping foreign reasoning/signatures/response IDs and
   * isolating wire identity). Uses a cross-process CAS revision fence.
   */
  async transitionSession(providerId: string, name: string, ctx: ExtensionContext): Promise<"transitioned" | "pinned" | "cancelled"> {
    this.assertWritablePolicy();
    const policy = this.requireTrustedPolicy();
    this.validateTargetAccount(providerId, name, policy);
    const session = this.store.currentSession?.();
    const bound = session ? this.store.continuity.binding(providerId, session.id) : undefined;
    if (!bound || bound.account === name) {
      this.pin(providerId, name, ctx);
      return "pinned";
    }
    if (!ctx.isIdle?.() || this.router.hasInFlightSession(session!.id)) {
      throw new Error("Wait until the current model request finishes before transitioning accounts");
    }
    if (!ctx.hasUI || typeof ctx.ui.confirm !== "function") {
      throw new Error("Portable account transition requires an idle interactive session");
    }
    const approved = await ctx.ui.confirm(
      `Continue session on ${providerId}/${name}?`,
      `This session is currently bound to ${providerId}/${bound.account}. Continuing on ${providerId}/${name} will send ordinary conversation text and completed tool results to ${name} (which may belong to a different workspace or organization). Foreign reasoning, signatures, response IDs and wire cache state will be stripped/isolated; the original saved transcript stays intact. Provider rate limits and quotas still apply.`
    );
    if (!approved) return "cancelled";

    // Re-validate after confirmation in case the session became busy or policy/allowlist changed.
    if (!ctx.isIdle?.() || this.router.hasInFlightSession(session!.id)) {
      throw new Error("Session became busy during confirmation; account binding was not changed");
    }
    this.assertWritablePolicy();
    const freshPolicy = this.requireTrustedPolicy();
    this.validateTargetAccount(providerId, name, freshPolicy);

    const transitioned = this.store.continuity.transition(providerId, session!.id, bound.account, name, bound.revision);
    try {
      const next = this.buildPinPolicy(freshPolicy, providerId, name);
      this.applyPolicyUpdate(next, ctx);
    } catch (error) {
      // Roll back the binding transition if updating the policy failed so binding and policy stay consistent.
      try { this.store.continuity.transition(providerId, session!.id, name, bound.account, transitioned.revision); }
      catch { /* best-effort rollback */ }
      throw error;
    }
    if (ctx.hasUI && typeof ctx.ui.setStatus === "function") {
      ctx.ui.setStatus("pi-jar.account", undefined);
      ctx.ui.setStatus(QUOTA_PREFIX + providerId, undefined);
    }
    ctx.ui.notify(
      `Transitioned this session from ${providerId}/${bound.account} to ${providerId}/${name} (portable history; foreign reasoning/signatures will be stripped on the next request). Default pin for ${providerId} set to ${name}.`,
      "info"
    );
    return "transitioned";
  }

  /** Explicitly start a blank native session pinned to an eligible account without transferring history. */
  async handoffFresh(providerId: string, name: string, ctx: ExtensionContext): Promise<"started" | "cancelled"> {
    this.assertWritablePolicy();
    const policy = this.requireTrustedPolicy();
    const selected = this.store.list().find(a => a.provider === providerId && a.name === name);
    if (!selected || !this.store.hasCredentials(selected) || (policy.accounts.length && !policy.accounts.includes(name))) {
      throw new Error("Handoff account is unavailable or excluded by the current profile");
    }
    const health = this.store.readHealth(name);
    if (!health.ok) {
      throw new Error(`Handoff account ${name} has an unreadable health cache (${health.error}); run /jar accounts repair ${name} first`);
    }
    if (!ctx.isIdle?.() || !ctx.hasUI || !("newSession" in ctx) || typeof ctx.newSession !== "function") {
      throw new Error("Account handoff requires an idle interactive command session");
    }
    const approved = await ctx.ui.confirm(
      "Start a fresh account session?",
      `This will create a blank session and pin ${providerId} to ${name}. No prior messages, tool results, or reasoning will be transferred. The original session stays saved.`
    );
    if (!approved) return "cancelled";
    const commandContext = ctx as ExtensionCommandContext;
    const result = await commandContext.newSession({
      withSession: fresh => {
        this.pin(providerId, name, fresh, { allowConflict: true });
        return Promise.resolve();
      }
    });
    return result.cancelled ? "cancelled" : "started";
  }

  /**
   * Guided account switch for interactive UI and CLI. When the current session is already bound to a
   * different account of this provider, offers an explicit idle choice: stay, portable history
   * transition, or fresh private session — never creating a silent conflicting pin.
   */
  async switchAccount(providerId: string, name: string | undefined, ctx: ExtensionContext): Promise<void> {
    if (!name) {
      this.pin(providerId, undefined, ctx);
      return;
    }
    this.assertWritablePolicy();
    const policy = this.requireTrustedPolicy();
    this.validateTargetAccount(providerId, name, policy);
    const session = this.store.currentSession?.();
    const bound = session ? this.store.continuity.binding(providerId, session.id) : undefined;
    if (!bound || bound.account === name) {
      this.pin(providerId, name, ctx);
      return;
    }
    if (!ctx.isIdle?.() || this.router.hasInFlightSession(session!.id)) {
      throw new Error("Wait until the current model request finishes before switching accounts");
    }
    if (!ctx.hasUI || ctx.mode !== "tui") {
      this.pin(providerId, name, ctx);
      return;
    }
    const canStartFresh = "newSession" in ctx && typeof ctx.newSession === "function";
    const choices = [
      `Stay on ${bound.account} (cancel — no changes)`,
      `Continue this session on ${name} (portable history handoff)`,
      canStartFresh
        ? `Start a fresh private session on ${name} (blank context)`
        : `Stage /jar accounts handoff ${providerId} ${name} (fresh private session)`
    ];
    const choice = await promptChoice(
      ctx,
      `Switch ${providerId} session account: ${bound.account} → ${name}`,
      `This session is bound to ${providerId}/${bound.account}. Choose how to switch to ${name}; nothing changes unless you confirm.`,
      choices,
      0
    );
    if (choice === undefined || choice === 0) return;
    if (choice === 1) {
      await this.transitionSession(providerId, name, ctx);
      return;
    }
    if (canStartFresh) {
      await this.handoffFresh(providerId, name, ctx);
      return;
    }
    ctx.ui.setEditorText?.(`/jar accounts handoff ${providerId} ${name}`);
    ctx.ui.notify(`Run /jar accounts handoff ${providerId} ${name} to open a fresh private session on ${name}.`, "info");
  }

  /** Repair a corrupt per-account health cache without deleting credentials or continuity files. */
  repairHealth(name: string, ctx: ExtensionContext): void {
    if (ctx.isIdle && !ctx.isIdle()) throw new Error("Wait until the current model request finishes before repairing account health");
    this.store.repairHealth(name);
    this.router.invalidate(name);
    ctx.ui.notify(`Repaired health cache for ${name}. Credentials and session continuity files were preserved.`, "info");
  }

  /** Sign out without touching another provider or Pi's primary credentials. */
  async logout(name: string, ctx: ExtensionContext): Promise<void> {
    this.assertWritablePolicy();
    if (!ctx.isIdle()) throw new Error("Finish the current model request before signing out");
    // Stop old background quota probes before touching credential/health files.
    this.router.invalidate(name);
    await this.store.logout(name);
    const current = this.settings();
    const pins = Object.fromEntries(Object.entries(current.pinned ?? {})
      .filter(([, account]) => account !== name));
    const { pinned: _previous, ...rest } = current;
    this.applyPolicyUpdate(Object.keys(pins).length ? { ...rest, pinned: pins } : rest, ctx);
    await this.ready(ctx);
    ctx.ui.notify(`Signed out ${name} locally. The account label remains available for reconnecting.`, "info");
  }

  /** Remove only the selected account's private storage; never touch Pi's primary login. */
  async remove(name: string, ctx: ExtensionContext): Promise<void> {
    this.assertWritablePolicy();
    if (!ctx.isIdle()) throw new Error("Wait until the current model request finishes before removing an account");
    const current = this.settings();
    // An empty allowlist means ALL accounts, not NONE. Removing its last
    // member must not silently grant access to every other provider account.
    if (current.accounts.length === 1 && current.accounts[0] === name) {
      throw new Error("Removing the last allowed account would enable other accounts. Choose a different profile allowlist or explicitly 'use all' first");
    }
    // Same order as logout(): stop background quota probes before touching account files.
    this.router.invalidate(name);
    this.store.remove(name);
    const pins = Object.fromEntries(Object.entries(current.pinned ?? {}).filter(([, account]) => account !== name));
    const { pinned: _previous, ...rest } = current;
    this.applyPolicyUpdate(Object.keys(pins).length
      ? { ...rest, accounts: current.accounts.filter(item => item !== name), pinned: pins }
      : { ...rest, accounts: current.accounts.filter(item => item !== name) }, ctx);
    await this.ready(ctx);
    ctx.ui.notify(`Account ${name} removed locally. Revoke its OAuth session at the provider if you also want to revoke access.`, "info");
  }

  async routing(args: string, ctx: ExtensionContext): Promise<void> {
    const choice = args.trim().toLowerCase();
    if (!choice || choice === "status") return this.command("list", ctx);
    let mode = choice;
    if (choice === "on") {
      mode = this.settings().mode;
      if (mode === "off" || isUnsafeRouting(this.settings())) mode = "sticky";
    }
    if (!ACCOUNT_ROUTING_MODES.includes(mode as never)) {
      throw new Error("Usage: /jar routing [on|off|status|sticky|round-robin|quota-first]");
    }
    await this.command(`mode ${mode}`, ctx);
    ctx.ui.notify(`Account routing: ${mode}`, "info");
  }
  /**
   * Re-discovers each account's model catalog so a newly released model becomes routable without a
   * restart. Routing policy, pins and the profile allowlist are not touched.
   */
  async refreshModels(providerId: string | undefined, ctx: ExtensionContext, includeQuota = false): Promise<void> {
    const configured = [...new Set(this.store.list().map(account => account.provider))];
    const providerIds = providerId ? [providerId] : configured;
    if (!providerIds.length) {
      ctx.ui.notify("No accounts configured", "warning");
      return;
    }
    const lines: string[] = [];
    let allOk = true;
    for (const id of providerIds) {
      const provider = this.originals.get(id) ?? ctx.modelRegistry.getProvider(id);
      if (!provider) {
        // An explicit, mistyped provider is an error; in bulk mode an unavailable one must not stop the rest.
        if (providerId) throw new Error(`Unknown provider ${id}`);
        lines.push(`${id}: skipped, provider is not registered in Pi`);
        allOk = false;
        continue;
      }
      allOk = await this.refreshProvider(id, provider, ctx, includeQuota, lines) && allOk;
    }
    ctx.ui.notify(`Refresh\n${lines.join("\n")}`, allOk ? "info" : "warning");
  }
  /** Returns whether every step for this provider succeeded; appends one report line per step. */
  private async refreshProvider(id: string, provider: Provider, ctx: ExtensionContext, includeQuota: boolean, lines: string[]): Promise<boolean> {
    let allOk = await this.refreshSessionRegistry(id, ctx, lines);
    const models = await this.router.refreshModels(id, provider);
    if (!models.length) lines.push(`${id}: no accounts configured`);
    for (const report of models) {
      lines.push(`${report.account} (${id}): models ${report.status}`);
      allOk = allOk && report.ok;
    }
    if (!includeQuota) return allOk;
    for (const report of await this.router.refreshQuotaNow(id, provider)) {
      lines.push(`${report.account} (${id}): quota ${report.status}`);
      allOk = allOk && report.ok;
    }
    return allOk;
  }
  /**
   * Pi selects models from its own session registry, so a model that is not in it can never reach
   * routing. Refresh it through Pi's supported API; this uses Pi's own provider authentication and
   * never another account's credentials.
   */
  private async refreshSessionRegistry(id: string, ctx: ExtensionContext, lines: string[]): Promise<boolean> {
    try {
      const result = await ctx.modelRegistry.refresh({ providers: [id], allowNetwork: true, force: true });
      if (result.errors.has(id)) {
        lines.push(`${id}: Pi model list refresh failed (provider discovery error)`);
        return false;
      }
      if (result.aborted) {
        lines.push(`${id}: Pi model list refresh timed out`);
        return false;
      }
      lines.push(`${id}: Pi model list refreshed`);
      return true;
    } catch {
      lines.push(`${id}: Pi model list refresh failed`);
      return false;
    }
  }
  async command(args: string, ctx: ExtensionContext): Promise<void> {
    const [action, providerId, name, env, ...extra] = args.trim().split(/\s+/);
    if (!action || action === "list") {
      await this.ready(ctx);
      const now = Date.now();
      const policy = this.settings();
      const session = this.store.currentSession?.();
      const rows = this.router.status().map(account => {
        const quota = formatQuotaSummary(account, now);
        const bound = session ? this.sessionBinding(account.provider)?.account === account.name : false;
        const pinned = policy.pinned?.[account.provider] === account.name;
        const excluded = policy.accounts.length > 0 && !policy.accounts.includes(account.name);
        const tags = [
          bound ? "session bound" : "",
          pinned ? "default pin" : "",
          account.lastUsed ? "last used" : "",
          excluded ? "excluded" : ""
        ].filter(Boolean).join(" · ");
        let warning = "";
        if (account.warning && account.quotaState !== "health-error") warning = ` · ${account.warning}`;
        let catalog = "";
        if (account.catalogRefreshedAt !== undefined) {
          catalog = ` · models ${account.catalogStatus ?? "refreshed"} ${new Date(account.catalogRefreshedAt).toISOString()}`;
        }
        return `${account.name}: ${account.provider} · ${quota}${tags ? " · " + tags : ""}${catalog}${warning}`;
      });
      const readOnlyNote = this.isReadOnlyPolicy() ? " (inherited, read-only)" : "";
      const state = isUnsafeRouting(policy)
        ? `BLOCKED, unsafe policy (${policy.invalid})${readOnlyNote}; ${this.isReadOnlyPolicy() ? "cannot be changed in this worker" : "reset with /jar accounts mode off|sticky|round-robin|quota-first"}`
        : `${policy.mode === "off" ? "off (native Pi auth)" : `${policy.mode} (initial selection for new sessions)`}${readOnlyNote}`;
      const pins = Object.entries(policy.pinned ?? {});
      const pinSummary = pins.length ? `Default profile pins: ${pins.map(([p, a]) => `${p}/${a}`).join(", ")}.` : "";
      const boundList = session
        ? [...new Set(this.store.list().map(account => account.provider))]
          .map(provider => this.sessionBinding(provider))
          .filter((binding): binding is Binding => Boolean(binding))
        : [];
      const activeModelProvider = ctx.model?.provider;
      const modelRouting = activeModelProvider ? this.providerRouting(activeModelProvider) : undefined;
      const activeProviderNote = activeModelProvider && modelRouting
        ? `Active provider ${activeModelProvider}: ${modelRouting.kind}${modelRouting.continuityWrapped && !modelRouting.routed ? " (continuity-protected)" : ""}.`
        : "";
      const continuity = boundList.length
        ? `Session affinity: ${boundList.map(b => `${b.provider}/${b.account}`).join(", ")}. Active sessions stay on their bound account (no automatic 429 failover). Use /jar accounts handoff PROVIDER NAME [portable] or /jar accounts to transition.`
        : session?.hasHistory() && policy.mode !== "off"
          ? "Legacy session will continue using portable history; unverified provider replay state is omitted."
          : "New sessions select an eligible account per provider according to the routing strategy.";
      const header = [`Account routing: ${state}`, activeProviderNote, pinSummary, continuity].filter(Boolean).join("\n");
      ctx.ui.notify(`${header}\n${rows.join("\n") || "No accounts configured"}`, "info");
      return;
    }
    if (action === "usage" && !providerId) {
      const rows = this.store.usageReport();
      ctx.ui.notify(rows.length ? rows.join("\n") : "No routed usage observed in this process", "info");
      return;
    }
    if (action === "handoff" && providerId && name && !extra.length && (!env || env === "portable" || env === "fresh")) {
      if (env === "portable") {
        await this.transitionSession(providerId, name, ctx);
        return;
      }
      await this.handoffFresh(providerId, name, ctx);
      return;
    }
    if (action === "repair" && providerId && !name) {
      this.repairHealth(providerId, ctx);
      return;
    }
    if (action === "logout" && providerId && !name) {
      await this.logout(providerId, ctx);
      return;
    }
    // Allow cleanup even when the provider plugin is no longer registered.
    if (action === "remove" && providerId && !name) {
      await this.remove(providerId, ctx);
      return;
    }
    if (action === "recover" && providerId && !name) {
      if (!ctx.isIdle()) throw new Error("Finish active model work before recovering an incomplete reservation");
      this.store.discardEmptyReservation(providerId);
      ctx.ui.notify(`Empty reservation ${providerId} cleared; you can retry login with this label`, "info");
      return;
    }
    if (action === "refresh-models" && !name) {
      await this.refreshModels(providerId, ctx);
      return;
    }
    if (action === "pin" && providerId && name && !env && !extra.length) {
      await this.switchAccount(providerId, name, ctx);
      return;
    }
    if (action === "auto" && providerId && !name) {
      this.pin(providerId, undefined, ctx);
      return;
    }
    if (action === "mode" && ACCOUNT_ROUTING_MODES.includes(providerId as never) && !name) {
      this.applyPolicyUpdate(withRoutingMode(this.settings(), providerId as AccountRoutingSettings["mode"]), ctx);
      await this.ready(ctx);
      return;
    }
    if (action === "use" && providerId && !name) {
      this.assertWritablePolicy();
      let accounts: string[] = [];
      if (providerId !== "all") {
        accounts = providerId.split(",");
        const known = new Set(this.store.list().map(account => account.name));
        if (!accounts.every(account => known.has(account))) throw new Error("Unknown account in profile allowlist");
      }
      const current = this.requireTrustedPolicy();
      // An allowlist should not silently strand a pin on an excluded account.
      const pins = Object.fromEntries(Object.entries(current.pinned ?? {})
        .filter(([, account]) => !accounts.length || accounts.includes(account)));
      const { pinned: _previous, ...rest } = current;
      this.applyPolicyUpdate(Object.keys(pins).length ? { ...rest, accounts, pinned: pins } : { ...rest, accounts }, ctx);
      this.syncModelStatus(ctx);
      return;
    }
    if (!["add", "login", "login-device"].includes(action) || !providerId || !name || extra.length
      || (action === "add" && (!env || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(env))) || (action !== "add" && env)) {
      throw new Error("Usage: /jar accounts [manage|list|usage|handoff PROVIDER NAME [fresh|portable]|repair NAME|logout NAME|remove NAME|recover NAME|mode off/sticky/round-robin/quota-first|use all/name1,name2|pin PROVIDER NAME|auto PROVIDER|add PROVIDER NAME ENV_VAR|login PROVIDER NAME|login-device PROVIDER NAME|refresh-models [PROVIDER]]");
    }
    if (!ctx.isIdle()) throw new Error("Wait for active model work before adding an account");
    const provider = this.originals.get(providerId) ?? ctx.modelRegistry.getProvider(providerId);
    if (!provider) throw new Error("Unknown provider");
    if (action !== "add" && (!ctx.hasUI || ctx.mode !== "tui")) throw new Error("OAuth account login requires an interactive Pi terminal");
    if (action !== "add" && !provider.auth.oauth) throw new Error("This provider has no OAuth login; use an environment-backed account");
    if (action === "add" && !provider.auth.apiKey) throw new Error("This provider does not support API-key accounts");
    if (env && !process.env[env]) throw new Error("Set the account environment variable before adding it");
    const account: AccountDefinition = { version: 1, name, provider: providerId, auth: "oauth" };
    if (action === "add") { account.auth = "env"; account.env = env; }
    const existing = this.store.list().find(item => item.name === name);
    if (existing && (action === "add" || existing.provider !== providerId || existing.auth !== "oauth")) {
      throw new Error("Account name already belongs to another account");
    }
    // The reservation prevents competing processes from claiming this name.
    // On failed first OAuth login, only an entirely empty private directory is
    // automatically released. Any credential/lock/unknown file remains intact.
    if (!existing) this.store.reserve(name);
    if (action !== "add") {
      try {
        const models = await this.store.models(existing ?? account, provider);
        // Use Pi's native OAuth flow, not a second credential implementation.
        const controller = new AbortController();
        const interaction = this.interaction(ctx, controller, action === "login-device");
        try {
          await models.login(providerId, "oauth", interaction,
            { getDeviceId: () => this.store.deviceId() });
        } finally {
          interaction.dispose();
        }
      } catch (error) {
        let recovery = "";
        if (!existing) {
          try {
            this.store.discardEmptyReservation(name);
            recovery = " The empty reservation was cleared; you can retry with the same label.";
          } catch {
            recovery = ` Reservation files were retained for safety; inspect them before using /jar accounts recover ${name} (only empty reservations may be removed).`;
          }
        }
        const reason = cleanText(error instanceof Error ? error.message : String(error), 220);
        throw new Error(`Account login failed (${name}): ${reason}. The main Pi login was not modified.${recovery} If browser authorization fails, retry with /jar accounts login-device ${providerId} ${name}.`);
      }
    }
    if (!existing) this.store.save(account);
    this.router.invalidate(name);
    // Existing OAuth labels can be reconnected to a different subscription.
    // Rotate the on-disk epoch so stale in-flight quota probes cannot revive
    // the previous identity's limits (including probes in other Pi processes).
    if (existing && action !== "add") this.store.resetHealthForCredentialChange(name);
    await this.ready(ctx);
    ctx.ui.notify(`Account ${name} added for ${providerId}. Choose routing in /jar settings → Accounts, or /jar accounts mode sticky`, "info");
  }
}
