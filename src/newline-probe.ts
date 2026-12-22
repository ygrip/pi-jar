import { CustomEditor, type ExtensionContext, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, isKittyProtocolActive, truncateToWidth, type TUI, type EditorTheme } from "@earendil-works/pi-tui";
import { popup } from "./popup.ts";

const PROBES = ["Return", "Shift+Return", "Ctrl+J"] as const;

/** Exercise a disposable native editor with a harmless draft, not the live composer.
 * Native Pi recognizes some fallback sequences even when binding matches overlap.
 */
export function newlineKeyReport(data: string, keys: KeybindingsManager, tui: TUI): string | undefined {
  const keyCandidate = keys.matches(data, "tui.input.newLine") || keys.matches(data, "tui.input.submit")
    || [Key.enter, Key.shift("enter"), Key.ctrl("j"), Key.alt("enter")].some(key => matchesKey(data, key));
  if (!keyCandidate) return undefined;
  const theme = { borderColor: (value: string) => value } as EditorTheme;
  const probe = new CustomEditor(tui, theme, keys);
  let outcome: string | undefined;
  probe.onAction("app.message.followUp", () => { outcome = "follow-up"; });
  probe.onSubmit = () => { outcome = "submit"; };
  probe.setText("diagnostic");
  probe.handleInput(data);
  if (outcome) return outcome;
  if (probe.getText() === "diagnostic\n") return "newline";
  return "not recognized as newline or submit";
}

/** A focused, local-only key probe. Never forward captured input to the composer. */
export async function openNewlineProbe(ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    ctx.ui.notify("Keyboard diagnostics require the interactive TUI", "warning");
    return;
  }
  await popup<void>(ctx, (tui, theme, keys, done) => {
    const reports: string[] = [];
    return {
      focused: true,
      invalidate() {},
      handleInput(data: string) {
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) { done(undefined); return; }
        if (reports.length < PROBES.length) {
          const report = newlineKeyReport(data, keys, tui);
          if (report !== undefined) reports.push(report);
        }
        tui.requestRender();
      },
      render(width: number) {
        const lines = [
          theme.fg("accent", "╭─ Newline keyboard diagnostic ─"),
          theme.fg("muted", `Kitty keyboard protocol: ${isKittyProtocolActive() ? "active" : "not active"}`),
          ...PROBES.map((label, i) => `${i === reports.length ? "❯" : " "} ${label}: ${reports[i] ?? (i === reports.length ? "press now" : "waiting")}`),
          ...(reports.length === PROBES.length ? [
            reports[0] === "submit" && reports[1] === "submit"
              ? "Pi sees both as submit. Check terminal mapping and /hotkeys."
              : "Compare the results with /hotkeys and your terminal settings.",
            reports[2] === "newline" ? "Ctrl+J is a working newline alternative." : "Ctrl+J is not recognized as newline."
          ] : []),
          theme.fg("dim", "No prompt is sent. Esc: close")
        ];
        return lines.map(line => truncateToWidth(line, width));
      }
    };
  }, { filter: false });
}
