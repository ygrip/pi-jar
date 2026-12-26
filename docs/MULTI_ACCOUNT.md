# Multi-account routing (Pi 1.5+)

Route a selected model across accounts **of the same provider** without creating duplicate model IDs, changing role assignments, or using an LLM to choose credentials. Routing is opt-in and defaults to **off**.

## Set up accounts

Open the **OMP-style provider/account hub** with **`/jar accounts`** (also **`/jar settings` → Accounts → Manage accounts**). Built on Pi's native TUI, it lists providers in one pane and accounts, connection status, quotas, cooldowns and pins in the other. Use **↑/↓** to select, **Tab/Shift+Tab** to change panes, **Enter** to open a row, **/** to search, or the **A/S/R/P/Q** shortcuts for add, switch, routing, profile access and quota. On narrow terminals the panes stack; Pi fullscreen supports mouse clicks. You can reconnect, sign out, or remove an account in its details. Accounts from unregistered/removed providers appear as **OFFLINE** groups and can still be removed, without running that provider’s authentication. Search filters account rows by label as well as provider groups. Profile access explicitly distinguishes **All accounts** from selecting **Restrict to** one identity. **`/jar accounts list`** is the noninteractive status view.

`/usage` groups account limits by provider. Account rows and `/usage` show an email when a Codex OAuth access token contains one. Email is decoded locally and is not stored separately. Pi does not provide an email for every credential; other accounts show no email in the hub and `/usage` says it is unavailable.

**Provider isolation:** `openai-codex` accounts form their own pool, independent of `anthropic`, `openai`, or any other provider. Switching a Codex account does not alter Anthropic's routing, models, or roles. Pi-Jar does not change a model/provider to chase another account.

For subscriptions, sign in independently for each account:

```text
/jar accounts login openai-codex work
/jar accounts login openai-codex personal
/jar accounts mode sticky
```

Pi-Jar delegates authentication to **Pi's native `ModelRuntime.login()` and the provider's own OAuth flow**, using the same built-in method selection, authorization URLs, credential persistence and refresh logic as Pi's `/login`. Login opens the default browser automatically on a local desktop, matching Pi's native dialog. On terminals supporting OSC 8, the session displays a short **Open provider login** clickable link instead of the full authorization URL (Cmd+click on macOS, Ctrl+click on supported terminals). Unsupported terminals display the complete, copyable URL for SSH, containers and headless use. Device-code verification URLs follow the same rule.

**Existing native Pi OAuth sessions are auto-linked.** On startup and when opening the accounts hub, Pi-Jar enumerates Pi's stored OAuth provider identities and registers `pi-<provider>` accounts (for example, `pi-openai-codex` and `pi-anthropic`) when the provider supports OAuth. These entries reuse Pi's primary `auth.json` and its native refresh lock, **never a copied access or refresh token**. Routing stays off unless you enable it. A native Pi sign-out makes the linked account disconnected until Pi signs in again. Pi-Jar cannot remove/sign out this primary credential; use Pi's own `/logout`. Additional named OAuth accounts retain their own isolated private credential files. Native API-key/environment configuration is unchanged and is not duplicated as a managed OAuth account.

**Browser login troubleshooting:** For OpenAI Codex, choose **Device code** in Pi's provider login-method prompt, or run `/jar accounts login-device openai-codex work`. Browser OAuth opens automatically on local desktops. Open the verification URL on any browser and enter the displayed code. This avoids the `localhost:1455` callback, which may not reach Pi over SSH, containers or remote development. If using browser login, open the full authorization URL and, if the callback does not reach Pi, paste the **full redirected URL or authorization code** into the manual-code prompt. Pi-Jar now closes that prompt when the native callback succeeds instead of leaving a blocked modal behind. The provider must support device code for `login-device`.

Use the correct browser account/profile for each login. Anthropic and other providers with a native OAuth login also work. Repeating `login PROVIDER NAME` renews an existing OAuth account; it never imports/copies Pi's main login or its refresh token. If a first-time login fails before saving credentials, its empty private reservation is automatically released so the same label can be retried. A directory containing files is **never** deleted implicitly. Use `/jar accounts recover NAME` only for an abandoned **empty** reservation from an interrupted/older login; if files remain, inspect them securely instead of deleting unknown credentials.

For API keys, first supply distinct environment variables through your normal secret manager or shell environment, then reference their **names**, not their values:

