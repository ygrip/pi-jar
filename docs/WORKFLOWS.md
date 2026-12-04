# Workflows

pi-jar adds four agent workflows on top of Pi. Each is enforced with Pi's public extension API — active tool sets, `tool_call` guards, hidden context messages, the `agent_before_settle` continuation boundary, and session entries — rather than by prompting alone.

## Plan mode

### Lifecycle

```text
/plan ──▶ read-only tools + plan role ──▶ agent explores
            │                                  │
            │                  writes $TMPDIR/pi-jar/plans/<session>/<slug>-plan.md
            │                                  │
            │                   jar_plan_submit({ path }) ──▶ validate ──✗──▶ missing sections returned
            │                                  │ ✓
            ▼                                  ▼
   turn ended without submit          plan view (after the run settles)
   → hidden reminder (≤ 2/prompt)      approve │ compact+approve │ refine │ stop
                                               ▼
                         persist stable goal requirements and full approved plan,
                         restore tools/model, then continue in goal mode
```

### Enforcement

| Mechanism | Detail |
| --- | --- |
| Active tools | Current tools ∩ `read, bash, grep, find, ls, jar_ask`, plus `write`, `edit`, `jar_plan_submit`. The previous set is restored exactly on exit. |
| `tool_call` guard | Unknown tools fail closed. `bash` must pass the read-only allowlist (no redirection, substitution, globbing or mutating git/find flags). `write`/`edit` must target a `.md` file whose real path (after resolving symlinks on the nearest existing ancestor and on the file itself) is inside the session's plan directory. |
| Hidden context | Each run gets `[PI-JAR PLAN MODE · READ ONLY]` with the plan directory, the template and the rule to end with `jar_plan_submit`. It is filtered out of context once plan mode ends. |
| Submission | `jar_plan_submit` reads at most 64 KB, strips control sequences, requires one `#` title and `## Context`, `## Approach` (with numbered/bulleted items or step headings), `## Critical files` and `## Verification`. Success ends the turn (`terminate`). |
| Checklist scope | The approach preserves numbered items, bullets and leaf step headings in document order. A heading containing tasks groups them; write each deliverable as its own list item. Fenced examples are ignored. Plans over the checklist limit, separate Approach sections, or step titles that collide in the checklist are rejected. The managed path writes the requirement scope to the goal journal before dispatch, independently of scratch checklist capacity. |
| Reminder | `agent_before_settle` appends a hidden reminder and continues once — at most twice per user prompt — when a completed turn did not submit. Never after an interrupt or error, and never on top of another extension's continuation. |

### Plan view

`openPlanView` renders a full-height overlay using the shared split frame:

- Left: table of contents from ATX headings (fenced code ignored). A single `#` title becomes the header; content before the first heading is an **Overview** entry; `###` entries are indented. Width is `clamp(round(w × 0.26), 18, 32)`; below 64 columns the sidebar collapses into a `‹ n/m heading ›` pager.
- Right: the selected section and its subsections rendered with Pi's markdown renderer, scrollable independently.
- Bottom: actions and the **continue with** role chip (cycles through assigned roles in `cycleOrder`).
- The view handles clicks and wheel only; press/drag/release fall through to Pi so text selection and copy-on-select keep working.

State (`pi-jar.plan` entries, v2: `enabled`, `steps`, `text`, `path`, `title`) follows the session branch; v1 entries still restore.

## Goal mode

An approved `/plan` starts a bounded goal with the reviewed document and its own stable requirements (`R1`, `R2`, …). `/goal <outcome>` seeds one requirement with the full objective; use a reviewed plan for multiple requirements. Goals accept up to 1024 characters and reject oversized input. The footer intentionally uses a shorter preview; `/goal status` displays the full text and scope. `jar_todo` remains scratch space and cannot satisfy, erase, or rewrite these requirements.

