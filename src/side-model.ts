import type { Usage } from "@earendil-works/pi-ai";
import { sessionBranch } from "./session-branch.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelRoleManager, ThinkingLevel } from "./model-roles.ts";

/** One model call pi-jar made outside the main conversation (advisor, commit message, ...). */
export interface SideCall {
  role: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  at: number;
  native?: { provider: string; model: string; usage: Usage };
}

type NativeUsageAPI = ExtensionAPI & {
  appendUsage?: (record: { kind: string; provider: string; model: string; usage: Usage }) => void;
};

/** Native branch usage on supported Pi versions, or bounded session-local fallback on older Pi. */
export class SideUsage {
  private calls: SideCall[] = [];
  private readonly pi: NativeUsageAPI | undefined;
  constructor(pi?: NativeUsageAPI) { this.pi = pi; }
  add(call: SideCall): void {
    if (typeof this.pi?.appendUsage === "function") {
      if (call.native) this.pi.appendUsage({ kind: call.role, ...call.native });
      // Older fallback calls must not be mirrored when a native entry exists.
      return;
    }
    this.calls.push(call);
    if (this.calls.length > 512) this.calls.splice(0, 64);
  }
  /** A detached side result may only attach to a branch that contains its initiating leaf. */
  scoped(ctx: ExtensionContext): Pick<SideUsage, "add"> {
    const manager = ctx.sessionManager;
    const anchor = manager?.getLeafId?.();
    const session = manager?.getSessionId?.();
    return { add: (call) => {
      try {
        if (session && manager.getSessionId?.() !== session) return;
        if (anchor && manager.getLeafId?.() !== anchor &&
          !sessionBranch(ctx).some((entry) => !!entry && typeof entry === "object" && "id" in entry && entry.id === anchor)) return;
        this.add(call);
      } catch {
        // A native append may throw after writing, so don't mirror it to the fallback on error.
        try { ctx.ui?.notify("Pi Jar could not record side-call usage in the active session.", "warning"); } catch { /* stale UI */ }
      }
    } };
  }
  all(): readonly SideCall[] { return this.calls; }
  clear(): void { this.calls = []; }
}

export interface SideAnswer { text: string; model: string }

/** Roles already told, this process, that they ran on the current (main) model. */
const unsetRoleNotices = new Set<string>();

/** An unassigned side role silently costs main-model prices; say so once per role. */
function noteCurrentModel(ctx: ExtensionContext, role: string, model: string): void {
  if (unsetRoleNotices.has(role)) return;
  unsetRoleNotices.add(role);
  try {
    ctx.ui?.notify(`${role} role is unset, so it used the current model (${model}). `
      + `Assign a cheaper one with /roles set ${role} PROVIDER/MODEL.`, "info");
  } catch { /* the notice is advisory */ }
}

/**
 * Ask the model assigned to `role` (or the current model) a one-shot question outside the
 * conversation. Tries configured fallbacks in order on failure; cancellation never retries.
 */
export async function askRole(ctx: ExtensionContext, roles: ModelRoleManager, usage: Pick<SideUsage, "add"> | undefined, role: string,
  systemPrompt: string, prompt: string, signal?: AbortSignal): Promise<SideAnswer> {
  const fallbacks = roles.fallbackSpecs?.(role) ?? [];
  const failures: string[] = [];
  const tried = new Set<string>();
  for (const spec of [undefined, ...fallbacks]) {
    signal?.throwIfAborted();
    let name = spec ?? role;
    let aborted = false;
    try {
      const assigned = spec === undefined ? roles.resolve(role) : roles.resolveSpec(spec);
      const model = assigned ? ctx.modelRegistry.find(assigned.provider, assigned.model) : ctx.model;
      if (!model) throw new Error(assigned ? `model not found for role ${role}: ${assigned.provider}/${assigned.model}` : "no model selected");
      name = `${model.provider}/${model.id}`;
      const key = name + ":" + (assigned?.thinking ?? "off");
      if (tried.has(key)) continue;
      tried.add(key);
      const thinking: ThinkingLevel | undefined = assigned?.thinking;
      const reasoning = thinking && thinking !== "off" ? thinking : undefined;
      const result = await ctx.modelRegistry.streamSimple(model,
        { systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
        { ...(reasoning ? { reasoning } : {}), ...(signal ? { signal } : {}) }).result();
      // Callers with detached work can supply a session-generation-safe usage sink.
      // Returned attempts (including cancelled attempts) still account for actual usage.
      const cost = result.usage?.cost?.total;
      usage?.add({ role, model: name, input: result.usage?.input ?? 0, output: result.usage?.output ?? 0, cacheRead: result.usage?.cacheRead ?? 0,
        cacheWrite: result.usage?.cacheWrite ?? 0, cost: Number.isFinite(cost) ? cost! : 0, at: Date.now(),
        ...(result.usage ? { native: { provider: model.provider, model: model.id, usage: result.usage } } : {}) });
      signal?.throwIfAborted();
      aborted = result.stopReason === "aborted";
      if (result.stopReason === "error" || aborted) throw new Error(result.errorMessage || `${name} ${result.stopReason}`);
      const MAX_ANSWER_CHARS = 32 * 1024;
      let text = "";
      for (const part of result.content) {
        if (part.type !== "text") continue;
        const value = (part as { text: string }).text;
        const room = MAX_ANSWER_CHARS - text.length;
        if (room <= 0) break;
        text += value.slice(0, room);
      }
      text = text.trim();
      if (!text) throw new Error(`${name} returned an empty answer`);
      if (!assigned) noteCurrentModel(ctx, role, name);
      return { text, model: name };
    } catch (error) {
      signal?.throwIfAborted();
      if (aborted || (error instanceof Error && error.name === "AbortError") || !fallbacks.length) throw error;
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`All models for role ${role} failed:\n${failures.join("\n")}`);
}