```text
/jar accounts add openai work WORK_OPENAI_API_KEY
/jar accounts add openai personal PERSONAL_OPENAI_API_KEY
```

The environment variables must be present in Pi's process. This form is for providers accepting an API key; it is not a replacement for AWS profiles, ADC, or provider-specific endpoint/environment setup. Commands never accept literal keys or execute credential scripts.

## Choose a routing policy

Enable or disable routing directly:

```text
/jar routing on
/jar routing off
/jar routing status
```

To sign out without losing the account label, open `/jar accounts`, choose the provider/account and **Sign out**. Or use `/jar accounts logout NAME`. Reconnecting the same label invokes Pi's native OAuth flow again. To delete the account label and local credentials entirely, choose **Remove local account credentials** and confirm, or use **`/jar accounts remove NAME`** (also works when the provider is no longer registered). Removal rejects unexpected private files or locks and never touches Pi's primary login. Neither action revokes a provider-side session; revoke it at the provider when required.

`on` keeps an already-active policy, or selects sticky when routing was off. `off` restores native authentication in the current session; portable history continues without foreign reasoning. These settings apply to the active profile. To select a particular policy, use `/jar routing quota-first` (also accepts `sticky` and `round-robin`).

Open **`/jar settings` → Pi → Account routing policy**, or use:

```text
/jar accounts mode quota-first
/jar accounts
```

- **off** — normal Pi authentication; no account quota lookups.
- **sticky** — keep the same eligible account, minimizing prompt-cache changes. Recommended default when enabling routing.
- **round-robin** — rotate the initial account for new sessions (or independent stateless requests) in each process.
- **quota-first** — prefer the account with the most remaining quota in its most constrained active window; prefer fewer local in-flight requests when quota ties. Known quota ranks above unknown quota.

**Refreshing models and quota:** Routing first serves a request from the accounts' current catalogs, so a healthy account is never delayed. Only when no account serves the model does Pi Jar re-discover the missed accounts' catalogs together (coalesced, at most every 30 s per account, one timeout in total) before rejecting. Pi selects models from its own session model list, so a model released after startup must also be in that list: the refresh action below refreshes it through Pi's supported API using Pi's own authentication, never another account's credentials. To force a refresh, press **F** in `/jar accounts`, choose **Refresh models and quota now**, or run `/jar accounts refresh-models [PROVIDER]`. The result lists, per step and account, what succeeded, was skipped (unsupported provider, API-key account, signed out) or failed, and warns on any partial failure. Refreshing never changes routing mode, pins or the profile allowlist. A quota snapshot whose reset time has passed is re-probed immediately instead of waiting for its 5-minute TTL. When no account qualifies, the error lists a sanitized reason per account (profile exclusion, pin, missing login, quota, cooldown, model missing, API/type mismatch, discovery failure).

**Switching versus routing:** Open **Switch active account** and select a provider. Choose **Automatic** to use `sticky`, `round-robin`, or `quota-first` selection for **new sessions** across all eligible accounts **of that provider**. Active sessions stay bound to the account selected for that provider (there is no automatic cross-account 429 failover). Choosing an individual account sets the default pin for that provider; if the current session is already bound to a different account of that provider, Pi-Jar does **not** silently create a conflicting pin—instead, while idle, it offers an explicit choice to **stay**, **continue this session with portable history** (stripping foreign reasoning/signatures/response IDs and isolating wire identity after explicit disclosure confirmation), or **start a fresh private session** with blank context. The same actions are available as commands:

```text
/jar accounts pin openai-codex work
/jar accounts auto openai-codex
/jar accounts handoff openai-codex work            # fresh private session (blank context)
/jar accounts handoff openai-codex work portable   # idle portable-history transition
/jar accounts repair work                          # locked repair of corrupt health cache
```

A pin must refer to a configured, authenticated account allowed by the active profile; incompatible pins are removed automatically when an account is excluded, signed out, or deleted. The default is automatic routing, with no pins. Pins are profile-scoped and inherited by subagents as a **read-only** non-secret routing policy (workers cannot mutate parent profile preferences or escape inherited restrictions).

The account status lists remaining subscription quota, shared cooldowns, stale-quota indicators, corrupt health-cache errors, and quota-lookup warnings. The footer identifies the actually dispatched account and uses its fresh quota rather than the main login's limits. `/usage` retains Pi's original token/cost accounting, including the usage fields exposed by Pi; switching accounts does not reset session cost. Use `/jar accounts usage` for per-dispatched-account token and catalog cost estimates observed by this process. The figures are not provider invoices.