- **Implement:** call `jar_goal ready` for each implemented requirement. It means ready to audit, not verified. Prepare the clean candidate commit before marking the last item ready, and only commit if the user authorized it. Otherwise report that the user must provide or authorize the commit.
- **Approve checks:** while idle, use `/goal check R1 ["npm","test"]` to approve a fixed executable and arguments for the requirement. Repeat for each requirement. This human authorization is stored in the goal journal and reused on resume; don't put secrets in argv. Choose a check that actually exercises its requirement. If setup is needed, commit a trusted bootstrap/check wrapper (for example, `scripts/verify.mjs`) and approve its exact argv, such as `/goal check R1 ["node","scripts/verify.mjs"]`. The wrapper can run a deterministic install followed by tests using fixed argument arrays and `shell: false`; both run inside the detached checkout under the same bounded deadline. Do not copy `node_modules`, virtualenvs, generated files, or other mutable ignored state from the normal checkout. Review the wrapper and lockfile before authorizing it.
- **Audit:** the model can inspect with `read`, `grep`, `find`, `ls` and use scoped `jar_goal` actions, but cannot invoke shell, delegation, writes, or unknown tools. `jar_goal verify` runs only the approved argv, without a shell, with bounded time/output and a clean Git HEAD checked out in a disposable detached worktree. It preserves the Pi working directory relative to the repository root, so nested projects run their checks from the corresponding detached subdirectory. The check is isolated from normal checkout writes, **not** an OS security sandbox: approve only trusted commands and repository code. Verification is currently POSIX-only and does not auto-commit changes. Invalid or ineligible candidates are precondition failures; worktree, spawn, timeout and cleanup failures are infrastructure failures; a nonzero approved check is a check failure. A failed or stale check cannot be reported as passed.
- **Completion:** `jar_goal complete` accepts only the current receipt IDs, one per requirement, all bound to the same current clean commit. If a check is missing or a clean commit isn't available, the agent must report the blocker. An audit gap opens the original requirement (and may add a new one) while the rest of that audit invocation stays read-only.
- **Resume:** `/goal resume` works for a paused or reopened idle goal and avoids issuing another request while Pi is busy or a goal continuation is queued. No continuation after abort or persistence failure. A normal assistant-final turn gets a user-like draft; if Pi rejects it after validation, the goal pauses with a visible reason. The round cap defaults to eight per user message. Role diagnostics show the actual provider/model/effort and when a configured route fell back or was unavailable.

The goal journal replays scoped state, approved checks, and commit receipts independent of the scratch checklist. Older session entries remain readable, but when resumed they start from the objective as an unverified requirement.

## Model roles

Resolution for a role name:

1. Merge global (`<agent dir>/pi-jar-roles.json`) and project (`<cwd>/.pi/pi-jar-roles.json`) roles; project wins per role.
2. If the spec is `@other[:effort]`, remember the effort (first one wins) and follow `other`; stop after five hops or on a cycle.
3. A `provider/model[:effort]` spec resolves through Pi's model registry.
4. For an assigned role, activation tries the primary then that role's configured fallback specs in order. Delegated agents also choose the first currently available candidate. An explicit empty project fallback list disables the inherited global list.
5. An unassigned role "follows the current model" (activating it only labels the footer).

`activateTemporary(role)` returns a restore function that puts back the previous model, effort and active role — used by plan mode (`plan`), approved-plan execution (`implement`), goal rounds (`implement` / `advisor`).

Manual choices win: a model or effort you select yourself (model picker, cycling, `/thinking`) while a temporary role is applied cancels that role's restore, so leaving plan mode or finishing a goal round never overrides it. pi-jar's own switches are not counted as manual.

## Advisor

- Context sent: the newest conversation (≈24k characters; tool results truncated to 1.2k each) plus `git status --short --branch` and `git diff --stat HEAD` (≤4k). No tools run on the advisor's side.
- `jar_advisor` returns the advice as the tool result. `/advisor [focus]` and the failure gate deliver a visible `pi-jar.advisor` message (steered into a running turn, or queued for the next one when idle).
- Loop gate: the same tool and input three times within the last eight calls blocks that call and returns the advice as the block reason. Failure gate: three failing tool results in a row. Both share a budget of two consultations per user prompt and are reset by your next message.
- The advisor model comes from the `advisor` role; unassigned, it is the current model with a fresh context.

## Commit

`/jar commit [note]` reads the staged diff (≤60k characters) and the last eight commit subjects, asks the `commit` role (or the current model) for a message in the same style, and opens it in an editor. Saving commits with `git commit -F`; an empty message cancels. With nothing staged it offers `git add -A`. It never pushes.

## Usage and context panel

