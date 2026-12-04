import assert from "node:assert/strict";
import test from "node:test";
import { SideUsage, type SideCall } from "../src/side-model.ts";
import { listProjectSessions } from "../src/session-discovery.ts";
import { collectUsage } from "../src/usage-view.ts";

const rawUsage = {
  input: 3, output: 5, cacheRead: 8, cacheWrite: 0, totalTokens: 16,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.009 }
};
const call = (role: string): SideCall => ({
  role, model: "p/m", cost: rawUsage.cost.total, input: rawUsage.input, output: rawUsage.output,
  cacheRead: rawUsage.cacheRead, cacheWrite: 0, at: 0,
  native: { provider: "p", model: "m", usage: rawUsage }
});

test("advisor and commit use one native usage record per actual attempt without an in-memory duplicate", () => {
  const records: Array<{ type: string }> = [];
  const side = new SideUsage({ appendUsage(record: object) { records.push({ type: "usage", ...record }); } } as never);
  side.add(call("advisor"));
  side.add(call("commit"));
  assert.deepEqual(records, [
    { type: "usage", kind: "advisor", provider: "p", model: "m", usage: rawUsage },
    { type: "usage", kind: "commit", provider: "p", model: "m", usage: rawUsage }
  ]);
  assert.deepEqual(side.all(), []);
  side.clear();
  const stats = collectUsage(records, side.all());
  assert.equal(stats.total.cost, rawUsage.cost.total * 2, "replayed branch entries still count once");
  assert.deepEqual(stats.side.map(({ label, calls }) => [label, calls]), [["advisor → p/m", 1], ["commit → p/m", 1]]);
  assert.equal(stats.prompts, 0);
  assert.equal(stats.responses, 0);
});

test("older Pi falls back in memory and does not persist or replay native usage", () => {
  const side = new SideUsage();
  side.add(call("advisor"));
  assert.equal(collectUsage([], side.all()).total.cost, rawUsage.cost.total);
  side.clear();
  assert.equal(collectUsage([], side.all()).total.cost, 0);
});

test("late side call cannot be written to a different branch or session", () => {
  let session = "first", leaf = "start";
  let branch = [{ id: "start" }];
  const records: object[] = [];
  const side = new SideUsage({ appendUsage(record: object) { records.push(record); } } as never);
  const sink = side.scoped({ sessionManager: { getSessionId: () => session, getLeafId: () => leaf, getBranch: () => branch } } as never);
  leaf = "descendant";
  branch = [{ id: "start" }, { id: "descendant" }];
  sink.add(call("advisor"));
  leaf = "sibling";
  branch = [{ id: "sibling" }];
  sink.add(call("advisor"));
  session = "second";
  leaf = "start";
  sink.add(call("commit"));
  assert.equal(records.length, 1);
});

test("session listing passes the actual custom directory only when Pi exposes it", async () => {
  const calls: unknown[][] = [];
  const list = (async (...args: unknown[]) => { calls.push(args); return []; }) as Parameters<typeof listProjectSessions>[1];
  const manager = { directory: "/custom/pi/sessions", getCustomSessionDir() { return this.directory; } };
  await listProjectSessions({ cwd: "/repo", sessionManager: manager } as never, list);
  await listProjectSessions({ cwd: "/repo", sessionManager: { getCustomSessionDir: () => undefined } } as never, list);
  await listProjectSessions({ cwd: "/repo", sessionManager: {} } as never, list);
  assert.deepEqual(calls, [["/repo", "/custom/pi/sessions"], ["/repo"], ["/repo"]]);
});