### Provider-scoped routing

Pi-Jar never creates shadow providers such as `openai-codex-2` and never rewrites the active provider/model ID. Every account is tied to its exact Pi provider ID. Automatic sticky, round-robin and quota-first selection run **only within that provider's pool** when selecting an initial account for a new/unbound session, with profile allowlist and individual account health applied before selection. A clean HTTP 429 records the existing shared cooldown and returns an explicit error; it never automatically replays or forwards a transcript to a different account. Wait for reset, or explicitly transition while idle / start a fresh session with the intended account. Cross-provider fallback is *only* possible through an explicitly configured model-role fallback, not the account router.

In the hub, selecting a named account pins that provider under the active Pi-Jar profile (or launches the idle transition dialog if the current session is bound to another account of that provider). It does **not** switch the model or affect other providers' account pools. When routing is **off**, the hub shows **Native Pi auth · routing off** instead of automatic selection. Selecting `Automatic selection` clears the pin while keeping any existing session binding intact. Profile restrictions are enforced before pinning, and excluding a pinned account clears its pin. Policies are captured per request, so a UI change never reroutes an already-running response.

## Profiles, roles and subagents

The policy, per-provider pins, and optional account allowlist belong to the active profile:

```text
/jar accounts use work,personal
/jar accounts use all
```

An empty allowlist (`all`) permits all configured accounts. Removing the sole explicitly allowed account is refused even when it is the only configured account; you must explicitly choose **All accounts** or another allowlist first, so future accounts cannot accidentally gain access. A named allowlist applies **across** providers, so don't use it just to switch between two accounts for one provider: use per-provider **Switch / pin** instead. An allowlist never falls back to an excluded account or Pi's main login for a routed provider. Account names are global and unique; credentials are not embedded in profiles or project files.

Keep roles unchanged, for example `/roles set worker openai-codex/gpt-6.1-terra`. Routing happens below model selection, including advisor/commit side calls, compaction, and chat calls from subagents. At every spawn/relaunch, a child inherits the parent's policy and allowlist as a **read-only** effective policy; pi-jar adds no tokens to its environment, and worker switch/mode commands reject without mutating parent profile preferences. Native OAuth refresh locks coordinate credential refresh, and quota/cooldown files are updated under a per-account lock so concurrent processes cannot erase each other's cooldowns. Rotation cursors and in-flight counts are process-local, not a distributed scheduler. A request keeps the policy and allowlist it was dispatched with; changes apply to the next request.

**Trust boundary for subagents.** Subagents run as your user and inherit Pi's process environment. OAuth tokens stay in private files the child reads only through its own routing. For environment-backed accounts, when routing is on with a named allowlist, the variables of excluded accounts are removed from the child's environment (unless an allowed account uses the same variable). All other environment variables, including allowed accounts' keys and Pi's own provider keys, still reach the child. With routing off or no allowlist nothing is removed, because the child may need those variables for Pi's normal login.

Providers without configured accounts continue using normal Pi auth and native quota lookup, even when continuity wrappers are installed to keep previously routed history portable. An explicitly configured **role fallback** can still change models/providers after account routing fails; the account router itself never does so. Image/classifier operations select an eligible account once and preserve their native results; they do not automatically replay failed requests.

## Quotas and retries

