import assert from "node:assert/strict";
import test from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, isKittyProtocolActive, setKittyProtocolActive, stripTerminalSequences, getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import { newlineKeyReport, openNewlineProbe } from "../src/newline-probe.ts";

test("newline probe matches actual native input bindings without guessing lost modifiers", t => {
  const original = isKittyProtocolActive();
  t.after(() => setKittyProtocolActive(original));
  const keys = new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.message.followUp": { defaultKeys: "alt+enter" } });
  const oldKeys = getKeybindings();
  setKeybindings(keys); t.after(() => setKeybindings(oldKeys));
  const tui = { requestRender() {}, terminal: { rows: 24 } } as never;
  const nativeKeys = keys as unknown as Parameters<typeof newlineKeyReport>[1];
  setKittyProtocolActive(true);
  assert.equal(newlineKeyReport("\x1b[13;2u", nativeKeys, tui), "newline");
  assert.equal(newlineKeyReport("\r", nativeKeys, tui), "submit");
  setKittyProtocolActive(false);
  assert.equal(newlineKeyReport("\r", nativeKeys, tui), "submit");
  assert.equal(newlineKeyReport("\x1b[27;2;13~", nativeKeys, tui), "newline");
  assert.equal(newlineKeyReport("\n", nativeKeys, tui), "newline");
  assert.equal(newlineKeyReport("\x1b\r", nativeKeys, tui), "follow-up");
  assert.equal(newlineKeyReport("private draft", nativeKeys, tui), undefined);
  keys.setUserBindings({ "tui.input.newLine": "ctrl+enter" });
  assert.equal(newlineKeyReport("\n", nativeKeys, tui), "newline");
  keys.setUserBindings({ "tui.input.newLine": "enter" });
  assert.equal(newlineKeyReport("\r", nativeKeys, tui), "newline");
});

test("focused diagnostic captures only action labels and Escape closes it", async t => {
  const original = isKittyProtocolActive();
  t.after(() => setKittyProtocolActive(original));
  setKittyProtocolActive(false);
  let closed = false;
  const ctx = { hasUI: true, mode: "tui", ui: {
    custom(factory: Function) {
      const tui = { terminal: { rows: 24 }, requestRender() {} };
      const theme = { fg: (_: string, text: string) => text };
      const keys = new KeybindingsManager(TUI_KEYBINDINGS);
      const oldKeys = getKeybindings(); setKeybindings(keys); t.after(() => setKeybindings(oldKeys));
      return new Promise<void>(resolve => {
        const view = factory(tui, theme, keys, () => { closed = true; resolve(); });
        view.focused = true;
        view.render(100);
        view.handleInput("private draft");
        view.handleInput("\r");
        view.handleInput("\r");
        view.handleInput("\n");
        const screen = view.render(100).map(stripTerminalSequences).join("\n");
        assert.match(screen, /Return: submit/);
        assert.match(screen, /Shift\+Return: submit/);
        assert.match(screen, /Ctrl\+J: newline/);
        assert.match(screen, /Pi sees both as submit/);
        assert.doesNotMatch(screen, /private draft/);
        assert.equal(closed, false);
        view.handleInput("\r");
        assert.equal(closed, false);
        view.handleInput("\x1b");
      });
    }
  }};
  await openNewlineProbe(ctx as never);
  assert.equal(closed, true);
});

test("newline diagnostic refuses non-TUI sessions and closes cleanly on Ctrl+C", async t => {
  const notices: Array<{ message: string; level: string }> = [];
  await openNewlineProbe({ hasUI: false, mode: "print", ui: { notify: (message: string, level: string) => notices.push({ message, level }) } } as never);
  assert.deepEqual(notices, [{ message: "Keyboard diagnostics require the interactive TUI", level: "warning" }]);

  let closed = false;
  const ctx = { hasUI: true, mode: "tui", ui: {
    custom(factory: Function) {
      const tui = { terminal: { rows: 24 }, requestRender() {} };
      const theme = { fg: (_: string, text: string) => text };
      const keys = new KeybindingsManager(TUI_KEYBINDINGS);
      const oldKeys = getKeybindings(); setKeybindings(keys); t.after(() => setKeybindings(oldKeys));
      return new Promise<void>(resolve => {
        const view = factory(tui, theme, keys, () => { closed = true; resolve(); });
        view.handleInput("\x03");
      });
    }
  }};
  await openNewlineProbe(ctx as never);
  assert.equal(closed, true);
});
