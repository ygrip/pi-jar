import { getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionContext, type Skill } from "@earendil-works/pi-coding-agent";
import { cacheBreakLines } from "./cache-breaks-view.ts";
import { summarizeBreaks, type CacheBreakState } from "./cache-breaks.ts";
import { contextBreakdown, contextLines } from "./context-view.ts";
import { openPanel, type Paint, type PanelTab } from "./panel.ts";
import type { Quota } from "./quota.ts";
import type { AccountQuota } from "./usage-view.ts";
import type { SideUsage } from "./side-model.ts";
import { nativeSideCalls } from "./usage.ts";
import { collectUsage, usageLines } from "./usage-view.ts";
import { sessionBranch } from "./session-branch.ts";
import { auditSession, tokenAuditLines } from "./token-audit.ts";

/** Pi's default compaction reserve, used when its settings cannot be read. */
const DEFAULT_RESERVE = 16_384;

export interface InfoPanelDeps {
  side: SideUsage;
  quota(ctx: ExtensionContext): Quota | undefined;
  accountQuotas?(ctx: ExtensionContext): readonly AccountQuota[];
  quotaFailure(ctx: ExtensionContext): { error: string; retryInMs: number } | undefined;
  quotaEnabled(): boolean;
  routed?(ctx: ExtensionContext): boolean;
  /** Start a limit lookup when nothing fresh is cached: opening `/usage` is an explicit request. */
  refreshQuota(ctx: ExtensionContext, onChange?: () => void): void;
  /** Costly prompt-cache breaks of this session for the Cache tab and `/cache-breaks`; omitted when unavailable. */
  cacheBreaks?(ctx: ExtensionContext): CacheBreakState;
}

function reserveTokens(ctx: ExtensionContext): number {
  try {
    const settings = SettingsManager.create(ctx.cwd, getAgentDir());
    if (!settings.getCompactionEnabled()) return 0;
    return settings.getCompactionReserveTokens(ctx.model ?? undefined);
  } catch (error) {
    ctx.ui.notify("pi-jar: could not read compaction settings, assuming the default buffer: " + String(error), "warning");
    return DEFAULT_RESERVE;
  }
}

/** Context files and skills as the last prompt saw them (captured on before_agent_start). */
export interface PromptParts { contextFiles: readonly { path: string; content: string }[]; skills: readonly Skill[] }

export function contextFor(pi: ExtensionAPI, ctx: ExtensionContext, options?: PromptParts) {
  const usage = ctx.getContextUsage();
  const active = new Set(pi.getActiveTools());
  return contextBreakdown({
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model",
    window: usage?.contextWindow ?? ctx.model?.contextWindow ?? 0,
    reported: usage?.tokens ?? null,
    systemPrompt: ctx.getSystemPrompt(),
    contextFiles: options?.contextFiles ?? [],
    skills: (options?.skills ?? []).filter((skill) => !skill.disableModelInvocation),
    tools: pi.getAllTools().filter((tool) => active.has(tool.name)),
    messages: ctx.sessionManager.buildSessionProjection().messages as never,
    reserve: reserveTokens(ctx)
  });
}

/** `/usage`, `/context` and `/cache-breaks`: one tabbed panel, like Claude's usage and context views. */
export function registerInfoPanels(pi: ExtensionAPI, deps: InfoPanelDeps): { openTokenAudit(ctx: ExtensionContext): Promise<void> } {
  let parts: PromptParts | undefined;
  pi.on("before_agent_start", (event) => {
    parts = { contextFiles: event.systemPromptOptions.contextFiles ?? [], skills: event.systemPromptOptions.skills ?? [] };
  });
  pi.on("session_start", () => { parts = undefined; });
  const tabs = (ctx: ExtensionContext): PanelTab[] => {
    // These panels can scan a large branch/projection. Snapshot each expensive view once per
    // panel open, lazily on first render, so scrolling/resizing does not repeat O(history) work.
    let usage: ReturnType<typeof collectUsage> | undefined;
    let context: ReturnType<typeof contextFor> | undefined;
    let audit: ReturnType<typeof auditSession> | undefined;
    const sideTotals = () => {
      const calls = [...nativeSideCalls(sessionBranch(ctx)), ...deps.side.all()];
      return { calls: calls.length, cost: calls.reduce((sum, call) => sum + call.cost, 0) };
    };
    const breakTotals = (state: CacheBreakState) => {
      const totals = summarizeBreaks(state.breaks);
      return { count: totals.count, rewritten: totals.rewritten, cost: totals.cost };
    };
    return [
      { name: "Usage", render: (width, fg) => {
        usage ??= collectUsage(sessionBranch(ctx) as never, deps.side.all());
        const quota = deps.quota(ctx);
        const quotaFailure = quota ? undefined : deps.quotaFailure(ctx);
        return usageLines({
          stats: usage,
          ...(ctx.model?.provider ? { provider: ctx.model.provider } : {}),
          ...(quota ? { quota } : {}),
          ...(deps.accountQuotas ? { accountQuotas: deps.accountQuotas(ctx) } : {}),
          ...(quotaFailure ? { quotaFailure } : {}),
          quotaEnabled: deps.quotaEnabled(), routed: deps.routed?.(ctx), now: Date.now()
        }, width, fg);
      } },
      { name: "Context", render: (width, fg) => {
        context ??= contextFor(pi, ctx, parts);
        return contextLines(context, width, fg);
      } },
      ...(deps.cacheBreaks ? [{ name: "Cache", render: (width: number, fg: Paint) => cacheBreakLines({ ...deps.cacheBreaks!(ctx), now: Date.now() }, width, fg) }] : []),
      { name: "Audit", render: (width, fg) => {
        audit ??= auditSession({
          entries: sessionBranch(ctx),
          side: sideTotals(),
          ...(deps.cacheBreaks ? { breaks: breakTotals(deps.cacheBreaks(ctx)) } : {})
        });
        return tokenAuditLines(audit, width, fg);
      } }
    ];
  };
  const plain = (_color: string, text: string) => text;
  const open = async (ctx: ExtensionContext, tab: number) => {
    try {
      const pages = tabs(ctx);
      if (ctx.hasUI && ctx.mode === "tui") {
        await openPanel(ctx, pages, tab, onChange => { if (tab === 0) deps.refreshQuota(ctx, onChange); });
      } else {
        if (tab === 0) deps.refreshQuota(ctx);
        ctx.ui.notify(pages[tab]!.render(100, plain).join("\n"), "info");
      }
    } catch (error) { ctx.ui.notify("pi-jar: " + (error instanceof Error ? error.message : String(error)), "error"); }
  };
  pi.registerCommand("usage", { description: "Session cost, tokens per model and plan limits (pi-jar)", handler: async (_args, ctx) => open(ctx, 0) });
  pi.registerCommand("context", { description: "Breakdown of what fills the context window (pi-jar)", handler: async (_args, ctx) => open(ctx, 1) });
  if (deps.cacheBreaks) pi.registerCommand("cache-breaks", { description: "Costly prompt-cache breaks in this session and what changed (pi-jar)", handler: async (_args, ctx) => open(ctx, 2) });
  const auditTab = deps.cacheBreaks ? 3 : 2;
  pi.registerCommand("token-audit", { description: "Where tokens and cost go: top tool results, reasoning, repeated reads, cache misses (pi-jar)", handler: async (_args, ctx) => open(ctx, auditTab) });
  return { openTokenAudit: (ctx: ExtensionContext) => open(ctx, auditTab) };
}