For **OpenAI Codex** and **Anthropic OAuth**, built-in usage endpoints provide five-hour/weekly subscription limits. Results are shared privately for five minutes; concurrent lookups within a process coalesce. Routing uses cached quota immediately and refreshes the provider usage endpoint asynchronously, so a delayed quota lookup cannot stall a model request. Opening `/usage` explicitly refreshes configured OAuth account limits only when quota lookup is enabled (`/jar quota on`); it redraws when probes settle. `/jar accounts` never starts network lookups just by opening the hub; choose **Refresh supported OAuth usage now** under Quota & limits to start one deliberately. Two cases wait briefly (at most 500 ms) for initial probes: `quota-first` with no cached quota at all, and an OAuth account whose only exhausted snapshot is stale and lacks a confirmed future reset time. Account runtimes are initialized lazily only when needed, so a broken unused candidate cannot delay or crash healthy dispatches. An account whose credential file or health cache is unreadable/corrupt is isolated per account (reported in `/jar accounts list`, the hub, and routing diagnostics) without blocking other healthy accounts; use `/jar accounts repair NAME` to perform a locked health-cache recovery without touching credentials or continuity files. In-flight quota results are discarded after local invalidation or a persisted OAuth credential-generation change, including changes from other Pi sessions. Quota lookups run at most four at a time per provider (the rest queue), so a large pool cannot burst the usage endpoint. An OAuth account counts as signed in only if its private auth file holds a complete OAuth entry (access, refresh, numeric expiry) for its own provider; sign-out deletes that entry through Pi's credential store under the same file lock a native refresh holds, so a refresh in another Pi process cannot restore a signed-out identity; every new account gets its own credential generation (older accounts receive one on first use), so a label removed and re-created, even for the same provider, discards the previous identity's in-flight quota results and late 429s; a cached runtime is rebuilt when another Pi process re-creates the label with a different provider, auth type or credential generation. Account-specific model availability checks run one at a time in preference order, each limited to 5 seconds: a hung account is skipped (and cooled down for a minute) so healthy accounts behind it are still reached. A 429 cooldown is recorded only if the account's credential generation is unchanged since the request was dispatched. Confirmed exhausted windows (future `resetsAt` or fresh within TTL) exclude an account until reset or refreshed quota shows availability; stale exhausted snapshots without a reset time trigger bounded revalidation and report a distinct actionable status if the usage endpoint is unavailable. Other providers/API-key accounts have **unknown** proactive quota and rely on provider enforcement.

A failed quota lookup retains known limits, reports a warning, and backs off exponentially (starting at 30 seconds up to 30 minutes). Unknown or failed quota lookup does **not** imply unlimited quota and never overrides an explicit provider 429 cooldown or confirmed future reset: the model endpoint remains authoritative. Cached limits and process-local selection cannot guarantee an atomic reservation of provider quota across simultaneous requests.

An explicit HTTP **429** records a shared cooldown honoring `Retry-After` (or 60 seconds), disables nested SDK retries for that attempt, and returns an explicit error instead of automatically replaying or failing over to another account. It never replays cancellation, partial output, authentication failures, server errors, or billed attempts. Wait for the cooldown/reset or explicitly transition/handoff to another eligible account.

Quota probes only cover the provider's published common windows, not every model-specific/organization limit. Those limits remain enforced by the provider. This feature does not bypass account limits, subscription terms, or organization policy.

**Deferred/background responses require routing off** because their handles need persistent account affinity. Existing requests should be completed/cancelled before changing account configuration.

## Credential security

