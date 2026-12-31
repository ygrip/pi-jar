# pi-jar

A warm, role-aware TUI and workflow extension for [Pi](https://github.com/earendil-works/pi). pi-jar turns the terminal into a more expressive agent workspace with a living pixel-fire welcome, an adaptive composer, switchable **profiles**, first-class **plan**, **goal** and **role** workflows, tracked tasks, reviewable changes, background shells and parallel subagents.

> Requires Pi **1.5.0+** (`@earendil-works/*` 1.x). Native provider/credential APIs handle account routing and locked OAuth refresh; Pi 1.5 remains the minimum; Pi 1.8 adds native advisor/commit usage records and custom session-directory discovery. The explicit compatibility matrix includes Pi 1.5, 1.8 and 1.11; Pi 1.11 additionally exposes provider-reported OpenAI reasoning removal diagnostics where supported.

**Read the guide:** [Pi Jar: Making Pi My Own Agent Workspace](https://readynaz.com/blog/post/pi-jar-0-2-0/) (historical 0.2.0 walkthrough), and the [Pi Jar project overview](https://readynaz.com/portfolio/pi-jar/).

## Why Pi-Jar?

**Pi-Jar** is a play on **pijar**, an Indonesian word for a glow or shining light. **Pi** refers to the coding agent this project extends; together, the name evokes *pijar*: a small light that helps illuminate the work in your terminal. The flame imagery and Ember mascot carry that idea through the interface.

## See it in action

![pi-jar 0.3.0: logo, profile switching, welcome dismissal, jar_ask choices, bouncing Ember and split diff](https://raw.githubusercontent.com/ygrip/pi-jar/main/docs/assets/pi-jar-demo.gif)

[Watch the cinematic 77-second MP4](https://github.com/ygrip/pi-jar/blob/main/docs/assets/pi-jar-demo.mp4) for sharper text and the original soundtrack. The GIF is a shorter, silent preview. See actual profile switching, the welcome disappear after sending a prompt, and `jar_ask` choices. Terminal views are the real pi-jar TUI; model replies are scripted locally, and task, plan, code-change, mascot-reaction, idle-age and agent data are offline fixtures—not autonomous model execution. Recorded with isolated settings and no personal credentials, then framed with [fframes](https://fframes.studio). Details: [docs/SHOWCASE.md](docs/SHOWCASE.md).

## Highlights

| Area | What you get |
| --- | --- |
| **Welcome** | A natural pixel flame (rounded base, swaying tip, wisps, embers and sparks) over a large `π`; a large, flame-colored welcome message up top; a live card with project, git, session, plan, goal, tasks and roles; clickable actions (fullscreen) or keyboard hints (regular mode). |
| **Composer** | Rounded input that grows with your draft (up to ~60% of the terminal), click-to-place cursor in fullscreen, dim **next-prompt suggestions** you accept with <kbd>Tab</kbd>, and **Ember** — a tiny flame mascot in your theme's accent color that blinks, hops with eased timing, focuses, dozes and reacts. While the agent works, the elapsed time and Ember keep moving even during silent reasoning, at a cadence bounded by session size. |
| **Plan mode** | Read-only exploration; the agent must write a structured plan file and submit it. You review it in a split view (headings on the left, section on the right) and approve, compact-and-approve, refine or stop. |
| **Goal mode** | Set an outcome; the agent must break it into tracked tasks and keeps working until they are done, then an **auditor** pass verifies the goal before it can be marked complete. |
| **Roles** | Named model roles (`default`, `smol`, `slow`, `plan`, `implement`, `advisor`, `moderator`, `scout`, `worker`, `reviewer`, `task`, `commit`, plus your own) with aliases, effort, per-role fallback models and project overrides. |
| **Accounts** | Opt-in same-provider account routing: sticky, round-robin or quota-first, profile allowlists, native OAuth refresh, shared quota/cooldown metadata, persistent session identity, and explicit fresh-session handoff instead of unsafe cross-account retry. Roles and model IDs stay unchanged. [Setup and limits](docs/MULTI_ACCOUNT.md). |
| **Advisor** | A second-opinion model: the agent calls `jar_advisor` when you ask or after two failed attempts, `/advisor [focus]` asks on demand, and opt-in automatic gates consult it when the agent repeats the same tool call or keeps failing. |
| **Usage & context** | The footer shows session cost; `/usage` includes advisor and commit calls, with per-model tokens and plan-limit bars with reset times. `/context` draws a grid of what fills the context window, with a per-file, per-skill and per-tool breakdown; `/cache-breaks` names the tool, system section or message whose change forced a costly prompt-cache rewrite. |
| **Commit** | `/jar commit [note]` drafts a message for the staged changes with the `commit` role, lets you edit it, then commits (never pushes). |
| **Tasks & questions** | A Claude/omp-style `jar_todo` checklist with subtasks and per-task progress that the agent maintains itself, and `jar_ask` structured questions with options, multi-select and free-form answers. |
| **Change review** | Every file the agent or its editing subagents change is remembered as it was; `/diff` (<kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>D</kbd>) shows changed files (each counted once) next to a colored diff, with accept or revert per file or all at once. |
| **Background shells** | `jar_shell` runs dev servers, watchers and long tests in the background; watch/exit events wake an idle agent or reach it at the next safe turn boundary. Completion status appears immediately in the UI even during model reasoning. Running shells get a footer row; click it (or <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>A</kbd>) to tail or kill them. |
| **Subagents** | The main agent becomes a moderator over a configurable retained pool (2, 4, 6, 8 or 16; default 2, or 4 in an opt-in Swarm profile). It identifies substantial independent tasks before implementation and delegates when parallel ownership saves work, without requiring guessed tool-call counts. Use `scout` for external research, `fork` for contextual read-only review, and `worktree` for isolated implementation. `jar_delegate` starts `scout`, `fork` or sandboxed `worktree` agents and returns immediately, so the main agent can keep responding to user steering; Pi RPC event-bus messages deliver initial and resumed turn completions without polling. `jar_subagent` peeks, steers, asks BTW questions, pauses, resumes and stops them. Workers can exchange bounded structured Q/A through `jar_discuss`; worktree changes reach `/diff` only when the moderator stops a worker. |
| **Sessions & history** | Recent sessions (with their goal and plan) on the welcome card, one click from resuming; <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>H</kbd> searches earlier prompts; pasted images show as chips under the composer. |
| **Footer & themes** | Responsive footer (model, effort, session, cwd, context, RAM, cost, quota, goal, roles, branch, live subagents and shells) with unicode, [Nerd Font](https://www.nerdfonts.com) or ascii icons, and seven dark themes. |

## Install

```bash
pi install npm:pi-jar
```

Or track the repository directly with `pi install git:github.com/ygrip/pi-jar`.

Restart Pi, then pick a theme with `/settings`: `pi-jar-dark`, or `pi-jar-dark-<accent>` (`gray`, `pink`, `teal`, `azure`, `violet`, `amber`). For the closest match set your terminal background to `#0B1018` (Pi themes cannot change the terminal's own background).

Loading only `--extension ./extensions/index.ts` does not register the bundled themes; install the package or also pass `--theme ./themes`. Do not load pi-jar twice.

### Mouse, clicks and copy-on-select

Pi only delivers mouse events in its **fullscreen** TUI mode. In regular mode the terminal owns scrollback and selection, so pi-jar shows keyboard shortcuts instead of buttons.

- Turn it on in **`/jar settings` → Pi → Mouse clicks** (writes Pi's `tuiMode`; restart Pi), or start with `pi --tui-mode fullscreen`.
- In fullscreen, selecting text copies it automatically (**Pi → Copy on select**, on by default). pi-jar's own views never capture drags, so selection works over the welcome, composer, plan view and dialogs.
- In regular mode, use your terminal's own copy-on-select option if it has one.

### Multiline prompts: Shift+Return and Ctrl+J

**Enter sends; Shift+Return inserts a newline. Ctrl+J is Pi's existing default newline alternative**, useful when a terminal does not distinguish Shift+Return from Return. Pi-jar does not add or remap either binding. The composer displays your configured newline shortcuts, including the Ctrl+J fallback when enabled; `/hotkeys` lists the active bindings.

Pi 1.5 fixes Apple Terminal's local Shift+Return fallback for setups sending ESC + Return. Other terminals, IDE terminals, tmux, SSH, and WSL can still discard modifier information; an extension cannot recover Shift from an ordinary Return event. If Shift+Return still submits, use Ctrl+J and check [Pi's terminal setup guide](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/terminal-setup.md). Run `/jar composer keys` and follow the three key prompts to compare what Pi receives for Return, Shift+Return and Ctrl+J, without submitting any text to your session. Pi also supports the native trailing backslash + Return workaround when a terminal cannot distinguish Shift+Return. Report the resulting action labels, terminal/version, OS, Pi version, and whether `/jar composer off` changes the behavior. If both Return and Shift+Return resolve to submit, check `/hotkeys` and your terminal's modifier-key mapping; Pi-jar will not automatically remap the ambiguous input. Restore styling with `/jar composer on`.

## Commands and shortcuts

| Command | Purpose |
| --- | --- |
| `/plan [request]` | Enter plan mode (optionally sending the request). `/plan review` reopens the plan view; `/plan off` exits. |
| `/goal <outcome>` | Start goal mode. `/goal` edits, `/goal status`, `/goal pause`, `/goal resume`, `/goal clear`. |
| `/roles` | Role manager. `/roles set ROLE provider/model[:effort]\|@role [--project]`, `/roles clear ROLE`, `/roles <role>` activates, `/roles cycle`, `/roles list`. |
| `/profiles` | Create or switch profiles. `/profiles new` creates (name and theme, then roles), `/profiles <name>` switches. |
| `/advisor [focus]` | Ask the advisor for a second opinion on the current work; the answer joins the conversation. |
| `/usage` · `/context` | Usage (cost, tokens per model, plan limits) and context-window breakdown in one tabbed panel. |
| `/cache-breaks` | The panel's **Cache** tab: costly prompt-cache breaks in this session, what changed, tokens rewritten and the estimated extra cost. See [Cache break diagnostics](#cache-break-diagnostics). |
| `/jar commit [note]` | Draft a commit message for the staged changes with the `commit` role, edit it, and commit. Offers `git add -A` when nothing is staged. |
| `/jar` · `/jar settings` | Visual and workflow preferences. |
| `/jar status` | One-line status summary. |
| `/jar routing on\|off` | Enable account routing (sticky when previously off) or restore normal Pi authentication. `/jar routing status` shows current routing/account quota. |
| `/jar accounts` | OMP-style provider/account hub (also in `/jar settings` → Accounts → Manage accounts): searchable provider pools, account and quota status, switching/pinning, OAuth sign-in/out, routing policy, profile allowlist, and safe removal, all using Pi-native APIs. CLI: `list`, `login`, `login-device`, `logout NAME`, `add`, `mode`, `use`, `pin PROVIDER NAME`, `auto PROVIDER`. [Multi-account routing](docs/MULTI_ACCOUNT.md). |
| `/jar perf` | Long-session diagnostics on demand: branch entries, context sampling, parent and child RSS, retained/hibernated subagents and recovery worktrees, render requests vs. frames, shell output, discussion and quota cache. |
| `/jar tasks [list\|add\|done\|open\|edit\|delete]` | Searchable, scrollable checklist; ←/→ folds/unfolds subtasks. |
| `/jar tasks collapse\|expand\|toggle` · `/jar tasks scroll N` | Collapse/expand the compact task widget or scroll it by N rows. |
| `/jar history` | Read-only conversation timeline for the active branch. |
| `/diff` | Review, accept or revert the files the agent changed. |
| `/jar activity` · `/jar shells` | Subagents and background shells: live transcript/output, stop or kill. |
| `/jar resume [N]` | Resume recent session `N` from the welcome list, or pick one. |
| `/jar sessions [query]` · `/jar name <title>` | Search sessions with a details pane (prompt, messages, goal, plan) and switch; name the current one. |
| `/jar welcome` | Replay the welcome screen. |
| `/jar ask [question]` | Answer a question in a dialog and insert the answer into the editor. |
| `/jar accent [preset]` · `/jar footer` · `/jar icons [unicode\|nerd\|ascii]` | Switch a loaded accent theme; toggle footer fields; pick the icon set. |
| `/jar composer on\|off` · `/jar animations on\|off` · `/jar ui on\|off` | Toggle the composer, motion, or all pi-jar UI. |
| `/jar quota on\|off` | Session-only, read-only quota lookups for supported OAuth providers. Lookups start on session boundaries (startup, prompts, model changes) and when `/usage` opens, never from a render: at most one per provider every 5 minutes, and failures back off up to 30 minutes. |
| `/jar hub` | Open an installed task or subagent manager command. |
| `/jar demo` · `/jar reset` | Labeled sample roles in the footer / back to live data. |

| Shortcut | Action |
| --- | --- |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>S</kbd> | Open pi-jar settings |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Tab</kbd> | Cycle profiles (theme and model roles) |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>A</kbd> | Subagents and background shells (activity view) |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>R</kbd> | Refresh the welcome (new message and flame), or show it again |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>P</kbd> | Toggle plan mode |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd> | Cycle model roles (`cycleOrder`) |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>D</kbd> | Review agent changes (`/diff`) |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>H</kbd> | Search earlier prompts into the composer |
| <kbd>Tab</kbd> / <kbd>→</kbd> in an empty composer | Accept the dim suggestion into the input (it is not sent) |

### Set up multiple accounts

Open `/jar settings` → **Accounts** → **Manage accounts** to add provider accounts, sign in, and choose routing. Existing native Pi OAuth logins (including OpenAI Codex and Anthropic) are auto-linked as `pi-openai-codex` / `pi-anthropic` when available; no login or token migration is needed. Linked entries reuse Pi's primary credential store and cannot be signed out or removed by Pi Jar. New browser OAuth sign-ins open the system browser automatically, like native Pi, and show a compact clickable link in OSC 8-capable terminals (with the full URL only as a fallback on unsupported terminals). OAuth subscriptions can also be added separately by provider and account name:

```text
/jar accounts login openai-codex work
/jar accounts login openai-codex personal
/jar accounts mode sticky
```

For API-key accounts, set key variables in Pi's environment, then add references by variable name (never paste a key into the command):

```text
/jar accounts add openai work WORK_OPENAI_API_KEY
/jar accounts add openai personal PERSONAL_OPENAI_API_KEY
```

Routing defaults to off. Use **Accounts → Account routing policy** to enable sticky, round-robin, or quota-first initial selection. A routed session stays bound to its original authenticated account; use `/jar accounts handoff PROVIDER NAME` to confirm a blank new session without carrying old history. `/jar accounts usage` shows observed per-account usage and continuity diagnostics. Setup details and credential-safety guidance: [Multi-account routing](docs/MULTI_ACCOUNT.md).

## Local file links

Pi-jar resolves local Markdown links in assistant messages against the session working directory for terminal display. HTTP links and stored messages stay unchanged. Opening links still depends on terminal hyperlink support and your system's file handler.

## Popup navigation

Pi-jar questions (`jar_ask`) sit at the bottom above other pi-jar popups, which resume when the question finishes. Their compact option list supports ↑/↓ selection, PgUp/PgDn or wheel scrolling, and shows descriptions for the selected option only.

Pi-jar popups stay within the terminal viewport, including after resizing. Model, fallback, alias, theme and profile pickers filter as you type; use ↑/↓, PgUp/PgDn or the mouse wheel to move and Enter to choose. In Roles and Tasks, press `/` to search the full list, Enter to apply, and Esc while searching to clear it. Other pi-jar views support `/` to filter popup content (History and Changes retain their own search). Oversized popup chrome scrolls with the wheel or Ctrl+PgUp/PgDn.

The task widget starts collapsed to a one-line summary. In fullscreen, click its heading to expand/collapse and wheel-scroll the expanded list. It uses at most a quarter of the terminal height. In regular mode use `/jar tasks expand`, `/jar tasks collapse`, or `/jar tasks scroll N`; `/jar tasks` opens the full editor, where ←/→ folds/unfolds a parent's subtasks.

## Profiles

Profiles keep separate themes, appearance settings, and model-role configurations. **Default** preserves your existing setup.

Run `/profiles` (or `/jar settings` → **Profiles**, **Ctrl+Alt+S**) to create a profile or switch to one. `/profiles new` creates directly and `/profiles <name>` switches. Creating asks only for a name and a theme; the new profile copies the current profile's appearance and model roles. In a fresh, idle session pi-jar then switches to it and opens the roles manager so you can set its models; otherwise it tells you to switch in a fresh session and run `/roles`. Cancelling leaves your existing setup unchanged.

Press **Ctrl+Shift+Tab** to cycle profiles **only in a fresh, idle session**. Once the first prompt is sent, the session's profile is locked—even after the agent finishes—and restored when you resume it. Open a new session to switch. Active agents, subagents, and plan/goal workflows also block switching. Configure the selected profile's roles through `/roles`; changing one profile does not change another. The selected profile is remembered across restarts and shown on the welcome screen and beside the composer mascot: `mascot · (Profile) session_name`. Some terminals require an extended keyboard protocol to distinguish Ctrl+Shift+Tab.

## Welcome screen

The welcome stays until your first prompt, then dissolves (or hides immediately with motion off).

- **Flame** — one continuous flame with a rounded base and a tip that sways and licks, animated with smooth noise and drawn with half-block "pixels" in a ten-step ember→gold palette. Wisps break off the tip; embers and sparks rise from it. Every frame is deterministic per seed, so motion-off shows a frozen, still-lit flame. Terminals without 24-bit color get shaded blocks in theme colors. See [docs/FLAME.md](docs/FLAME.md).
- **Card** — `pi-jar` version, model, effort and active role; a large hopeful message; project + git branch/dirty; context, quota and cost; plan state; goal progress; open tasks with the next one; configured roles; live teammates (other extensions and `jar_delegate` subagents); and **RECENT** — the last three sessions with their goal and plan. Click a recent row (or run `/jar resume N`) to continue it.
- **Actions** — `[ ⚙ Settings ]  [ ↻ Refresh ]  [ ◆ Roles ]  [ ▤ Plan ]  [ ◎ Goal ]` in fullscreen (act on press). In regular mode the same row shows `ctrl+alt+s settings · ctrl+alt+r refresh · /roles · /plan · /goal`.

## Composer

- **Grows with your draft**: the input expands to about 60% of the terminal before it scrolls (overflow shows `↑/↓ N more` in the border).
- **Click to place the cursor** (fullscreen), including multi-line drafts. Autocomplete menus (including Pi's `@file` fuzzy search) render below the frame.
- **Image chips**: images you paste (<kbd>Ctrl</kbd>+<kbd>V</kbd>) or reference by path appear under the frame as `▣ pasted png · 1280×720 · 240 KB`.
- **Prompt history search**: <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>H</kbd> fuzzy-searches every prompt in this session and the opening prompts of recent ones; <kbd>Enter</kbd> puts the pick in the composer to edit. <kbd>↑</kbd>/<kbd>↓</kbd> still walks Pi's history.
- **Next-prompt suggestions**: when the agent finishes a request it proposes one likely next prompt (`jar_suggest`). It appears as dim ghost text in the empty input; <kbd>Tab</kbd> (or <kbd>→</kbd>, or a click on it) fills it in so you can edit and press <kbd>Enter</kbd>. Typing, sending, or a new run clears it. Toggle in settings.
- **Ember the mascot** is an original shaded flame pet: **11 × 10 pixels** packed into **11 columns × 5 terminal rows**: a round, cute ember with a curled flame tuft, small 1 × 2 bean eyes, pink blush and a tiny mouth. It uses [pixel-pet's real raster/half-block approach](https://github.com/Namenomeaning/pixel-pet), not a decorative text face. No upstream code/assets or image protocols are required.

  | Mood | When |
  | --- | --- |
  | idle / blink | waiting for you; blinks every few seconds |
  | happy / thinking | the agent is generating |
  | focused / curious | a tool is running / a dialog is open |
  | sleepy / error | idle for two minutes / a run failed |
  | proud / poked | a goal completed / you clicked the pet |

  Roomy terminals show the small pet above the composer, with a reserved mood-spark row: `zzz` when sleepy, `✦` on completion, and `?` while waiting. Happy, completed and poked moods squash and hop into the existing spark row; errors pout with puffed cheeks and a small huff. The six-row perch never moves the editor. There is no extra `Ember` name label. Below 60 columns or 24 rows it uses a compact face/crown. Motion-off freezes the entire sprite. Truecolor and 256-color rendering keep the same shaded silhouette. See [mascot rendering and visual research](docs/FLAME.md#ember-the-composer-mascot-srcmascotts).

  The border shows the active profile in parentheses, then Pi's session name (or a stable readable alias like `silver-lantern`): `(Default) silver-lantern`. Toggle the mascot in settings; `/jar composer off` restores Pi's editor with your draft intact.

## Plan mode

`/plan` switches Pi into read-only planning:

1. **Tools are gated.** Only known read-only tools stay active; `bash` is limited to an inspection allowlist; a second guard blocks unsafe calls even if another extension exposes them. `write`/`edit` are allowed **only** for markdown files in the plan directory (`$TMPDIR/pi-jar/plans/<session>/`, resolved through symlinks).
2. **The `plan` role is applied** if assigned, and restored afterwards. An active goal loop pauses.
3. **The agent writes a plan file** such as `<slug>-plan.md` and must end its turn with `jar_plan_submit`. The file is validated; an incomplete plan is sent back with the missing parts. If the agent ends a turn without submitting, pi-jar reminds it (at most twice per prompt) instead of accepting a chat-only plan.

Required structure:

```markdown
# <Plan title>

## Context
Why, the literal request, and the intended end state.

## Approach
1. Ordered steps grouped by behavior, naming exact files, symbols, reused helpers and error handling.

## Critical files
- `path/to/file.ts` — symbol — why it changes

## Verification
- Exact commands and at least one concrete check of new behavior.

## Assumptions
- Decisions the user could override, each with a fallback.
```

4. **Plan view** — a full-screen split view: headings on the left (the lone `#` title becomes the header, `###` steps are indented), the selected section rendered as markdown on the right, actions below.
   - Keys: <kbd>Tab</kbd> cycles focus (headings → body → actions), <kbd>↑↓</kbd>/<kbd>j k</kbd> move or scroll, <kbd>g</kbd>/<kbd>G</kbd>, <kbd>PgUp</kbd>/<kbd>PgDn</kbd>, <kbd>1–4</kbd> pick an action, <kbd>e</kbd> edits the plan (saved back to the file), <kbd>r</kbd> cycles the **continue with** role, <kbd>Esc</kbd> stops. Fullscreen: click headings and actions, wheel scrolls the pane under the pointer.
   - Actions: **Approve & execute**, **Approve, compact & execute** (compaction keeps the plan), **Refine** (send feedback, stay in plan mode), **Stop**.
5. **Execution** seeds `jar_todo` from the Approach steps, restores tools and model, optionally switches to the chosen role, and sends the full plan inline (`<plan path="…">…</plan>`) with instructions to work step by step and verify each step.

Plan state is stored in the session branch, so reloading or navigating the tree restores it. Narrow terminals collapse the headings into a `‹ n/m heading ›` pager.

## Goal mode

`/goal Ship the export command` starts an implement → audit loop:

- **Implement.** Pi Jar works through the goal's pinned requirements (R1, R2, …). Scratch `jar_todo` entries don't change the scope or count as evidence. A missing approval doesn't block open implementation work.
- **Audit.** When every requirement is ready, the read-only advisor can run approved checks and report real gaps. A gap reopens implementation on the next turn. Completion still needs a check receipt for every requirement on the exact clean, committed candidate.
- **Approve and continue.** When the auditor finds a missing verifier it can identify, Pi shows a native approval dialog with the exact executable/arguments and candidate commit. In a paired Companion session, this is the same approval sheet relayed to your phone. Approving runs the check immediately; declining or dismissing stops the goal without executing it. Ordinary chat never approves a command.
- **Automatic verification.** Pi Jar runs approved pending checks at the end of the read-only audit, reopens real failures for implementation, and closes the goal itself only when every receipt matches the current clean commit. Checks run in a detached Git worktree on POSIX, not an OS sandbox.
- **Manual recovery.** If there's no dialog or no callable verifier yet, Pi Jar states the missing requirement IDs. After reviewing a real verifier, enter `/goal check-resume R1 ["command","arg"]` with the actual arguments. If more approvals are missing, it saves this one and tells you which are left. `/goal check R1 [argv]` saves without resuming.
- **Other stops.** `/goal status` shows where you stopped. For interruption, errors, plan mode, an explicit blocker or the automatic round limit (default 8), use `/goal resume` once the issue is resolved. The existing goal and evidence stay in the session.

**Compaction and unfinished work:** Native automatic compaction preserves task/goal state and continues Pi's active request lifecycle. `jar_todo` tells the agent to resume unfinished authorized work after compaction, but a checklist alone does not schedule another model turn. Use `/goal <outcome>` when you want bounded, enforced continuation through implementation and audit. Manual `/compact` aborts the current run and pauses an active goal; use `/goal resume` when ready. Explicit stops, errors and round limits are not overridden.

## Model roles

Roles map a purpose to a model. They live in `~/.pi/agent/pi-jar-roles.json` (Pi's agent directory), with optional per-project overrides in `<project>/.pi/pi-jar-roles.json`:

```json
{
  "version": 2,
  "roles": {
    "default": "anthropic/claude-sonnet-5",
    "slow": "anthropic/claude-opus-5-5:high",
    "plan": "@slow",
    "advisor": "@slow:xhigh",
    "smol": "anthropic/claude-haiku-4-5-20251001",
    "scout": "@smol:minimal",
    "worker": "anthropic/claude-sonnet-5:medium",
    "reviewer": "@default:medium"
  },
  "fallbacks": {
    "scout": ["openai/gpt-5-mini:low"],
    "worker": ["@default"]
  },
  "cycleOrder": ["smol", "default", "slow"]
}
```

- Specs are `provider/model[:effort]`, `@role[:effort]` (alias) or `*` (= `@default`). An effort on the referring role wins over the target's. Alias chains are followed up to five levels; cycles are reported.
- **Built-in roles and where pi-jar uses them:**
  | Role | Used for |
  | --- | --- |
  | `default` | applied at session start |
  | `plan` | plan mode (restored when you leave it) |
  | `implement` | executing an approved plan and goal implement rounds (falls back to the current model) |
  | `advisor` | `jar_advisor`, `/advisor`, stuck-work gates and the goal audit |
  | `moderator` | optional model assignment for the coordinating main agent |
  | `scout` | default for fresh read-only delegated discovery; ideal for a cheap model |
  | `worker` | default for sandboxed worktree implementation |
  | `reviewer` | default for context-forked read-only review |
  | `task` | legacy/generic explicit subagent role |
  | `commit` | `/jar commit` messages |
  | `smol` / `slow` | cycling with <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd> |

  Any other valid name (`a-z`, `0-9`, `-`) is a custom role.
- **Switching is automatic and scoped.** Entering plan mode applies `plan`; approving applies your chosen role or `implement` for the run; goal rounds alternate `implement` and `advisor`. Each temporary switch restores the previous model afterwards — unless you picked a model or effort yourself in the meantime, which always wins.
- `/roles` opens a split manager: role list on the left; resolved model, alias chain, effort, **fallback model**, scope and usage on the right. Keys: `m` primary model, `f` fallback model, `a` alias, `t` effort, `s` move between global/project scope, <kbd>Enter</kbd> activate, `c` clear, `n` new role, `d` delete custom role. The CLI still supports an ordered chain with `/roles fallback ROLE MODEL...`.
- Older v1 files are read and upgraded in memory; they are rewritten as v2 only when you change a role.

## Advisor

The advisor is a second model (the `advisor` role; the current model if unassigned) that sees a fresh view of the recent conversation plus `git status` and a diff stat, but cannot run tools.

- **`jar_advisor({ question?, draft? })`** — starts a background second opinion and immediately returns a request ID. Use `action: "status"`, `"get"`, bounded `"wait"` (at most 30 seconds), or `"cancel"` with that ID; a pending receipt is **not** reviewed approval. Advice arrives at a safe model boundary or wakes an idle agent, with immediate UI completion feedback. Requests have a 60-second deadline and bounded context; `/advisor` and automatic stuck-work gates are non-blocking too. Get completed advice before consequential decisions. Available in plan mode too.
- **`/advisor [focus]`** — ask on demand; the answer is added to the conversation (visible) for the agent's next turn.
- **Gates** (opt-in, off by default) — when the agent makes the same tool call four times within its last eight calls, the call is blocked and the advisor reviews in the background. Re-reads, `jar_shell` `output`/`wait`/`peek` polls and test-runner reruns (`npm test`, `node --test`, `pytest`, `go test`, …) never count as a loop. After three failing tool results in a row, the advice is steered into the running turn. At most two automatic consultations per prompt.
- Settings → Pi toggles the advisor and the gates. Advisor calls are counted in `/usage`. The footer and welcome show it as a working teammate while it thinks.

### Role fallback models

Every role can have an ordered fallback chain. The primary remains configured with `/roles set ROLE`:

```text
/roles fallback advisor openai/gpt-5:high @smol
/roles fallback advisor
/roles fallback advisor clear
```

Add `--project` when saving or clearing to override the global chain for this project. Configuration is stored in `pi-jar-roles.json` alongside `roles`:

```json
"fallbacks": { "advisor": ["openai/gpt-5:high", "@smol"] }
```

Role activation and delegated model selection try the primary first and then configured fallbacks in order; aliases and per-model effort are supported and duplicate model/effort pairs are skipped. Side-model workflows such as advisor and commit keep their own retry/error reporting while using the same fallback configuration. An empty project fallback list disables inherited global fallbacks. This makes roles such as `scout` practical to pin to a cheap model with a more capable fallback instead of silently escalating every task.

This is a pi-jar enhancement: [pi-advisor](https://github.com/philipbrembeck/pi-advisor/) currently resolves one configured advisor model rather than a fallback chain.

## Usage and context

`/usage`, `/context` and `/cache-breaks` open one tabbed panel (<kbd>Tab</kbd> switches, <kbd>Esc</kbd> closes):

- **Usage** — total cost, duration, prompts and responses, tokens (input, output, cache read/write); a per-model breakdown including advisor and commit calls; and, for Anthropic and OpenAI Codex subscriptions, 5-hour and weekly limit bars with reset times (lookups follow `/jar quota on|off`). A failed lookup shows its reason (for example the provider's HTTP 429 rate limit) and when it retries, instead of loading indefinitely.
- **Context** — a 10×10 grid (each cell ≈ 1% of the window) beside a legend: system prompt, tools, context files, skills, compaction summary, user and assistant messages, tool results, extension messages, free space and the autocompact buffer. Parts are estimated at ~4 characters per token and scaled to the provider-reported total when one is known; context files, skills and tools are listed individually below.
- **Cache** — the costly prompt-cache breaks of this session with totals by cause; see below.

### Cache break diagnostics

Providers cache a prompt as an ordered prefix: tools, then the system prompt, then the messages. Change anything early in a request and the provider re-processes, and bills again, everything after it. Pi tells you *that* a call missed the cache; pi-jar tells you *what changed*. It is on by default (**`/jar settings` → Pi → Cache diagnostics**, saved per profile) and only observes: it never modifies a request or a message.

- **How it finds the change.** For every provider request pi-jar reduces the final payload (Anthropic Messages, OpenAI Responses and Chat Completions; other shapes are skipped) to an ordered list of segments: the model, each tool, each system-prompt section (`<tools>`, `<skills>`, … or markdown headings and paragraphs) and each message, labelled by role or tool name. A segment keeps only a hash and a size, never content, and the cache markers that move with every call are ignored. The first segment where the previous request is no longer a prefix of this one is the change.
- **When it matters.** The call's own usage decides. A *costly break* is a call whose cache read fell more than 4,096 tokens short of the previous prompt, or that read nothing from a prompt over 8,192 tokens. Appending messages never is one. The first call of a session, and the first after compaction or tree navigation (which rewrite the history on purpose), have nothing to compare with, and providers that never report cache reads are skipped.
- **What you see.** One warning per costly break, with the extra cost estimated from the call's own prices, and the **Cache** tab (`/cache-breaks`) with totals by cause:

  ```text
  cache break: tools changed (+jendral_build_get, +17 more) — rewrote 235k tokens (~$1.89)
  ```

  | Cause | Reading it |
  | --- | --- |
  | `tools changed (+a, -b, ~c)` | Tools were added, removed or redefined, or `reordered`. Activating tools mid-session (an MCP server, a tool package) rewrites the whole prompt. |
  | `system prompt changed (~<skills>)` | The named sections changed (`~`), appeared (`+`) or went (`-`). |
  | `message 14/87 shrank (tool result: read, 52k → 98 chars, 73 from the end)` | An earlier message was rewritten, for example by an extension that replaces old tool results with placeholders; everything after it is re-processed. `first change` in the tab gives its position in the ordered prompt. |
  | `history shortened (87 → 40 messages)` | Messages were dropped from the end of the history. |
  | `model changed (a → b)` | A different model or provider has its own cache. |
  | `cache expired after 12m idle` | The prompt is unchanged, but more than about 5 minutes passed since the cache was last warm (Pi's cache warming counts). |
  | `no prompt change found` | The prefix is identical, so the content of the prompt does not explain the miss: provider-side eviction, or a request setting outside the fingerprint such as the thinking level or `tool_choice`. |

  A change is followed by `, after 12m idle` when the cache had also lapsed.
- **Where it is kept.** Each costly break is appended as one JSON line to `pi-jar-cache-breaks/<session id>.jsonl` in Pi's agent directory, so it survives `/reload` and resuming the session: `timestamp`, `request` (provider calls pi-jar has seen for the session), `kind`, `summary`, `segment` and `first` (the first changed segment), `model`, `promptTokens`, `cacheReadTokens`, `rewrittenTokens`, `costUsd` and `idleMs`. Hashes and prompt text are never written.
- **Limits.** pi-jar fingerprints the payload as it sees it; a `before_provider_request` handler of an extension loaded after pi-jar can still change it. Subagent processes do not run the diagnostic.

## Tasks, questions and history

- **`jar_todo`** — a Claude/omp-style task list the agent keeps for multi-step work. A new request starts with `write`: the complete fresh plan, replacing old completed work. `update` changes one stable `id` without disturbing omitted fields/subtasks, and `remove` deletes one task tree. `append` is reserved mainly for new requirements introduced while an existing checklist is already active, such as user steering; if the previous list is fully completed, the agent writes a new list instead of extending the fossil record. IDs are returned for every task. Each task is `pending`, `in_progress` (exactly one leaf at a time) or `completed`, with optional `activeForm`. `start` and `done` deliberately return only the task they changed, while the internal details still carry the checklist state needed by the UI and parent/subagent mirroring. Tasks can have one level of **subtasks**; parent status and progress roll up automatically. The live checklist above the composer shows `✔`, `◼` and `☐`; `/jar tasks` remains the human editor.
  ```json
  { "action": "write", "todos": [{ "content": "Implement feature", "status": "in_progress" }, { "content": "Run tests", "status": "pending" }] }
  { "action": "update", "id": "<returned-id>", "status": "completed" }
  { "action": "append", "todos": [{ "content": "Handle newly requested edge case", "status": "pending" }] }
  ```
  Use `parent` with `append` to add a genuinely new subtask to active work; `start`, `done`, `open`, `edit`, `list`, `add` and `delete` remain available.
- **Todo gate** — a turn cannot end while `jar_todo` has pending or in-progress leaf tasks: pi-jar injects a hidden reminder and continues (at most 2 reminders per user message; skipped in plan/goal mode, aborted turns and subagents). Disable with `PI_JAR_TODO_GATE=off`.
- **`jar_ask`** — structured questions: numbered options with descriptions, single or multi-select, *Type your own answer* (multi-line, paste-friendly) and *Chat about this* to discuss before choosing.
- **`/diff`** — review what the agent (and its editing subagents) changed since the first edit to each file: files with `+/−` counts on the left, a full-path header and OMP-inspired split-first **Before/After** diff on the right (unified below 70 pane columns). Changed lines get a colored rail and soft tinted background, replaced lines highlight changed words with a stronger tint, code is syntax-highlighted for known languages, and collapsed regions are labeled `┄ N unchanged lines ┄`. `/` filters files; `t` switches unified and aligned side-by-side views (unified below 70 columns), `←`/`→` (or `[`/`]`) change the context from 0 lines to the whole file, `w` wraps long lines, and `n`/`p`, `Home`/`End` navigate. Large changes offer summary or explicit windowed review (`v`), with clearly labeled coarse fallback and existing safety limits—not arbitrary-file streaming. See [diff review](docs/DIFF-REVIEW.md). `a` accept (keep, stop tracking), `r` then `y` revert (restore the original, or remove a file it created), `A`/`R` for all. The footer shows `± N files · /diff` while anything is unreviewed; each file counts once no matter who edited it. Only `edit`/`write` changes inside the project are tracked; shell-made changes are not.
- **Context ownership** — pi-jar does not prune prior reasoning/tool results, impose a soft context limit, or abort/compact/resume work at task boundaries. The context meter and cache diagnostics remain passive. Pi's native compaction and explicit `/compact` (including the user-selected plan approval action) remain available. Retired `contextDiet` and `contextBudget` settings are ignored and dropped on the next settings/profile save; loading does not rewrite user files.
- **Read hygiene** — a whole-file `read` (no offset/limit) of a file over 50 KB returns its first 400 lines with a note on how to continue. Opt-in **Repeated-read stub** (`/jar settings` → **Pi**): re-reading the same range of an unchanged file returns `[unchanged since read #N (312 lines); pass force: true to re-read]`. Any edit/write of the file, a changed file revision, compaction, branch navigation or a new session clears it.
- **`jar_shell`** — `start` (optional `name`, `watch` regex, `notify`, task/service `purpose`, runtime `timeoutMs`, `waitMs` up to 30 s), `list`, `peek`, bounded `wait`, `output`, `kill`. Use plain `bash` for finite commands expected to finish in about two minutes; `jar_shell` is for services, watchers and long jobs. `start` with `waitMs` returns the exit code and output tail in one call when the job finishes in time (acknowledged, so no later notification), otherwise the output so far; Esc cancels only the wait. `output` returns only lines new since your last read (with counts of trimmed or skipped lines); `all: true` repeats the trailing window. ANSI-stripped logs have per-job caps and a 4 MiB aggregate budget; surfaced finished jobs compact to a 32 KiB tail. Live jobs retain useful tails and are never killed to reclaim logs. Watch/exit notifications are compact and coalesced; reads acknowledge observed events. Active model responses cannot be interrupted by a completion event: the UI previews status without consuming it, and model delivery waits for a safe boundary. When no useful work remains, use bounded `wait` for the relevant finite jobs rather than waiting for an automatic wake-up. Each running shell gets a footer row and an activity view (`/jar shells`) with `x` kill and `f` follow. Pi Jar attempts to stop its managed jobs when their session ends. Use Pi's configured shell syntax, or PowerShell syntax on Windows when no native shell is available.
- **`jar_delegate`** — spawns retained, session-scoped subagents up to **Max subagents** in `/jar settings` (2, 4, 6, 8 or 16; default 2). Idle, paused and hibernated agents count toward this pool; over-cap batches are rejected. `/profiles` → **Create Swarm profile** copies the current settings with a pool of 4. `scout` is fresh/read-only, `fork` inherits conversation read-only, and `worktree` forks context into a path-guarded Git worktree. Settled retained agents close their Pi process after 30 seconds of quiet while keeping their private session and workspace; `resume`/`ask` relaunch that same session. Launch returns before startup or the first turn completes, including legacy one-shot `write: true` mode. Turn and stop events carry a summary of at most 400 characters plus changed files; all events pending at one boundary arrive as one `pi-jar.subagent` message, together with the moderator's unread discussion mail. `/roles` warns when the `scout` or `reviewer` role would run on the main model while a cheaper model is available.
- **`jar_subagent`** — `peek` reports progress, including the workspace path and changed files for recovery records; `steer` redirects a running worker; `resume` relaunches an idle/paused/hibernated agent; `report` returns an agent's latest full report (a synchronous `jar_delegate` result shares a 16k-character report budget across its runs and points here when it truncates). `ask`, `pause` and `stop` return accepted receipts immediately; answers and final handoffs arrive as `pi-jar.subagent` events. `stop` reconciles safe worktree changes; conflicts remain private and can be retried with `stop` after resolving parent drift. `discard` removes an unresolved recovery worktree without applying it. At most four active/recovery worktrees are admitted; resolve or discard one before starting another. Session shutdown reports paths of any preserved worktrees. Controls do not poll the child.
- **Subagent capabilities** — each task can set `tools` (`name` exact list / `-name` subtract; any active tool, e.g. MCP `mom_search`; worktrees still refuse shells), `inheritTools: true`, and `skills` (same `+`/`-` syntax). `~/.pi/agent/pi-jar-subagents.json` holds user `+`/`-` rules for tools, extensions (`npm:@scope/pkg`, names, paths) and skills; user disallows always win. See [tool capabilities](docs/SUBAGENT-TOOLS.md).
- **Worktree finalization** — edits do not touch the parent merely because a worker settles or hibernates. On `jar_subagent stop`, pi-jar checks parent drift and reviewability, applies safe changes and adds them to `/diff`; conflicts remain isolated for retry or explicit discard. Failed worktree transcripts are compacted independently of finished history. Process closure is awaited before finalization, and failed multi-file application rolls back rather than leaving a partial result.
- **`jar_council`** — **exceptional only**, for a persistent super-complex issue with several evidence-backed options after at least two distinct failed approaches. The moderator opens 2–8 options, resumes relevant idle/paused/hibernated fresh-context read-only scouts or spawns new scouts within the pool, and collects one private ballot per voter. A strict majority of invited voters wins; ties, plurality or missing/invalid ballots require user choice. Voting never implements its recommendation. A round has a 10-minute deadline and bounded rationales.
- **`jar_discuss`** — session-local, parent-owned discussion broker over authenticated local IPC; no shared paper, lock or polling. `ask`/`answer` return stable IDs without echoing your text. `list` reads only relevant unread questions/answers and advances your cursor; `thread` (or `list` with `questionId`) reads one thread; `pending` shows counts without message bodies. `since: "d0"` rereads relevant mail. At most 128 messages, 1600 characters each and 128 KiB are retained; unread/unanswered questions block new posts instead of being silently lost. Messages do not wake idle agents. Unread mail (never your own messages) arrives once, inline, at your next natural turn start, so no `list` call is needed; the moderator's also rides along with subagent events.
- **Activity view** — one split view (<kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>A</kbd>, `/jar activity`, or a click on a footer row) for subagents, background shells and other extensions' teammates: list on the left, live details on the right (auto-follows; scroll up to pause, `f` to follow again). For a subagent the details show its task, its own checklist with subtasks, and a transcript like omp's: each tool call and message is one collapsed line that expands on demand (`Tab` into it, `↑↓`, `Enter`, or click) to show arguments and output, while streaming text shows live. `s` opens a steering input: type a message and press `Enter` to redirect the running subagent. `x` stops just that one. Finished runs stay listed for review.
- **`/jar history`** — separate, read-only timeline of the active branch (paging, search, expandable details). Pi's native transcript is untouched.
- Pi's built-in read/shell/edit/write tool cards render compactly: collapsed, each is one padded, state-colored card with its call line and a one-line summary (edit included), and partially streamed arguments never flicker to a fallback; the full output or diff stays one click or <kbd>Ctrl</kbd>+<kbd>O</kbd> away. Every requested frame re-renders the whole transcript, so background sources (subagent streams, shell changes, context and cost updates) share one adaptive repaint budget: at most every 250 ms below 300 branch entries, 500 ms below 800, 1 s below 2,000, and only on visible state changes beyond that; a frame Pi draws on its own satisfies pending updates. User actions and state changes (a subagent or shell starting, settling or failing) still repaint at once. The open activity view repaints live updates every 100 ms, slowing to 500 ms in very large sessions. Context usage is cached: session start, tree navigation, compaction, model changes, renames and the end of a run refresh it at once, while message ends recompute it at most every 750 ms, widening up to 5 s when the measured computation is slow so sampling stays near a 1% duty cycle. `/jar perf` shows the counters. The sliding bar some terminals show in the tab while the agent works is Pi's own `OSC 9;4` progress (`terminal.showTerminalProgress` in Pi settings), not pi-jar.

## Settings

`/jar settings` (or <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>S</kbd>, or the welcome's Settings action) has three tabs:

- **Appearance** — accent, motion, rounded composer, Ember mascot, next-prompt suggestions, pi-jar UI, icons (`unicode` default, `nerd` for a [Nerd Font](https://www.nerdfonts.com) terminal like omp's nerd preset, `ascii` for plain labels).
- **Footer** — field visibility. In fullscreen mode the session name (or `sessions` for an unnamed session) opens the session picker and each subagent/shell row opens the activity view. SoL-Pi's savings status is not repeated in the footer (it already notifies).
- **Pi** — mouse clicks (Pi fullscreen mode), copy on select, goal auto rounds, **Max subagents** (explicit choice then Save; default 2, existing saved values are kept), advisor, advisor gates (default off), cache diagnostics (default on), repeated-read stub.

pi-jar preferences are saved in `pi-jar-settings.json` in Pi's agent directory; the Pi tab writes Pi's own settings.

## Integrations

Other extensions can publish teammate roles and quota windows through Pi's public status API; see [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

## Repository structure

```text
pi-jar/
├── extensions/index.ts   extension entry: wiring, welcome, footer, commands
├── src/
│   ├── cache-breaks.ts   prompt-cache break diagnostics: payload fingerprints, diff, usage correlation, JSONL log; cache-breaks-view.ts is its tab
│   ├── flame.ts          pixel fire simulation
│   ├── mascot.ts         Ember's moods and sprites
│   ├── composer.ts       rounded composer, ghost text, mouse mapping
│   ├── suggest.ts        jar_suggest tool and suggestion state
│   ├── plan*.ts          plan mode, plan parsing/validation, plan view
│   ├── goal*.ts          goal state and the implement → audit loop
│   ├── model-roles.ts    role config, resolution, activation
│   ├── roles-ui.ts       role manager
│   ├── advisor.ts        jar_advisor, /advisor and stuck-work gates
│   ├── side-model.ts     one-shot role model calls and their usage
│   ├── commit.ts         /jar commit
│   ├── usage-view.ts     /usage; context-view.ts is /context; panel.ts frames both
│   ├── split-view.ts     shared two-pane frame
│   ├── changes.ts        change tracker, line diff and split layout; diff-view.ts is /diff, diff-inline.ts its word highlights
│   ├── shells.ts         background shells and jar_shell
│   ├── delegate.ts       retained subagents, moderator controls and RPC lifecycle
│   ├── delegate-worktree.ts isolated Git worktrees, path guard and safe reconciliation
│   ├── async-process.ts    cancellable async subprocess runner with deadlines and tree cleanup
│   ├── discussion.ts     session-local discussion broker and tool
│   ├── discussion-hub.ts bounded in-memory discussion mailboxes
│   ├── council.ts        exceptional scout ballots, strict majority and user tie-break
│   ├── activity-view.ts  subagent/shell details view
│   ├── perf.ts           long-session render budget, context sampling and /jar perf
│   ├── icons.ts          unicode / nerd / ascii glyph sets
│   ├── attachments.ts    image chips; prompt-search.ts is prompt history
│   ├── session-gallery.ts recent sessions for the welcome
│   ├── welcome.ts        welcome layout and hit-testing
│   └── …                 footer, tasks, questions, history, settings, quota
├── themes/               native Pi themes
├── tests/                node:test suites
└── docs/                 design, workflows, flame, integrations, development
```

## Git executable and subprocess safety

pi-jar runs worktree Git plumbing asynchronously with a 30-second per-command deadline and terminates the process group on timeout or cancellation. Worktree snapshots and change inspection hash files in bounded batches (at most 1,000 files or 128 MiB per Git call), so startup and finalization cost a handful of Git processes rather than several per repository file. To bypass a Git proxy/wrapper (for example, git-ai), set `PI_JAR_GIT_PATH` to the real Git executable before starting Pi:

```bash
PI_JAR_GIT_PATH=/usr/bin/git pi
```

This setting covers worktree snapshot, inspection, reconciliation and cleanup, advisor repository context (5-second deadline), and `/jar commit` Git calls (20-second deadline). Regular shell commands and Pi's built-in tools are unchanged.

## Documentation

- [docs/SHOWCASE.md](docs/SHOWCASE.md) — README demo capture and media guidelines.
- [docs/WORKFLOWS.md](docs/WORKFLOWS.md) — plan, goal, roles and suggestions in depth.
- [docs/DESIGN.md](docs/DESIGN.md) — palette, motion, layout and accessibility.
- [docs/FLAME.md](docs/FLAME.md) — how the flame and mascot are drawn.
- [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) — public status contracts.
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — setup, testing and release checks.
- [docs/PLAN.md](docs/PLAN.md) — roadmap.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Mozilla Public License 2.0](LICENSE). See [licensing scope and notices](LICENSING.md) and [branding](TRADEMARKS.md).
