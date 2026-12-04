import assert from "node:assert/strict";
import test from "node:test";
import { extractApproachSteps, seedApprovedPlanTodos, validatePlanDocument } from "../src/plan-utils.ts";
import { MAX_TODOS, TodoStore, type TodoEvent } from "../src/tasks.ts";

const document = (approach: string) => [
  "# Ship change", "## Context", "Implement the full plan.",
  "## Approach", approach, "## Critical files", "- src/index.ts",
  "## Verification", "- npm test"
].join("\n");

test("all approved P0/P1/P2 items are extracted and seeded in one write", () => {
  for (const input of [
    "1. P0: Implementation\n- P1: **Integration**\n* P2: Documentation",
    "- [x] P0: Implementation\n+ P1: Integration\n- P2: Documentation",
    "1. P0: Implementation\n2) P1: Integration\n3. P2: Documentation"
  ]) {
    const plan = document(input);
    assert.equal(validatePlanDocument(plan).ok, true, input);
    const steps = extractApproachSteps(plan);
    assert.deepEqual(steps, ["P0: Implementation", "P1: Integration", "P2: Documentation"]);
    const events: TodoEvent[] = [];
    const store = new TodoStore((event) => events.push(event));
    assert.equal(seedApprovedPlanTodos(store, plan, steps), undefined);
    assert.equal(events.length, 1);
    assert.deepEqual(store.all().map(({ title, status }) => [title, status]), steps.map((step) => [step, "pending"]));
    const reopened = new TodoStore(() => assert.fail("a repeated approval should not reseed the same plan"));
    reopened.restore(events.map((data) => ({ type: "custom", customType: "pi-jar.task", data })));
    assert.equal(seedApprovedPlanTodos(reopened, plan, steps), undefined);
    assert.deepEqual(reopened.all(), store.all());
  }
});

test("mixed phases retain list items, nested steps, and leaf headings in document order", () => {
  const plan = document([
    "1. Check baseline",
    "### P0: Runtime", "- Add service wiring", "  1. Add wiring regression",
    "#### P0 verification", "+ Run the smoke test",
    "### P1: Integration", "Run it in the clean environment.",
    "### P2: Documentation", "1. Update the installation guide"
  ].join("\n"));
  assert.equal(validatePlanDocument(plan).ok, true);
  assert.deepEqual(extractApproachSteps(plan), [
    "Check baseline", "Add service wiring", "Add wiring regression",
    "Run the smoke test", "P1: Integration", "Update the installation guide"
  ]);
});

test("fenced examples do not create tasks or satisfy plan validation", () => {
  const example = ["\`\`\`markdown", "- Fake action", "### Fake step heading", "\`\`\`"].join("\n");
  assert.equal(validatePlanDocument(document(example)).ok, false);
  assert.deepEqual(extractApproachSteps(document(example)), []);
  const plan = document("1. Real action\n" + example + "\n- Another real action");
  assert.equal(validatePlanDocument(plan).ok, true);
  assert.deepEqual(extractApproachSteps(plan), ["Real action", "Another real action"]);
});

test("rejects over-capacity scope, collapsed titles, and duplicate approach sections", () => {
  const items = Array.from({ length: MAX_TODOS }, (_, index) => `- Item ${index}`).join("\n");
  assert.equal(validatePlanDocument(document(items)).ok, true);
  const large = document(items + "\n- Another item");
  assert.match(validatePlanDocument(large).problems.join("; "), /at most 50/);
  assert.equal(extractApproachSteps(large).length, MAX_TODOS + 1);
  const sharedPrefix = "Same first 120 characters ".repeat(6);
  assert.match(validatePlanDocument(document(`- ${sharedPrefix} A\n- ${sharedPrefix} B`)).problems.join("; "), /distinct/);
  assert.match(validatePlanDocument(document("- First\n## Approach\n- Second")).problems.join("; "), /multiple Approach/);
});

test("unrelated completed todos do not stand in for new plan requirements", () => {
  const store = new TodoStore(() => {});
  assert.equal(store.write([{ title: "Implement", status: "completed", details: "Unrelated work" }]), undefined);
  assert.equal(seedApprovedPlanTodos(store, document("- Implement"), ["Implement"]), undefined);
  assert.deepEqual(store.all().map(({ status }) => status), ["completed", "pending"]);
});

test("a full checklist or failed journal write never leaves a partially seeded plan", () => {
  const plan = document("1. P0: Implement\n2. P1: Verify");
  const steps = extractApproachSteps(plan);
  const store = new TodoStore(() => {});
  for (let i = 0; i < MAX_TODOS - 1; i++) assert.ok(store.add(`Existing task ${i}`));
  const before = store.all();
  assert.match(seedApprovedPlanTodos(store, plan, steps) ?? "", /At most 50 tasks/);
  assert.deepEqual(store.all(), before);

  const unsaved = new TodoStore(() => { throw new Error("storage unavailable"); });
  assert.match(seedApprovedPlanTodos(unsaved, plan, steps) ?? "", /Could not save/);
  assert.deepEqual(unsaved.all(), []);
});
