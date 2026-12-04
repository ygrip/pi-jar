import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, type EditorComponent, type EditorTheme, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { accentPalette, Mascot, MASCOT_FACE_WIDTH, MASCOT_SPRITE_WIDTH, MASCOT_FRAME_MS, mascotFace, mascotPose, mascotTip, mascotPerch,
  paintFace, paintTip, type MascotMood, type MascotPaint, type MascotPalette } from "./mascot.ts";
import { colorToRgb, type Color } from "@earendil-works/pi-tui";
import type { SuggestionState } from "./suggest.ts";
import type { WorkingPhase } from "./working.ts";
import { imageChip, imageInfo, imagePaths } from "./attachments.ts";
import { RowCache } from "./row-cache.ts";
import { cleanText } from "./status.ts";
// Aliased: roundedInput has a parameter named `icon`.
import { icon as glyph, type IconKey } from "./icons.ts";

/** `⏎ send`; ascii spells the key out (`enter send`). */
const keyHint = (key: IconKey, action: string) => glyph(key) + " " + action;

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
type EditorKeybindings = ConstructorParameters<typeof CustomEditor>[2];
/** The parts of Pi's Theme the composer reads; `colors` is absent on minimal/legacy themes. */
type ComposerTheme = { fg(color: string, text: string): string; colors?: { accent?: Color } };
type PerchPanel = { render(width: number): string[]; handleMouse?(event: MouseEvent): { handled?: boolean } | undefined };
type PerchPanelFactory = (tui: TUI, theme: ComposerTheme) => PerchPanel;

/** Show native bindings, including Pi's existing Ctrl+J fallback; never remap editor input. */
function newlineHint(keybindings?: EditorKeybindings): string {
  let keys: readonly string[] = ["shift+enter", "ctrl+j"];
  if (typeof keybindings?.getKeys === "function") keys = keybindings.getKeys("tui.input.newLine");
  const labels: string[] = [];
  for (const key of keys) {
    if (key === "shift+enter" || key === "shift+return") labels.push(glyph("shiftEnter"));
    else if (key === "ctrl+j") labels.push("Ctrl+J");
    else labels.push(key);
  }
  if (!labels.length) return "newline unbound";
  return labels.join("/") + " newline";
}
type MouseEvent = Parameters<NonNullable<EditorComponent["handleMouse"]>>[0];

const PHASE_MOODS: Record<WorkingPhase, readonly MascotMood[]> = {
  idle: ["idle"], generating: ["happy", "thinking"], tool: ["tool"], waiting: ["waiting"]
};
export const COMPOSER_ACTIVE_INTERVAL_MS = MASCOT_FRAME_MS;
/** How long composer image chips trust a previous filesystem check for the same draft. */
const ATTACHMENT_RECHECK_MS = 1000;
/** Plain one-line face for a phase; every phase has the same width. */
export function composerIcon(phase: WorkingPhase, frame = 0): string {
  const moods = PHASE_MOODS[phase];
  return mascotFace(moods[frame % moods.length] ?? "idle");
}

const SESSION_FIRST = ["ember", "quiet", "steady", "silver", "warm", "clear", "gentle", "lunar"] as const;
const SESSION_LAST = ["trail", "lantern", "forge", "orbit", "harbor", "path", "spark", "grove"] as const;