- Usage totals come from the assistant messages on the active branch plus advisor and commit calls. On Pi 1.8 those side calls are recorded natively on the owning branch; Pi 1.5 uses the bounded session-local fallback. Child usage stays on child sessions rather than being recorded a second time on the parent. Limit bars use the quota lookup that feeds the footer.
- Context parts are estimated at ~4 characters per token (images ≈1.6k tokens) and scaled to the provider-reported total when known. The autocompact buffer is Pi's compaction reserve (`compaction.reserveTokens`), or 0 when compaction is off. Context files and skills are the ones the last prompt used.

## Next-prompt suggestions

- The `jar_suggest` tool is active only while the pi-jar composer and the suggestions setting are on.
- Its prompt guidelines ask the agent to call it once, last, when a request is finished; the result ends the turn, so it costs no extra model round.
- If a completed turn did not suggest, a single hidden reminder asks for one (never while plan or goal automation owns the next step, and never after an interrupt).
- The suggestion is sanitized to one line (≤ 160 characters) and kept in memory only. It is cleared by your next prompt, a new run, typing, or branch navigation.

## Task tracking discipline

- `jar_todo write` is the normal way to establish the checklist for a new multi-step request. It represents the complete current plan, so completed work from an earlier request is naturally dropped.
- `update` changes one stable task id while preserving omitted fields and subtasks. `remove` deletes one task tree.
- `append` is for genuinely new work introduced while an existing checklist is still active, especially user steering or an added requirement. When the current checklist is already fully completed, start a fresh list with `write` instead of appending.
- `start` and `done` deliberately return/render only the single task they changed. Their structured result still carries the bounded checklist (the full list inside subagents) so parent/subagent progress mirroring remains accurate.
- Exactly one leaf task may be `in_progress`; starting another leaf parks the previous one. Parent status is derived from its subtasks.

## Change review

- A `tool_call` hook records a file's content right before the agent's **first** `edit` or `write` to it (project files only, up to 200 files, 1 MB each, text only). Later edits keep that baseline, so the review always shows everything since the agent started on the file.
- `/diff` (or <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>D</kbd>) compares the baseline with the file on disk using a line diff with 3 lines of context by default (`←`/`→` change it, up to the whole file). Files that are back to their baseline drop out.
- **Accept** forgets the baseline. **Revert** writes the baseline back (or removes a file the agent created) after a second key press to confirm. Errors are reported and the file stays listed.
- Baselines live in memory for the session; changes made through `bash` or by you are not tracked.
- **Subagent edits** join the same review in two ways. Retained `worktree` writers remain isolated while working, idle or paused. Only `jar_subagent stop` finalizes them: pi-jar verifies that each parent target still equals the private baseline snapshot, copies reviewable safe results back, then captures/marks those parent files in the normal `ChangeTracker`. The deprecated one-shot `write: true` shared-workspace mode keeps its older `PI_JAR_BASELINE_DIR` bridge for compatibility.

## Background shells

```text
jar_shell start {command, watch: "ready|error"}  →  s1 running
      ↓ output (ANSI stripped, last 2000 lines)
watch matches  or  process exits  →  pi-jar.shell message  →  agent wakes (or it is queued)
```

- Background jobs use Pi's configured shell and native command transport when available (including Git Bash's environment transport in Pi 1.8). On Linux/macOS Pi normally uses the configured POSIX shell. If native discovery is unavailable on Windows without a configured shell, the fallback is Windows PowerShell; use PowerShell syntax in that case. A broken explicit shell configuration is reported rather than silently changed.
- `timeoutMs` limits the job's runtime (1 ms to 24 hours); `waitMs` limits only that tool call. Esc stops the wait, not the job. Output is decoded incrementally and bounded even if a child writes a long line or holds its output pipes open.
- `kill` attempts to stop the POSIX process group or the Windows process tree while the leader is still alive. A process that detaches or outlives a Windows leader may require manual cleanup; Pi Jar does not signal a potentially recycled PID. At most 8 jobs run at once; the 20 most recent are kept.
- A watch fires once per shell. With `notify: false` nothing wakes the agent; it can still read `output`.
- In goal mode, starting a shell with a non-read-only command counts as a change and needs an open task, like `bash`.

## Subagents

