import { sessionBranch } from "./session-branch.ts";
import type { SideCall } from "./side-model.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Sum the active session branch, not all historical branches, using Pi's reported monetary cost. */
export function sessionCost(ctx: Pick<ExtensionContext, "sessionManager">): number {
  let total = 0;
  for (const entry of sessionBranch(ctx) as ReturnType<typeof ctx.sessionManager.getBranch>) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const value = entry.message.usage.cost.total;
    if (Number.isFinite(value) && value >= 0) total += value;
  }
  return total;
}

/** Active conversation-branch cost, excluding pi-jar side calls. */
export function formatCost(value: number, perCall?: number): string {
  const money = (amount: number) => `$${amount < 0.01 && amount > 0 ? amount.toFixed(4) : amount.toFixed(2)}`;
  return `chat cost ${money(value)}` + (perCall !== undefined && perCall > 0 ? ` · ${money(perCall)}/call` : "");
}

/** Usage entries are native, non-prompt branch records in newer Pi versions. */
export function nativeSideCalls(entries: readonly unknown[]): SideCall[] {
  const calls: SideCall[] = [];
  const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (entry.type !== "usage" || typeof entry.kind !== "string" || typeof entry.provider !== "string" ||
      typeof entry.model !== "string" || !entry.usage || typeof entry.usage !== "object") continue;
    const usage = entry.usage as Record<string, unknown>;
    const cost = usage.cost && typeof usage.cost === "object" ? (usage.cost as Record<string, unknown>).total : undefined;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : 0;
    calls.push({ role: entry.kind, model: entry.provider + "/" + entry.model, input: num(usage.input),
      output: num(usage.output), cacheRead: num(usage.cacheRead), cacheWrite: num(usage.cacheWrite),
      cost: num(cost), at: Number.isFinite(at) ? at : 0 });
  }
  return calls;
}