function sessionHash(value: string): number {
  let hash = 2166136261;
  for (const char of value) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Prefer Pi's human session title; otherwise derive a stable readable alias from the thread id. */
export function sessionDisplayName(name?: string, id?: string): string {
  const explicit = name?.trim().replace(/\s+/g, " ");
  if (explicit) return explicit;
  const hash = sessionHash(id?.trim() || "pi-jar");
  const first = SESSION_FIRST[hash % SESSION_FIRST.length]!;
  const last = SESSION_LAST[Math.floor(hash / SESSION_FIRST.length) % SESSION_LAST.length]!;
  return `${first}-${last}`;
}

/** Empty-cell cursor: pi-tui ≤1.1 paints it inline; 1.2+ wraps it in fake-cursor APC markers resolved at render time. */
const CURSOR = "\x1b[7m \x1b[0m";
const FAKE_CURSOR = "\x1b_pi:fc\x07 \x1b_pi:/fc\x07";
const hasCursor = (row: string) => row.includes(FAKE_CURSOR) || row.includes(CURSOR);
const BORDER = /^─+(?:\s*[↑↓]\s*\d+\s*more\s*─*)?$/;
/** Index of the editor's bottom border: known row count when available, else the first plain border row. */
function bottomBorderIndex(lines: readonly string[], visibleRows?: number): number {
  if (visibleRows != null && visibleRows >= 0 && BORDER.test(stripTerminalSequences(lines[visibleRows + 1] ?? "").trim())) return visibleRows + 1;
  for (let index = 1; index < lines.length; index++) if (BORDER.test(stripTerminalSequences(lines[index]!).trim())) return index;
  return lines.length - 1;
}
const overflowLabel = (line: string | undefined) => /[↑↓]\s*\d+\s*more/.exec(stripTerminalSequences(line ?? ""))?.[0];

export interface RoundedInputOptions {
  /** Active profile shown beside the human session title. */
  profile?: string;
  /** Dim inline suggestion shown after the cursor when the draft is empty. */
  ghost?: string;
  /** Dim key hints in the bottom border. */
  hint?: string;
  /** Pre-painted icon (overrides `icon` for rendering, `icon` still sets width). */
  paintedIcon?: string;
  /** Known number of editor content rows (lets the frame skip heuristics). */
  visibleRows?: number;
  /** A painted row directly below the frame (image attachment chips). */
  below?: string;
  dim?: (text: string) => string;
}

/** The last framed editor: Pi repaints the composer on every render (each streamed token) while the draft sits still. */
let lastFrame: { lines: string[]; key: string; border: (text: string) => string; dim?: (text: string) => string; framed: string[] } | undefined;
/** While typing only the edited row changes; the rest of a long draft is reused. */
const framedRows = new RowCache();
const fittedLines = new RowCache();
const sameLines = (a: readonly string[], b: readonly string[]) => {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
};

/** Frame a real editor without changing its keyboard, history or autocomplete implementation. */
export function roundedInput(lines: readonly string[], width: number, focused: boolean, theme: EditorTheme, focusPaint?: (text: string) => string,
  icon = composerIcon("idle"), session = "", options: RoundedInputOptions = {}): string[] {
  if (width < 8 || lines.length < 2) return lines.map((line) => truncateToWidth(line, Math.max(0, width)));
  const border = focused && focusPaint ? focusPaint : theme.borderColor;
  const dim = options.dim ?? ((text: string) => text);
  // Painter samples catch a theme change behind the same function.
  const profile = options.profile === undefined ? undefined : cleanText(options.profile, 32) || "Default";
  const key = [width, icon, session, profile ?? "", options.ghost ?? "", options.hint ?? "", options.paintedIcon ?? "", options.visibleRows ?? "",
    options.below ?? "", glyph("tab"), border("─"), dim("─")].join("\0");
  if (lastFrame?.key === key && lastFrame.border === border && lastFrame.dim === options.dim && sameLines(lastFrame.lines, lines)) return lastFrame.framed.slice();
  const bottom = bottomBorderIndex(lines, options.visibleRows);
  const inner = width - 2;
  const prefix = icon ? `${icon} · ` : "";
  const meta = profile !== undefined
    ? `${prefix}(${profile})${session ? " " + cleanText(session, 120) : ""}`
    : session ? `${prefix}session ${session}` : icon;
  const title = truncateToWidth(` ${meta} `, width - 3);
  const paintedTitle = options.paintedIcon && title.includes(icon) ? title.replace(icon, options.paintedIcon) : title;
  const above = overflowLabel(lines[0]);
  const topRoom = width - 3 - visibleWidth(title);
  const topRight = above && topRoom > visibleWidth(above) + 3 ? " " + above + " ─" : "";
  const top = border("╭─") + paintedTitle + border("─".repeat(Math.max(0, topRoom - visibleWidth(topRight))) + topRight + "╮");
  const below = overflowLabel(lines[bottom]);
  const hint = options.hint && width >= 60 ? ` ${options.hint} ` : "";
  const left = below ? `─ ${below} ` : "";
  const fill = Math.max(0, width - 2 - visibleWidth(left) - visibleWidth(hint) - 1);
  const bottomLine = border("╰" + left + "─".repeat(fill)) + (hint ? dim(hint) : "") + border((hint ? "─" : "─") + "╯");
  const side = border("│");
  framedRows.begin(`${inner}\0${side}`);
  fittedLines.begin(String(width));
  const fit = (text: string) => fittedLines.get(text, (value) => truncateToWidth(value, width));
  const content = lines.slice(1, bottom).map((line, index) => {
    let row = line;
    if (index === 0 && options.ghost && hasCursor(row)) {
      const base = row.replace(/ +$/, "");
      const room = inner - visibleWidth(base);
      // ascii's tab "icon" is already the word.
      const tab = glyph("tab") === "tab" ? "tab" : keyHint("tab", "tab");
      if (room > 2) row = base + dim(truncateToWidth(options.ghost + "   " + tab, room, "…"));
    }
    return framedRows.get(row, (value) => side + truncateToWidth(value, inner, "...", true) + side);
  });
  // Autocomplete rows stay below the frame, indented to line up with the text.
  const trailing = lines.slice(bottom + 1).map((line) => fit(" " + line));
  const framed = [fit(top), ...content, fit(bottomLine), ...(options.below ? [fit(" " + options.below)] : []), ...trailing];
  lastFrame = { lines: lines.slice(), key, border, ...(options.dim ? { dim: options.dim } : {}), framed };
  return framed.slice();
}

export interface ComposerDecor {
  /** Title icon width source (plain text). */
  icon(width: number): string;
  /** Painted icon, or undefined to use theme border colors. */
  paintedIcon(width: number): string | undefined;
  /** Pixel sprite (or compact crown), with the task panel when it fits. */
  perch(width: number): readonly string[] | undefined;
  handlePerchMouse?(event: MouseEvent): boolean;
  session(): string;
  profile?(): string;
  ghost(): string | undefined;
  hint(): string | undefined;
  accept(): string | undefined;
  typed(): void;
  poke(): void;
  dim(text: string): string;
  /** Chips for images referenced in the draft, or undefined. */
  attachments(text: string): string | undefined;
}

/** The face starts after `╭─ ` in the top border. */
const faceColumns = (x: number) => x >= 3 && x < 3 + MASCOT_FACE_WIDTH;

class RoundedEditor extends CustomEditor {
  private readonly colors: EditorTheme;
  private readonly paint: (text: string) => string;
  private readonly decor: ComposerDecor;
  private tipRows = 0;
  private ghostShown = false;
  constructor(tui: TUI, colors: EditorTheme, keys: ConstructorParameters<typeof CustomEditor>[2], paint: (text: string) => string, decor: ComposerDecor) {
    super(tui, colors, keys);
    this.colors = colors;
    this.paint = paint;
    this.decor = decor;
  }

  /** Let drafts grow to ~60% of the terminal (Pi's editor caps at 30%) before scrolling. */
  private renderTall(width: number, perchRows: number): string[] {
    const self = this as unknown as { tui?: { terminal?: { rows?: number } } };
    const tui = self.tui;
    const rows = tui?.terminal?.rows;
    if (!tui || !rows || !Number.isFinite(rows)) return super.render(width);
    const tall = new Proxy(tui, { get: (target, key, receiver) => key === "terminal"
      ? new Proxy(target.terminal!, { get: (term, name) => name === "rows" ? Math.max(rows, (rows - (perchRows > 1 ? perchRows : 0)) * 2) : Reflect.get(term, name, term) })
      : Reflect.get(target, key, receiver) });
    try {
      self.tui = tall;
      return super.render(width);
    } finally {
      self.tui = tui;
    }
  }

  override render(width: number): string[] {
    const perch = width >= 8 ? this.decor.perch(width) ?? [] : [];
    this.tipRows = perch.length;
    const inner = this.renderTall(width < 8 ? width : width - 2, perch.length);
    const text = this.getText();
    const empty = text === "";
    const below = this.decor.attachments(text);
    const ghost = empty && !this.isShowingAutocomplete() ? this.decor.ghost() : undefined;
    this.ghostShown = !!ghost;
    const visibleRows = (this as unknown as { renderedVisibleLineCount?: number }).renderedVisibleLineCount;
    const icon = this.decor.icon(width);
    const session = this.decor.session();
    const hint = this.decor.hint();
    const paintedIcon = this.decor.paintedIcon(width);
    const framed = roundedInput(inner, width, this.focused, this.colors, this.paint, icon, session, {
      ...(ghost ? { ghost } : {}), ...(hint ? { hint } : {}), ...(paintedIcon ? { paintedIcon } : {}),
      ...(visibleRows != null ? { visibleRows } : {}), profile: this.decor.profile?.(), dim: this.decor.dim,
      ...(below ? { below } : {})
    });
    return [...perch.map(row => visibleWidth(row) <= width ? row : truncateToWidth(row, width)), ...framed];
  }

  override handleInput(data: string): void {
    if (this.getText() === "" && !this.isShowingAutocomplete() && (matchesKey(data, Key.tab) || matchesKey(data, Key.right))) {
      const accepted = this.decor.accept();
      if (accepted) { this.setText(accepted); return; }
    }
    super.handleInput(data);
    if (this.getText() !== "") this.decor.typed();
  }

  override handleMouse(event: MouseEvent) {
    const y = event.y - this.tipRows;
    if (y < 0 && this.decor.handlePerchMouse?.(event)) return { handled: true, focus: true };
    const inPet = y < 0 ? event.x >= 3 && event.x < 3 + (this.tipRows > 1 ? MASCOT_SPRITE_WIDTH : MASCOT_FACE_WIDTH)
      : y === 0 && this.decor.icon(event.width).startsWith("▐") && faceColumns(event.x);
    if (inPet) {
      if (event.type === "click" && event.button === "left") { this.decor.poke(); return { handled: true, focus: true }; }
      return undefined;
    }
    if (y === 1 && this.ghostShown && event.type === "click" && event.button === "left" && event.x > 2) {
      const accepted = this.decor.accept();
      if (accepted) { this.setText(accepted); return { handled: true, focus: true }; }
    }
    if (y < 0) return undefined;
    return super.handleMouse({ ...event, y, x: event.x - 1, width: Math.max(1, event.width - 2), height: Math.max(1, event.height - this.tipRows) });
  }
}

class ThemedEditor implements EditorComponent {
  private readonly base: EditorComponent;
  private readonly theme: EditorTheme;
  private readonly paint: (text: string) => string;
  private readonly decor: ComposerDecor;
  private tipRows = 0;
  constructor(base: EditorComponent, theme: EditorTheme, paint: (text: string) => string, decor: ComposerDecor) {
    this.base = base;
    this.theme = theme;
    this.paint = paint;
    this.decor = decor;
  }
  get focused(): boolean { return "focused" in this.base ? !!this.base.focused : false; }
  set focused(value: boolean) { if ("focused" in this.base) this.base.focused = value; }
  get onSubmit() { return this.base.onSubmit; }
  set onSubmit(handler: ((text: string) => void) | undefined) { this.base.onSubmit = handler; }
  get onChange() { return this.base.onChange; }
  set onChange(handler: ((text: string) => void) | undefined) { this.base.onChange = handler; }
  get borderColor() { return this.base.borderColor; }
  set borderColor(color: ((str: string) => string) | undefined) { this.base.borderColor = color; }
  getText() { return this.base.getText(); }
  setText(text: string) { this.base.setText(text); }
  handleInput(data: string) {
    if (this.base.getText() === "" && matchesKey(data, Key.tab)) {
      const accepted = this.decor.accept();
      if (accepted) { this.base.setText(accepted); return; }
    }
    this.base.handleInput(data);
    if (this.base.getText() !== "") this.decor.typed();
  }
  invalidate() { this.base.invalidate(); }
  render(width: number): string[] {
    const text = this.base.getText();
    const ghost = text === "" ? this.decor.ghost() : undefined;
    const hint = this.decor.hint();
    const below = this.decor.attachments(text);
    const icon = this.decor.icon(width);
    const session = this.decor.session();
    const paintedIcon = this.decor.paintedIcon(width);
    const framed = roundedInput(this.base.render(width < 8 ? width : width - 2), width, this.focused, this.theme, this.paint, icon, session, {
      ...(ghost ? { ghost } : {}), ...(hint ? { hint } : {}), ...(paintedIcon ? { paintedIcon } : {}), profile: this.decor.profile?.(), dim: this.decor.dim,
      ...(below ? { below } : {})
    });
    const perch = width >= 8 ? this.decor.perch(width) ?? [] : [];
    this.tipRows = perch.length;
    return [...perch.map(row => visibleWidth(row) <= width ? row : truncateToWidth(row, width)), ...framed];
  }
  addToHistory(text: string) { this.base.addToHistory?.(text); }
  insertTextAtCursor(text: string) { this.base.insertTextAtCursor?.(text); }
  getExpandedText() { return this.base.getExpandedText?.() ?? this.base.getText(); }
  setAutocompleteProvider(provider: Parameters<NonNullable<EditorComponent["setAutocompleteProvider"]>>[0]) { this.base.setAutocompleteProvider?.(provider); }
  setPaddingX(value: number) { this.base.setPaddingX?.(value); }
  setAutocompleteMaxVisible(value: number) { this.base.setAutocompleteMaxVisible?.(value); }
  handleMouse(event: MouseEvent) {
    const y = event.y - this.tipRows;
    if (y < 0 && this.decor.handlePerchMouse?.(event)) return { handled: true, focus: true };
    if ((y < 0 && event.x >= 3 && event.x < 3 + (this.tipRows > 1 ? MASCOT_SPRITE_WIDTH : MASCOT_FACE_WIDTH))
      || (y === 0 && this.decor.icon(event.width).startsWith("▐") && faceColumns(event.x))) {
      if (event.type === "click" && event.button === "left") { this.decor.poke(); return { handled: true, focus: true }; }
      return undefined;
    }
    if (y < 0) return undefined;
    return this.base.handleMouse?.({ ...event, y, x: event.x - 1, width: Math.max(1, event.width - 2), height: Math.max(1, event.height - this.tipRows) });
  }
}

export class ComposerStyle {
  enabled = false;
  private owner?: EditorFactory;
  private previous?: EditorFactory;
  private tui?: TUI;
  private timer?: ReturnType<typeof setTimeout>;
  private phase: WorkingPhase = "idle";
  private animations = true;
  private mascotOn = true;
  private session = "";
  private profile = "Default";
  private cwd = process.cwd();
  private lastKey = "";
  private readonly mascot = new Mascot();
  private panelFactory?: PerchPanelFactory;
  private panel?: PerchPanel;
  private panelLayout?: { start: number; top: number; rows: number };
  private suggestions?: SuggestionState;
  private unsubscribe?: () => void;
  /** Read on every render so an accent/theme switch recolors without recreating the editor. */
  private themeOf?: () => ComposerTheme | undefined;
  private paletteCache?: { accent: Color; palette: MascotPalette };
  private keybindings?: EditorKeybindings;
  private get colors(): ComposerTheme | undefined { return this.themeOf?.(); }
  /** Ember wears the active theme's accent; themes without concrete colors keep the ember palette. */
  private palette(): MascotPalette | undefined {
    const accent = this.colors?.colors?.accent;
    if (!accent) return undefined;
    if (this.paletteCache?.accent === accent) return this.paletteCache.palette;
    const value = colorToRgb(accent);
    const palette = accentPalette([value.r, value.g, value.b]);
    this.paletteCache = { accent, palette };
    return palette;
  }
  private paintWith(): MascotPaint | undefined {
    const theme = this.colors;
    if (!theme) return undefined;
    return (color, text) => theme.fg(color, text);
  }
  /** Chips for the last draft; image paths hit the filesystem, so reuse them briefly across repaints. */
  private chips?: { text: string; cwd: string; at: number; chips: string[] };

  private readonly decor: ComposerDecor = {
    icon: (width) => !this.mascotOn ? "pi" : this.fullSprite(width) ? ""
      : mascotFace(this.animations ? this.mascot.mood() : "idle"),
    paintedIcon: (width) => {
      if (!this.mascotOn) return undefined;
      if (this.fullSprite(width)) return undefined;
      const mood = this.animations ? this.mascot.mood() : "idle";
      return paintFace(mascotFace(mood), mood, this.paintWith(), undefined, this.palette());
    },
    // Keep Ember anchored to the editor; the task panel shares its perch when there is room.
    perch: (width) => this.renderPerch(width),
    handlePerchMouse: (event) => this.handlePerchMouse(event),
    session: () => this.session,
    profile: () => this.profile,
    ghost: () => this.suggestions?.text,
    hint: () => this.composerHint(),
    accept: () => {
      const text = this.suggestions?.text;
      if (text) this.suggestions!.clear();
      return text;
    },
    typed: () => this.suggestions?.clear(),
    poke: () => { this.mascot.flash("poke", 1500); this.restartTimer(); this.tui?.requestRender(); },
    dim: (text) => this.colors?.fg("dim", text) ?? `\x1b[2m${text}\x1b[22m`,
    attachments: (text) => {
      if (!/\.(png|jpe?g|gif|webp)\b/i.test(text)) return undefined;
      const now = Date.now();
      if (this.chips?.text !== text || this.chips.cwd !== this.cwd || now - this.chips.at >= ATTACHMENT_RECHECK_MS) {
        const chips = imagePaths(text, this.cwd).map(imageInfo).filter((info) => !!info).map((info) => imageChip(info!));
        this.chips = { text, cwd: this.cwd, at: now, chips };
      }
      if (!this.chips.chips.length) return undefined;
      return this.chips.chips.map((chip) => this.colors?.fg("accent", chip) ?? chip).join(this.colors?.fg("dim", "   ") ?? "   ");
    }
  };

  private composerHint(): string {
    const editing = `${keyHint("enter", "send")} · ${newlineHint(this.keybindings)}`;
    if (this.suggestions?.text) return `${keyHint("tab", "accept")} · ${editing}`;
    return `${editing} · /plan · /goal`;
  }

  renderMascot(width: number): string[] | undefined {
    if (!this.mascotOn || width < 1) return undefined;
    let mood: MascotMood = "idle";
    let pose = 0;
    if (this.animations) {
      const now = Date.now();
      mood = this.mascot.mood(now);
      pose = mascotPose(mood, now);
    }
    const full = this.fullSprite(width);
    const palette = this.palette();
    const theme = this.colors;
    // Pi repaints the composer for every streamed token; the sprite only changes with its pose.
    const cached = this.perchCache;
    if (cached && cached.mood === mood && cached.pose === pose && cached.full === full && cached.palette === palette && cached.theme === theme) {
      return cached.rows;
    }
    let rows: string[];
    if (full) rows = mascotPerch(mood, pose, this.paintWith(), undefined, palette ?? undefined).map(row => "   " + row);
    else rows = ["   " + paintTip(mascotTip(mood, pose), mood, this.paintWith(), undefined, palette)];
    this.perchCache = { mood, pose, full, palette, theme, rows };
    return rows;
  }
  private perchCache?: { mood: MascotMood; pose: number; full: boolean; palette?: MascotPalette; theme?: ComposerTheme; rows: string[] };

  setPerchPanel(factory?: PerchPanelFactory): void {
    if (this.panelFactory === factory) {
      if (this.enabled) this.tui?.requestRender();
      return;
    }
    this.panelFactory = factory;
    this.panel = undefined;
    this.panelLayout = undefined;
    if (this.enabled) this.tui?.requestRender();
  }

  private renderPerch(width: number): string[] {
    const mascot = this.renderMascot(width) ?? [];
    this.panelLayout = undefined;
    if (!this.panelFactory || !this.tui) return mascot;
    const theme = this.colors;
    if (!theme) return mascot;
    this.panel ??= this.panelFactory(this.tui, theme);
    const start = 3 + MASCOT_SPRITE_WIDTH + 3;
    if (!mascot.length || width - start < 16) {
      const rows = this.panel.render(width);
      this.panelLayout = { start: 0, top: mascot.length, rows: rows.length };
      return [...mascot, ...rows];
    }
    const available = width - start;
    const rows = this.panel.render(available);
    if (!rows.length) return mascot;
    const top = Math.max(0, Math.floor((mascot.length - rows.length) / 2));
    const count = Math.max(mascot.length, top + rows.length);
    const combined = Array.from({ length: count }, (_, index) => {
      const row = mascot[index] ?? "";
      const panelRow = rows[index - top];
      if (panelRow === undefined) return row;
      const spacer = " ".repeat(Math.max(0, start - visibleWidth(row)));
      return row + spacer + truncateToWidth(panelRow, available);
    });
    this.panelLayout = { start, top, rows: rows.length };
    return combined;
  }

  private handlePerchMouse(event: MouseEvent): boolean {
    const layout = this.panelLayout;
    if (!layout || !this.panel) return false;
    const panelRow = event.y - layout.top;
    if (event.x < layout.start || panelRow < 0 || panelRow >= layout.rows) return false;
    return this.panel.handleMouse?.({ ...event, x: event.x - layout.start, y: panelRow })?.handled ?? false;
  }

  /**
   * While a turn runs, when the next pose or mood can change, if the mascot animates at all.
   * The activity clock uses this so motion stays smooth without a separate render loop.
   */
  nextActiveFrameDelay(now = Date.now()): number | undefined {
    if (!this.enabled || !this.animations || !this.mascotOn || this.phase === "idle") return undefined;
    return this.mascot.activeDelay(now);
  }
  /** Repaint only when the visible mascot pose actually changed. */
  tick(now = Date.now()): void {
    if (!this.enabled || !this.mascotOn) return;
    const key = this.mascot.key(now);
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.tui?.requestRender();
  }

  /** Keep short/narrow terminals usable; the pet and mood spark reserve six rows. */
  private fullSprite(width: number): boolean {
    return width >= 60 && (this.tui?.terminal?.rows ?? process.stdout.rows ?? 24) >= 24;
  }

  /** Share the suggestion state rendered as ghost text. */
  attachSuggestions(state: SuggestionState): void {
    this.unsubscribe?.();
    this.suggestions = state;
    this.unsubscribe = state.onChange(() => { if (this.enabled) this.tui?.requestRender(); });
  }

  /** Update the title without replacing the editor or losing its draft/history. */
  setProfile(name: string): void {
    const next = cleanText(name, 32) || "Default";
    if (next === this.profile) return;
    this.profile = next;
    if (this.enabled) this.tui?.requestRender();
  }

  setMascot(on: boolean): void {
    if (this.mascotOn === on) return;
    this.mascotOn = on;
    this.restartTimer();
    if (this.enabled) this.tui?.requestRender();
  }

  /** Short-lived expression, e.g. on errors or a completed goal. */
  flash(mood: "error" | "complete" | "poke", ms = 3000): void {
    this.mascot.flash(mood, ms);
    this.restartTimer();
    if (this.enabled) this.tui?.requestRender();
  }

  setActivity(phase: WorkingPhase, animations: boolean): void {
    const changed = this.phase !== phase || this.animations !== animations;
    this.mascot.setPhase(phase);
    if (!changed) return;
    this.phase = phase;
    this.animations = animations;
    this.restartTimer();
    if (this.enabled) this.tui?.requestRender();
  }

  /**
   * Pi's own streaming/tool updates already repaint active sessions. Never add another active
   * animation loop: active frames derive from wall time when Pi naturally renders. Idle only
   * schedules exact blink/sleep transitions and bounded reaction frames until a flash expires.
   */
  private restartTimer(): void {
    this.stopTimer();
    if (!this.enabled || !this.animations || !this.mascotOn) return;
    this.lastKey = this.mascot.key();
    this.scheduleTimer();
  }
  private scheduleTimer(): void {
    if (!this.enabled || !this.animations || !this.mascotOn || this.timer) return;
    const delay = this.mascot.nextTransitionDelay(Date.now());
    if (delay === undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const key = this.mascot.key();
      if (key !== this.lastKey) {
        this.lastKey = key;
        this.tui?.requestRender();
      }
      this.scheduleTimer();
    }, delay);
    this.timer.unref?.();
  }
  private stopTimer(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
  refreshSession(ctx: ExtensionContext): void {
    const manager = ctx.sessionManager as { getSessionId?: () => string; getSessionName?: () => string | undefined } | undefined;
    const next = sessionDisplayName(manager?.getSessionName?.(), manager?.getSessionId?.());
    if (next === this.session) return;
    this.session = next;
    if (this.enabled) this.tui?.requestRender();
  }
  enable(ctx: ExtensionContext): boolean {
    if (!ctx.hasUI || ctx.mode !== "tui") return false;
    if (this.enabled) return true;
    try {
      const previous = ctx.ui.getEditorComponent();
      const draft = ctx.ui.getEditorText();
      if (ctx.cwd) this.cwd = ctx.cwd;
      const manager = ctx.sessionManager as { getSessionId?: () => string; getSessionName?: () => string | undefined } | undefined;
      this.session = sessionDisplayName(manager?.getSessionName?.(), manager?.getSessionId?.());
      const factory: EditorFactory = (tui, theme, keys) => {
        this.tui = tui;
        this.keybindings = keys;
        this.themeOf = () => ctx.ui.theme as ComposerTheme | undefined;
        const paint = (text: string) => ctx.ui.theme?.fg("accent", text) ?? theme.borderColor(text);
        return previous
          ? new ThemedEditor(previous(tui, theme, keys), theme, paint, this.decor)
          : new RoundedEditor(tui, theme, keys, paint, this.decor);
      };
      this.previous = previous;
      this.owner = factory;
      ctx.ui.setEditorComponent(factory);
      ctx.ui.setEditorText(draft);
      this.enabled = true;
      this.restartTimer();
      return true;
    } catch {
      this.disable(ctx);
      return false;
    }
  }
  disable(ctx: ExtensionContext): void {
    this.stopTimer();
    this.tui = undefined;
    this.phase = "idle";
    this.session = "";
    try {
      if (ctx.hasUI && ctx.mode === "tui" && this.owner && ctx.ui.getEditorComponent() === this.owner) {
        const draft = ctx.ui.getEditorText();
        ctx.ui.setEditorComponent(this.previous);
        ctx.ui.setEditorText(draft);
      }
    } catch { /* Never let optional editor styling block Pi. */ }
    this.owner = undefined;
    this.previous = undefined;
    this.enabled = false;
  }
}