Files live under `~/.pi/agent/pi-jar-accounts/` (or Pi's configured agent directory). Each account has non-secret `account.json`, an OAuth `auth.json` when applicable, and private quota/cooldown metadata. Malformed/unsafe account configuration fails closed while routing is enabled, rather than silently using the main login. Unix directories must be owner-only (`700`) and files owner-only (`600`); symlinks and unsafe ownership/permissions are rejected. On Windows, protect the agent directory with your user ACL; Unix mode checks do not enforce Windows ACLs.

Pi 1.5's public `ModelRuntime` owns credential persistence, cross-process refresh locking, and rotated-token recovery. The router reuses native provider streams, catalogs, request hooks, cancellation, tools, and usage. It does not replace global `fetch`, copy provider implementations, execute custom routing scripts, persist API-key values, or log OAuth secrets. Pi's primary credential contents remain unchanged while routing.

Provider endpoints and non-auth request options still follow your trusted Pi provider configuration. Account routing replaces request credentials; do not put additional credential headers in model configuration. Account files remain sensitive even if their labels and quota values are not secrets. Back them up only to a protected location, and never commit them. Removing local credentials does not revoke a provider's session; revoke access through the provider when retiring an account.

**Anthropic compatibility:** Both Codex and Anthropic use the registered Pi provider's OAuth implementation for browser authorization, token refresh, and model discovery. They use separate provider-scoped routing pools. Linked native Anthropic sessions are detected through Pi's OAuth credential metadata; an Anthropic API key or environment variable is not misclassified as an OAuth subscription.

The design is informed by [pi-multi-pass](https://github.com/hjanuschka/pi-multi-pass), but deliberately omits provider aliases, cross-provider chains, routing scripts and scheduled pools.

## Unsafe or unreadable routing policy

`off` means "use Pi's own login", so it is only the result of a genuinely **absent** policy (a profile or settings file from before account routing, or a fresh install). A policy that is present but cannot be trusted **locks routing** instead: every request is refused with an `unsafe` error and never reaches a provider with Pi's primary credential. This covers a malformed mode, allowlist or pin, a profiles file that cannot be loaded, a legacy settings file that is unreadable, malformed JSON or an unknown version, and an inherited subagent policy that cannot be parsed. The lock is saved with the profile, shown as `BLOCKED` in the hub, settings and `/jar accounts list`, and passed to subagents.

If no accounts are configured there is nothing a policy could restrict, so Pi is left on its own login rather than locked out. `pin` and `use` refuse while the policy is locked. Choosing a mode (`/jar accounts mode off|sticky|round-robin|quota-first`, or the settings row) resets the policy to a clean one, dropping the bad fields (except in a worker with a read-only inherited policy, where the lock remains enforced).

## Session identity continuity

A logical Pi session has independent account affinity for each provider. Using Pi's model picker to switch models or providers, changing the profile's model roles, or setting routing off does not require a new session. Jar migrates prior session-wide bindings lazily for the original provider only. The first eligible account for a new provider remains selected for that provider; quota or a clean 429 **does not** authorize automatic failover to another account.

Legacy saved sessions and messages whose provenance cannot be verified continue with portable history. Jar keeps ordinary assistant text and valid tool-call/result exchanges, strips unknown or incompatible thinking and response/item signatures, and remaps foreign tool IDs together with their matching results on a request-only copy. Incomplete assistant turns and orphan tool results are not replayed, but nothing in the saved transcript is deleted or rewritten. A reasoning-only turn can become empty. When switching back to the original provider and model, proven replay state for the current credential can be reused.

Model or provider selection, the routing profile, and switching routing off explicitly select where ordinary conversation content will be sent, just as in native Pi. They do not authorize sending private provider continuation state to a different identity. Native-only sessions that have not encountered routed history retain ordinary native behavior. Native mode after routed history uses an isolated replay context. Use a fresh session rather than continuing if the ordinary transcript itself must remain private to its previous provider/account.

For a distinct account of an already-bound provider, switch interactively in `/jar accounts` or use `/jar accounts handoff PROVIDER NAME` (fresh blank session) or `/jar accounts handoff PROVIDER NAME portable` (continue the current idle session with portable history after explicit disclosure confirmation). Portable transitions update the session binding under a cross-process locked CAS revision fence without deleting continuity files or forwarding foreign reasoning/signatures/wire state; the saved transcript stays intact. Profile allowlists, pins, or policy changes cannot silently override an existing provider binding.

Identity is derived from actual native dispatch credentials, not last-used labels. Codex OAuth refresh can retain continuity when issuer, principal and workspace claims match within the same local account and credential generation. Other credentials use keyed exact-credential fingerprints; a change in credential, endpoint or generation keeps ordinary context but drops unproven replay state. No inference is made that different account labels share an organization. A private, local keyed digest maps assistant content to its dispatch identity. On supported Pi versions, retired runtimes are disposed after active requests drain. Routed wire cache/continuation IDs are scoped to the logical session, actual identity and model; native requests with routed history receive their own isolation. The visible Pi session ID never changes. Auxiliary requests inherit the parent affinity only for the requested provider; a different provider uses its own selection.

`/jar accounts usage` reports input, output, cache-read, cache-write, catalog-derived estimated cost, local continuity refusals and provider-reported reasoning-removal observations (including organization mismatch) for the current process. Cache-read ratio uses input + cache-read + cache-write, not output tokens. A provider may not report removal diagnostics; no data does not prove none occurred. Observations count every reported removal (the same item may appear on multiple responses); they are not unique lost items, and do not establish cache misses. Zero catalog estimate with nonzero tokens may be unknown. No fabricated server-cache guarantees, no prompt or secret contents in the report. Raw usage and provider accounting are preserved.

### Limits

No automatic cross-account 429 replay, no new credentials or organization headers inferred from stored claims, and no claim of provider cache hits. Legacy sessions can continue on the selected provider with portable context; prior opaque replay data is not imported. Current process usage resets on restart; identity record garbage collection is not yet implemented. A provider may still impose its own restrictions on replay or context length.