- The main agent is the **moderator** while a retained fleet exists. A hidden bounded context lists the fleet and tells the parent to decompose, route, peek, steer, resolve disagreements and synthesize instead of duplicating a worker's task. The optional `moderator` role gives this purpose a configurable model without forcing a model switch.
- `jar_delegate` shares a session-wide **Max subagents** setting in `/jar settings`: exactly 2, 4, 6, 8 or 16, default 4. All retained live children (including idle/paused and live legacy one-shots) count; the moderator does not. Concurrent/reentrant batches reserve capacity atomically and reject over-cap requests before any launch. Lowering the limit preserves the fleet and prevents further spawning until room is available. `scout` runs `pi --mode rpc --no-session`, is read-only and defaults to the `scout` role. `fork` uses `--fork <parent-session>`, is read-only and defaults to `reviewer`. `worktree` uses the same real context fork, defaults to `worker`, and runs in a detached disposable Git worktree. Explicit `task.role` overrides those defaults; each role uses its primary/fallback candidates before falling back to the parent's current model.
- Retained children do not exit on `agent_settled`. They become `idle`, keeping the same RPC process and model context. `jar_subagent pause` sends `clear_queue` + `abort` and leaves the agent `paused`; `resume` sends a new prompt to that same child. `steer` redirects a working child. `ask` pauses an active task, crosses a settled boundary, then starts a compact BTW-only prompt, so the old task report cannot be mistaken for the answer. It preserves the prior paused state and assigned scope for later resume.
- `jar_subagent peek` is the moderator's cheap status surface and reads only task progress from memory: key, name, state, done/total checklist leaves, the in-progress task, current activity and the next three open tasks (no git, transcript or report reads). `stop` is destructive/final: abort an active operation if necessary, close the child, return a handoff (workspace, changed/applied files, remaining work, last report), and finalize safe worktree changes.
- The moderator never has to poll: settled turns and `pause`/`ask`/`stop` completions wait in pi-jar's own queue, never Pi's irrevocable follow-up queue. While the moderator is running they are coalesced into one visible `pi-jar.subagent` message (their `peek` progress plus the turn's report, clipped to 1200 characters) at the next turn boundary, so the final answer already reflects them instead of being followed by a fresh wake-up. Only events arriving while the moderator is idle wake a turn; an interrupted run keeps them for the next prompt. The message renders as a one-line summary (expand for the report). `pause`, `ask` and `stop` drop queued turn reports for the agent they control.
- Nothing in the moderator path waits unbounded. `jar_subagent` returns as soon as the tool call is aborted (the child keeps its state); `pause` reports "not settled yet" after 15 s if the child ignores abort and still pauses when it settles; a working child that sends no RPC event for 10 minutes is killed as hung. After a child exits, its stdio gets 2 s to drain: a grandchild (MCP server, shell) that inherited the pipes cannot keep `stop` or session shutdown waiting for `close`.
- Worktree setup snapshots the exact starting workspace: `HEAD` plus tracked dirty changes and non-ignored untracked files are committed only inside the detached worktree. The worktree persists across idle/pause/resume. On stop, the parent target must still byte/mode-match the snapshot and the change must be trackable by `/diff`; otherwise nothing is overwritten and the workspace/error is reported. Conflicted workspaces survive report-history trimming; after resolving parent drift, retry `stop`. Finalization waits for RPC stdio closure. Snapshot blobs preserve filesystem bytes without executing clean/smudge filters or hooks. The path guard handles Pi path normalization, rejects lexical/symlink/dangling-link escapes and Git control metadata, checks read-tool filename fallbacks (NFD, curly apostrophes, AM/PM spaces), and rechecks both source and destination ancestors during reconciliation. All replacements/rollback backups are prepared before parent mutation; failed multi-file application restores earlier files. Exceptional rollback failures explicitly report actual applied paths for recovery. Worktree children receive only `read,edit,write,grep,find,ls,jar_todo,jar_discuss`; shell tools are absent. This is filesystem-write isolation, not a network/process sandbox.
- `jar_discuss` gives moderator and children a session-scoped structured paper. `ask` appends a question with stable id/from/to fields and `answer` references the question id (validated under the same lock as the write); both reply with the new id only, never echoing the text. Each process keeps an in-memory read cursor (the highest entry id it has been shown, reset when the paper path changes). `list` returns only unseen entries written by others — the newest that fit a 4000-character reply, each clipped to 400 characters, stating how many older entries it omitted — and advances the cursor; with nothing new it replies `No new entries (latest dN).` `since: "d12"` lists everything newer than that id instead (`since: "d0"` rereads the whole paper) and `questionId` reads one thread in full without moving the cursor. An `ask`/`answer` reply attaches unseen entries (≤1000 characters) only when all of them are relevant to the caller — answers to its questions or questions addressed to it — otherwise it adds `(N new entries; list to read)` and leaves the cursor alone, so nothing is skipped. Text is capped at 1600 characters per entry, at most 64 entries are retained, and the compact UTF-8 JSON paper is strictly bounded to 64 KiB with oldest-entry eviction and atomic rewrites. The file lock waits by yielding to the event loop (at most ~1 s), never blocking the UI. It is intentionally for terse inter-agent Q/A rather than another transcript; agents are told not to poll it.
- Fork/worktree children inherit the parent model conversation but reset pi-jar goal/plan/todo automation. All child modes inherit explicit extension flags, set `PI_JAR_CHILD=1` to prevent recursive delegation, and share the discussion-paper path/name through environment variables.
- Progress (current tool, streaming text, tools used, turns, cost) stays in the activity view. Retained `idle` and `paused` agents remain visible in the footer/activity fleet; the newest eight ordinary retired reports remain for review, while unresolved private workspaces remain recoverable until explicit finalization/session cleanup. `s` in the activity view still steers a working subagent and `x` stops the selected agent through the same registry.
- The deprecated `write: true` mode remains a one-shot shared-workspace compatibility path. New delegated implementation should use `mode: "worktree"`.

### Exceptional agent council

`jar_council` is **not** a default decomposition or decision tool. The moderator must supply `complexity: "super-complex"`, a concrete complexity justification, the persistent issue, at least two distinct failed approaches with evidence, and 2–8 uniquely identified options with tradeoffs. These gates are runtime-validated in addition to prompt guidance; the moderator is responsible for truthful evidence.

- Nominate relevant idle/paused **scouts** with `agents`, and set the total electorate with `voters` (default 4, or 2 at a cap of 2; always bounded by the configured cap). Forks, writable workers, busy agents and duplicate nominations are rejected. Reuse preserves context; prefer fresh scouts if discussion history could bias a ballot.
- Unfilled seats spawn fresh read-only scouts through the normal delegate controller. The same session-wide capacity applies; the moderator must explicitly stop unneeded agents if there is no room. Voting never silently kills existing workers. Scouts spawned for the round are retired once it ends, so they never keep holding pool slots; nominated scouts stay retained.
- Each voter checks the evidence briefly and independently and returns one nonce-bound option ID with a rationale (at most 600 characters; failure reasons 200). Voters are instructed not to use shared discussion. Results are collected before any tally is exposed; malformed/stale/missing/error ballots are recorded, never inferred. A round has a 10-minute ballot deadline: unfinished voters are cancelled and recorded as failures (a nominated scout cancelled this way is retired), so a hung voter can never hold the round open.
- A **strict majority** means more than half of **all invited voters**, with at least two valid ballots. The largest plurality is not a majority. Missing ballots do not reduce this denominator or allow a single response to decide.
- Ties, plurality without majority, and insufficient ballots return `needs-user`. The leading options are presented to the user with their evidence/tradeoffs in the TUI question picker, including custom/chat/cancel paths. In RPC, the moderator must use `jar_ask` before proceeding. Recommend the most plausible option from actual evidence; do not fabricate numerical probabilities or silently break a tie.
- A majority is a recommendation, not permission to execute dangerous work. The tool never implements the selected option, and ordinary safety/user-approval requirements remain in force. Only one round may run at a time; abort invalidates incomplete results.

## Sessions and prompt history

- The welcome loads the three most recent sessions for the project (excluding the current one and empty ones) in the background, reading each file (up to 8 MB) for its latest pi-jar goal and plan title.
- Clicking a recent row stages `/jar resume N` in the composer (switching sessions needs a command); `/jar resume` alone opens the searchable picker.
- <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>H</kbd> collects every user prompt in the current session file (all branches, newest first) plus the opening prompt of up to 50 recent sessions, deduplicated, and fuzzy-filters as you type.
