# 🎼 Conductor

**Autopilot for a fleet of Claude Code agents. They fly the reversible work unattended; a
model-free gate stops the fleet before anything that deploys, sends, deletes, or spends — and
hands that one call to you. You can look away _because_ it can't ship without you.**

## The gate in 60 seconds

The gate is the product; the cockpit below is optional. Install it as a Claude Code hook and
every session on this machine gets a hard stop before the four things that can't be undone:

```bash
git clone https://github.com/yksanjo/conductor ~/conductor && cd ~/conductor && npm link
conductor gate install        # adds one hook to ~/.claude/settings.json (backs it up first)
```

From then on, when an agent is about to **deploy, send, delete, or spend**, it stops and asks
you — even in an auto-approve mode — and tells you why:

```
Conductor gate: irreversible (deploy, delete) — git push; git push --force/--delete. This one is your call.
```

| Class | Examples it stops |
|---|---|
| **deploy** | `git push`, `npm publish`, `vercel --prod`, `wrangler deploy`, `gh pr merge`, `terraform apply`, `kubectl apply` |
| **send** | `curl` with a request body, `gh pr create` / `gh issue comment`, `scp` / `rsync` to a host, mail, MCP tools named `send_*` / `reply` / `post_*` |
| **delete** | `rm -rf`, `git reset --hard`, `git clean -f`, `git restore`, `DROP TABLE` via a database CLI, `terraform destroy`, MCP `delete_*` / `trash_*` |
| **spend** | `solana transfer`, `cast send`, `forge --broadcast`, live-mode Stripe writes, cloud commands that start billing |

It reads the **parsed command**, not the words around it. A commit message that mentions
`git push` passes; `cd app && git push`, `bash -c "npm publish"`, `ls | xargs rm -rf` and
`ssh prod "rm -rf /srv"` do not. There is no model in it — [`gate.js`](gate.js) is a rule table
you can read in one sitting.

```bash
conductor gate check 'git commit -m "x" && git push'   # would this be gated?  (exit 2 = yes)
conductor gate log                                       # what was gated, and what you let run
conductor gate uninstall                                 # one command out
```

**What it is not.** It only ever *adds* a stop; it never approves anything, so your normal
permission rules still apply to everything else. It is a guardrail, not a sandbox: it cannot see
inside a script file an agent writes and then runs, or a command assembled from variables. It
covers Claude Code's `Bash` tool and MCP tools; edits to local files are treated as reversible.
A malformed hook payload gets no verdict rather than a block, so a broken gate can't brick a
session. The audit trail is a local file (`~/.conductor/gate.jsonl`), not tamper-proof.

Two gates, one rule: `gate.js` checks the **action** an agent is about to take (the hook above);
[`policy.js`](policy.js) checks the **reply** an orchestrator is about to send on your behalf
(the autopilot below). Both stop on the same four classes.

## The cockpit

![Conductor — run one command, see every Claude Code window grouped by status](docs/demo.gif)

![The Conductor cockpit — your live Claude Code windows grouped by status](docs/cockpit.png)

When you lose track, open a fresh window and ask Conductor to sort them out:

```
🎼 Conductor — 3 windows · last 10 min
   cockpit: conductor up   ·   control: conductor run <label> / conductor say <label> yes

WORKING NOW ───────────────────────────────────────────────────────────
┌─ 1d177c35 ──────────────────────────────────────────────────────────┐
│ ● Build SOAG Agent trading grid with character art  conv-fix · 4s ago │
│ SOAG · Grid                                                          │
│ › Read: src/characters.js                                            │
└──────────────────────────────────────────────────────────────────────┘

OPEN ──────────────────────────────────────────────────────────────────
┌─ ede6faa0 ──────────────────────────────────────────────────────────┐
│ ● Tech week NYC schedule planning                      main · 17h ago │
│ Good Rooms                                                           │
│ › Done. Here's what I built…                                         │
└──────────────────────────────────────────────────────────────────────┘
```

Each window is a box that **leads with what it's actually about** (the session's own
summary), grouped into **Working now / Open / Recently active / Idle**. Open the visual
version with `conductor up`.

**The autopilot flies the cruise; you own the landing.** An orchestrator drives the reversible
work end-to-end — but the moment a window's next step would **deploy, send, delete, or spend**,
the irreversibility gate in [`policy.js`](policy.js) physically stops and returns the reason so a
human decides. Auto-continue is commodity; auto-continue plus a model-free gate you can't cross
without a human thumb is the part you can trust. The bias is to stop when unsure — a false gate
costs one manual reply; a false pass can ship a bad deploy or move real funds.

No new infrastructure. Conductor reads the trail each worker **already writes** (for Claude
Code, the transcript under `~/.claude/projects/`). **Read-only observation, opt-in control**:
watching is always-on and free; control (replies, launch, flatten) is opt-in and only where a
real command channel exists. Zero dependencies. The cockpit binds to `127.0.0.1` with CSRF
guards and confirm tokens on anything destructive — the full security picture is in
[Honest limits](#honest-limits-v1).

Under the hood, Conductor is a source-agnostic supervisory core with a pluggable **adapter**
interface: the engine owns grouping, status ranking, sectioning, and the three surfaces (CLI
table, web cockpit, MCP server); an adapter owns where the trails live and how to read them.
Claude Code is one adapter; a [trading-bot fleet](#the-fleet-adapter),
[MEV searchers](#the-mev-searcher-adapter) and
[Solana validators](#the-validator-fleet-adapter) are others — see
[The abstraction](#the-abstraction).

Conductor watches windows you already opened. Its sibling
[**Conductor V2**](https://github.com/yksanjo/conductor2) flips the order: design the fleet
first (topology + preset + mission), press FIRE, and steer the swarm from V2's bundled board.
V2 is self-contained on its own tmux/registry namespace — fleets you *fire* live there; V1
stays the watcher for windows you open by hand.

## How it works

Every Claude Code window logs a live `.jsonl` transcript under
`~/.claude/projects/<dir>/<session-id>.jsonl`. Conductor:

1. Lists those transcripts and **filters by modification time** (folders hold thousands
   of historical sessions — only recently-touched ones are candidates).
2. **Excludes subagent threads** (`/subagents/`, sidechains) so each window counts once.
3. **Groups by session id** and streams each file (never loads 8MB into memory),
   pulling each session's `ai-title`, latest prompt, recent tool calls, and last action.
4. Reports one row per window.

## 🗺 The whole thing on one page

![Conductor architecture — your windows write transcripts and run as processes; the zero-dep engine reads them; three surfaces (CLI, web cockpit, MCP); a tmux control plane for windows you launch or adopt](docs/spec.png)

## Install

```bash
git clone https://github.com/yksanjo/conductor ~/conductor && cd ~/conductor && npm link
```

`npm link` puts a global `conductor` command on your PATH. No build, no dependencies.

## Usage

One command, three modes:

```bash
conductor              # glance: table of your live windows
conductor up           # launch the visual web cockpit (opens your browser)
conductor mcp          # run the MCP server (for agent integration)
conductor help         # all options
```

### Table options

```bash
conductor --minutes 60   # widen the time window
conductor ls --all       # every session, ignore the filter
conductor ls --json      # structured JSON
```

### Web cockpit (the visual)

A live, glanceable dashboard. Big friendly label per window, color-coded status
(🟢 working now · 🟡 idle), click a card for full detail (goal, last action, recent
timeline). Auto-refreshes every 4s (read-only observation).

```bash
conductor up                # starts on :7591 and opens your browser
conductor up --port 8080    # custom port
conductor up --no-open      # don't auto-open
```

Tap **📖** in the header for a one-page quick manual (also at `/manual`, or as a
printable [PDF](docs/manual.pdf)).

### Custom labels (the "key")

The big label on each card comes from the working directory, auto-prettified. To give a
project a human name, edit `~/.conductor/labels.json` — a flat map of
`<dir-basename>` → `<friendly name>`:

```json
{
  "agentsoag": "SOAG · Website",
  "inmusic-pitch": "inMusic · Pitch",
  "survivors": "DegenScreener"
}
```

Changes are picked up live (no restart). Unmapped projects fall back to a prettified
directory name.

### As a Claude Code skill (recommended)

Install the skill so any window can summarize the others in natural language:

```bash
mkdir -p ~/.claude/skills/conductor
cp skill/SKILL.md ~/.claude/skills/conductor/SKILL.md
```

Then in any Claude Code session: **"sort out my windows"** / **`/conductor`**. Claude
runs the scanner and renders a *doing-now / done / what's-left* summary per window.

### As an MCP server (use it inside any agent)

Conductor speaks the Model Context Protocol over stdio, so any MCP-aware agent can call
it natively — to **watch** its windows and to **drive** them.

Read tools: `list_sessions`, `summarize_session`, `whats_left`, `pending_questions`
(only the windows blocked waiting on a human, with the question text — the triage feed), and
`risk_snapshot` (fleet PnL / drawdown / wedged units, for the trading-bot adapter). The read
tools take an optional `adapter` (`"claude-code"` default, or `"fleet"`).

Control tools (write, via the same tmux channel as the cockpit): `reply_to_session`
(reply to a window, adopting a read-only one first — ungated, for a human-authorized reply),
`auto_continue` (advance a window **under the gate** — see below), `send_key` (Escape / C-c /
Enter to a managed window), and `run_window` (launch a new managed window with an optional
first prompt).

**The driving loop, and the gate that makes it safe.** An orchestrator runs windows
end-to-end like this: poll `pending_questions` → each waiting window comes back flagged
`irreversible?` → `auto_continue` the safe ones (it sends `"continue"` to keep ordinary work
moving) and hand the flagged ones to the human. `auto_continue` consults the **irreversibility
gate** (`policy.js`): if the window's question — or the reply you propose — touches **deploy,
send, delete, or spend**, it refuses to send and returns the question + reason so you escalate.
Continuing ordinary work is automatic; approving an irreversible action is always a human
decision. The bias is to stop when unsure: a false gate costs one manual reply, a false pass
can ship a bad deploy or move real money. `reply_to_session` stays the raw, ungated channel
for relaying a decision the human has already made.

![auto_continue across a fleet — ordinary work auto-continues; a "spend 0.4 SOL?" window is GATED back to the human](docs/conductor-gate-meme.png)

Add it to Claude Code (user scope = available everywhere):

```bash
claude mcp add conductor --scope user -- node ~/conductor/mcp.js
```

Or add it by hand to a client config (e.g. Claude Desktop `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "conductor": { "command": "node", "args": ["/Users/you/conductor/mcp.js"] }
  }
}
```

Then in any session: *"use conductor to list my sessions"* / *"what's left across my windows?"*

To run an agent that drives your windows end-to-end (triage → continue the safe stuff →
stop and ask you for irreversible steps), paste the orchestrator prompt in
[`docs/orchestrator-prompt.md`](docs/orchestrator-prompt.md) into a window that has this MCP.

## Control — reply to managed windows

Conductor can also *steer* windows, not just watch them. Because a plain-terminal Claude
TUI can't have input injected, control works on **managed** windows — ones you launch
through Conductor into a [tmux](https://github.com/tmux/tmux) session:

```bash
conductor run soag            # launch a managed Claude window labelled "soag" (in tmux)
conductor adopt <id> soag      # take an EXISTING session under management (see below)
conductor say soag yes         # send a quick reply
conductor say soag "review and test it before deploying"
conductor attach soag          # drop into the window to type longer commands
conductor managed              # list managed windows
conductor stop soag            # close it
```

In the **cockpit**, managed windows get a `MANAGED` badge and a reply bar — one-tap
**Yes / No / Continue / Review / Re-iterate / Test+deploy** plus a free-text box. Clicks
send keystrokes straight into the live window.

Quick replies are short by design. For long, complex instructions, `conductor attach` and
type in the window directly. Requires `tmux` (`brew install tmux`).

### Adopting an existing window

A Claude window you opened yourself (in a plain terminal) can't be controlled — the OS
won't let anything inject input into it. `conductor adopt` works around this by **forking
the session into a managed tmux window**, keeping the full history:

```bash
conductor ls                  # find the session (note its 8-char id or label)
conductor adopt 1a2b3c4d work  # re-open it (forked) as managed window "work"
# ...then close the original tab; control "work" from CLI + cockpit
```

It runs `claude --resume <id> --fork-session` in the session's own project directory.
Forking means no collision with the still-open original — but you should close that tab and
continue in the managed window.

## 🪑 Copilot Seat — scoped remote co-working

The cockpit above is for *you*, at your keyboard, seeing **every** window. A **Copilot Seat**
is how you bring in a remote teammate (or their agent — a "copilot") to co-work **without**
handing over the whole box. The rule is **deny-by-default**: a seat can see and act on **only**
the windows you explicitly grant it. Everything else on your machine stays **invisible**
(un-enumerable) and unreachable — a non-granted window returns `404`, never `403`, so a peer
can't even learn it exists.

Three properties make it safe to expose:

- **Separate, low-power surface.** The seat is its own server (`seat-server.js`, default
  `127.0.0.1:7593`) — *not* the full cockpit, which stays bound to localhost forever. The seat
  has **no** launch / kill / broadcast / adopt verb; every read and write is forced through the
  grant filter (`seat.js`), so a session you didn't grant has no code path to leak.
- **Per-grant capability.** Each shared window is **view** (read the transcript) or
  **collaborate** (also reply). Collaborate replies *still* pass the same irreversibility gate
  (`policy.js`) — a remote copilot can never auto-approve **deploy / send / delete / spend**; it
  bounces back to you.
- **Audited.** Every grant, revoke, read, reply, gate-block, and access-miss is appended to
  `~/.conductor/seat-audit.log`. The cockpit's 🪑 panel shows, at a glance, exactly what each
  copilot can see and what it has done.

**Transport.** The seat listens on loopback; you expose it through a tunnel *you* control — no
open inbound port, no TLS to manage:

```bash
node ~/conductor/seat-server.js                 # 🪑 seat on 127.0.0.1:7593
cloudflared tunnel --url http://127.0.0.1:7593  # …or: tailscale serve / funnel
```

**Host: mint a seat and grant windows** — from the cockpit (🪑 button, or 👥 on any card), or
the MCP:

```
seat_create { "label": "alex" }                                  → one-time credential "<id>.<token>"
seat_grant  { "seatId": "...", "session": "soag", "mode": "collaborate" }
seat_status                                                       → who can see what + the audit
seat_revoke { "seatId": "...", "session": "soag" }               → cut one grant (omit session = kill the seat)
```

Share the seat **URL** (your tunnel) and the **credential** with the copilot out of band — the
credential is shown once (only its HMAC is stored).

**Copilot: connect and co-work** — add the guest MCP and connect:

```bash
claude mcp add conductor-seat --scope user -- node ~/conductor/seat-mcp.js
```

```
seat_connect       { "url": "https://<your-tunnel>", "credential": "<id>.<token>" }
seat_list_sessions                       → only the windows the host shared
seat_read          { "session": "soag" }
seat_reply         { "session": "soag", "text": "continue" }   → gated; deploy/send/delete/spend bounce to the host
```

A fresh seat sees **nothing** until you grant it. Revoke is instant. Deleting
`~/.conductor/seat-secret` is the panic lever: it invalidates **every** credential at once.

## Honest limits (v1)

- **Control is managed-only.** Conductor can reply to windows you launched via
  `conductor run` (tmux). Plain terminal windows you opened yourself stay read-only —
  there's no reliable way to inject input into them.
- **"What's left" is inferred** from the transcript, not a real todo list. Treat it as
  best-effort.
- **"Live" = recently touched.** A window that's been open but idle for hours may not
  appear (widen with `--minutes`). Per-row time shows *true* last activity.
- **The `claude-code` adapter reads Claude Code only**, local machine only. Other workers
  need their own adapter (the four shipped ones are in [Adapters](#adapters)).
- It only reads **your own** `~/.claude` — never another user's transcripts.
- **The "open" signal needs `lsof`** (and a `claude`-named process) — primarily macOS. If
  `lsof` is missing/unavailable, liveness falls back to recent file writes (nothing shows
  as "open", just "recent"/"idle").
- **Control = a control plane, not read-only.** The cockpit's POST endpoints inject
  keystrokes into managed windows. The server binds to `127.0.0.1` only, and state-changing
  requests require a local origin + an `X-Conductor` header (CSRF / DNS-rebinding guard);
  destructive control (flatten / broadcast / close) additionally requires a confirm token.
  The header stops hostile *webpages*, not local processes — anything already running code
  on your machine can call the API, same as it could call `tmux` directly. Run the cockpit
  for yourself, not as a service.
- **The Copilot Seat is the one surface meant to be reachable remotely** — and it's scoped
  to exactly that. It is deny-by-default and exposes no host-only verb, but two honest caveats:
  a *collaborate* reply to a read-only window forks it into tmux on **your** box (the same
  adopt-then-deliver the local cockpit uses — within the grant you gave), and the
  irreversibility gate reads **intent** from text; it's a strong guardrail, not a sandbox.
  Grant `view` unless a copilot genuinely needs to act, expose only through a tunnel you
  control, and watch the 🪑 audit.

## The abstraction

Conductor is **supervisory awareness over a fleet of semi-autonomous workers that already emit an
append-only activity trail, where the operator's scarce resource is attention.** Observation is
always-on and free; control is a separate, opt-in plane added only where a real command channel
exists.

A worker fits Conductor when four things hold:

1. **Many autonomous-ish units** — you're outnumbered.
2. **Each already emits a readable trail** — no instrumentation to add.
3. **Each is pursuing a task with intent** — so "doing now / done / what's left" is meaningful.
4. **You supervise by exception** — surface the one that's stuck, ignore the 19 that are fine.

Claude Code windows fit (transcripts + intent + you-have-10-open). Trading bots fit (event logs +
a mandate + you-can't-watch-all-day). So do CI runners, scrapers, data pipelines — anything that
narrates itself to disk.

### The engine / adapter split

```
                  ┌────────────────────── engine.js ──────────────────────┐
   adapter   ───▶ │ discover → liveness → parse → group → status → sort   │ ───▶ rows
 (the trail)      └───────────────────────────────────────────────────────┘        │
                              owns: grouping, ranking, sectioning           ┌───────┴───────┐
                                                                         CLI · cockpit · MCP
```

The **engine** (`engine.js`) is domain-blind: `loadAdapter(name)` resolves `adapters/<name>.js`,
`collect(adapter, opts)` runs the pipeline and returns sorted public rows. The three surfaces
(`scan.js`, `server.js`, `mcp.js`) render those rows and are adapter-selectable with `--adapter`.

## Adapters

| Adapter | Reads | Liveness | Control |
|---|---|---|---|
| `claude-code` (default) | `~/.claude/projects/**/*.jsonl` transcripts | a live `claude` process (`lsof`) | tmux send-keys (managed windows) |
| `fleet` | `~/.fleet/bots/*/events.jsonl` event logs | newest heartbeat freshness | append commands to `control.jsonl` |
| `mev-searcher` | `~/.fleet/searchers/*/events.jsonl` event logs | fresh heartbeat/opportunity (feed alive) | append commands to `control.jsonl` |
| `validator-fleet` | the **chain** (`getVoteAccounts`/`getEpochInfo`/… per `rpcUrl`) | currently in the cluster vote set | opt-in, gated: control file or SSH exec |
| `sales` | `~/.fleet/sales/*/events.jsonl` event logs | fresh heartbeat/work (process alive) | `pause`/`resume`/`set-param`/`kill` (kill confirm-gated, never broadcast) |
| `robot-cpg` (demo) | `~/.fleet/robots/*/events.jsonl` limb-controller telemetry | reported within 10 s | typed `set-gait` (range-checked), `halt` (broadcastable), `resume` (confirm-gated, never broadcast) |

```bash
conductor                          # claude-code (default)
conductor --adapter fleet          # the trading-bot fleet
conductor --adapter mev-searcher   # the MEV / liquidation searcher fleet
conductor --adapter validator-fleet # Solana validator ops (chain-side)
conductor --adapter sales          # a governed sales-agent fleet (supervise by exception)
conductor up --adapter fleet       # the cockpit, fleet mode
```

### The fleet adapter

A convention-over-config trading desk. Each bot appends to `~/.fleet/bots/<bot>/events.jsonl`,
one JSON record per line — `{ ts, type, ... }` where `type ∈ signal | order | fill | pnl |
heartbeat | error` — and an optional `~/.fleet/bots/<bot>/meta.json` gives
`{ strategy, mandate, venue, symbol }`. The adapter derives:

- **liveness** from heartbeat freshness;
- a **`wedged`** signal — an order/signal stuck with no fill past a threshold;
- a **`drawdown`** signal — equity off its running peak;
- position, session PnL, and venue as context chips.

Units are sectioned **WEDGED → DRAWDOWN → TRADING → IDLE** (problems first — supervise by
exception). Control appends `pause | resume | flatten | set-param` to the bot's `control.jsonl`,
which the bot polls; the cockpit's **broadcast-flatten** is the desk-wide panic button (confirm
token + double-confirm). Try it without a venue:

```bash
node tools/fakebot.js alpha --scenario healthy
node tools/fakebot.js beta  --scenario wedged
node tools/fakebot.js gamma --scenario drawdown
conductor --adapter fleet
```

The MCP server adds **`risk_snapshot`** (total PnL + worst drawdowns + wedged units) for an
orchestrator agent driving the desk.

### The mev-searcher adapter

A sibling of the fleet adapter — same `~/.fleet` file-trail plumbing (factored into
`adapters/_filetrail.js`), different domain. Each searcher appends to
`~/.fleet/searchers/<bot>/events.jsonl` — `{ ts, type, ... }` where `type ∈ opportunity | bundle |
submit | land | revert | pnl | gas | heartbeat | error` — and an optional `meta.json` gives
`{ strategy, mandate, chain, venue }`. The adapter derives, over a recent window:

- **`feed-dead`** (critical) — no heartbeat/opportunity in the window: disconnected from the
  mempool / Geyser / orderflow;
- **`wedged`** — submitting a flurry of bundles but ~nothing landing (losing every race);
- **`bleeding`** — net flow negative after tips + gas;
- **`racing`** (active) — landing bundles, positive flow; **`idle`** — connected, quiet market.

Sectioned **FEED-DEAD → WEDGED → BLEEDING → RACING → IDLE**. Control appends `pause | resume |
set-param | kill | unwind` to the searcher's `control.jsonl`. `unwind` (flatten seized collateral)
is destructive → it carries an **adapter-layer confirm-token gate** on top of the cockpit guard, and
**can never be broadcast** — `broadcast('pause')` is the desk-wide stop (gas spike / reorg / bad
oracle), nothing destructive. Try it without a live chain:

```bash
node tools/fakesearcher.js arb-1 --scenario racing
node tools/fakesearcher.js arb-2 --scenario wedged
node tools/fakesearcher.js liq-1 --scenario bleeding
conductor --adapter mev-searcher
```

### The validator-fleet adapter

The novel one: **zero-instrumentation, chain-side observation**. It queries the *cluster*, not the
box — one batched `getVoteAccounts` + `getEpochInfo` (+ optional `getBlockProduction` /
`getClusterNodes` / `getBalance`) poll **per `rpcUrl`**, never per-node — so delinquency, catchup,
skip-rate, balance, and version-drift are learned without touching the validator. Config at
`<CONDUCTOR_DIR>/validators.json` (default `~/.conductor`): an array of
`{ name, identityPubkey, votePubkey, cluster, rpcUrl, host?, control? }`.

Signals: **`delinquent`** (critical) → **`behind`** (failing catchup) → **`degraded`** (skip rate) →
**`low-balance`** (identity near the vote-fee floor) → **`version-drift`** (info) → **`healthy`**
(voting, caught up, producing). Sectioned in that order.

**Safety is non-negotiable here.** Control is **observe-only by default** — every capability
(`restart | catchup | topup-identity | drain`) requires *both* a per-validator enable flag in
`control` *and* a confirm token, and reaches the node via a control file it polls (default) or an
SSH exec (the JSON payload travels base64-encoded, since ssh re-joins the remote argv
through the login shell — the node-side `conductor-validator-ctl` receives
`<cmd> <base64(JSON)>`). There is deliberately **no hot identity-swap**: swapping a validator
identity while another copy may still be voting is the classic double-sign → **slashing / fund-loss**
footgun, so it is left out entirely (a future version would need a hard interlock proving the old
identity is provably stopped first). **`broadcast` is read-only** — at most a non-mutating `report`,
never a desk-wide restart.

### The sales adapter

`--adapter sales` watches a fleet of **governed sales agents** — units working a
pipeline (prospect → outreach → qualify → quote → forecast) under spend caps,
send governance, approval gates, and a kill switch. Each agent appends
`~/.fleet/sales/<agent>/events.jsonl` with typed records
(`work`/`spend`/`send`/`gate`/`exception`/`heartbeat`) and polls `control.jsonl`.

The point is **supervise-by-exception**: governance trips are surfaced as
distinct statuses, not buried in a log — **working** (in pipeline), **gated** (a
quote or claim parked for a human), **blocked** (a send refused by suppression or
an unapproved template), **halted** (cap tripped / killed / paused), **feed-dead**
(process gone). Control is `pause` / `resume` / `set-param` / `kill`; `kill` is
destructive (confirm-gated, **never broadcastable**), so the desk-wide button can
only ever **pause** the whole office. Any process that writes the trail shape
drives it — emit one `heartbeat` per tick, a `send`/`spend`/`work` record per
action, and an `exception` (with `blocked` or `halted`) or `gate` whenever a
guardrail fires.

### The robot-cpg adapter (a demo, not a product)

`--adapter robot-cpg` supervises a simulated 33-joint humanoid: one phase oscillator per joint,
grouped into 8 limb controllers, one row per limb. It exists to show the same supervisory shape
on a body instead of a fleet — brain → limb controller → joint oscillator — and where the line
sits: Conductor sends slow commands (gait frequency, amplitude, halt) about once a second and is
never inside the real-time loop; the controller clamps commands and e-stops an overheating limb
on its own.

```bash
node tools/fakerobot.js atlas --run     # the body: 33 coupled oscillators, live
node tools/robotbrain.js                # a rule-based brain: slows on saturation, halts on fault
conductor up --adapter robot-cpg        # watch it
```

The torque, heat and tracking numbers are a crude load model, not physics — it proves the
plumbing, it does not validate a gait.

## Writing a new adapter

Drop a file at `adapters/<name>.js` exporting the contract below, and every surface works with
`--adapter <name>` — no engine changes.

```js
module.exports = {
  // REQUIRED
  discover(opts)          { /* → array of trail handles (file paths, dirs, cursors) */ },
  parse(handle, opts)     { /* → a normalized record (below), or null to drop it */ },

  // OPTIONAL
  liveness(handles, opts) { /* → Set of handles live right now; else engine falls back to recency */ },
  status(record, { live, now }) { /* → a status key string from record.statusInputs */ },
  project(baseRow)        { /* → the public row shape for this domain (add domain fields) */ },
  statuses: [ { key, title, word, color } ],   // ordered vocabulary → sections + sort order
  control: {                                    // opt-in command plane
    capabilities: ['pause', 'flatten', /* … */],
    send(target, command)  { /* one unit */ },
    broadcast(command)     { /* all units */ },
  },
};
```

**The normalized record** (the stable contract the engine depends on):

```js
{
  id,                 // stable unique id for the unit
  shortId,            // display id
  label,              // friendly name (project / bot / agent)
  title,              // plain-language "what this unit is about"
  intent,             // its goal / mandate
  context,            // array of chips, e.g. ["feat-branch"] or ["Hyperliquid", "+2.3%"]
  recent: [ { actor, kind, summary, ts } ],  // ring-buffered recent events
  lastAction,         // one-line "doing now"
  lastActivityTs,     // ms epoch of true last activity
  statusInputs: { … } // adapter-specific signals the engine maps to a status
}
```

Notes: the engine groups records by `id` (freshest wins), applies `liveness`, computes `status`,
sorts by your `statuses` order then recency, and runs `project` to produce the public row. The four
worked examples are `adapters/claude-code.js`, `adapters/fleet.js`, `adapters/mev-searcher.js`, and
`adapters/validator-fleet.js`. The two file-trail adapters share `adapters/_filetrail.js` (discover
glob, streamed jsonl parse, tail-read liveness, control-file append); the validator adapter is
chain-side and doesn't use it. Stream large trails (don't load them whole); bound any wide scan's
concurrency. Zero runtime dependencies, Node ≥18.

### The four-ingredient fit test

A domain is a Conductor adapter — rather than a rewrite — when it has all four. Naming them up front
tells you what each hook becomes:

1. **A fleet of units with intent.** Many semi-autonomous workers, each with a goal you can state in
   one line (a bot's mandate, a validator's "stay in consensus"). → `parse().title` / `intent`.
2. **A trail that already exists.** The unit emits its own activity — an append-only log, or a
   third party (the chain) reports on it — so observation is read-only and zero-instrumentation. →
   `discover()` + `parse()`.
3. **A liveness signal.** Something that says "alive right now" distinct from "healthy": a heartbeat,
   a fresh feed event, presence in a consensus set. → `liveness()`.
4. **Supervise-by-exception status.** A small ordered vocabulary that floats the one unit needing
   attention to the top (wedged, delinquent, feed-dead). → `statuses` + `status()`.

Control is the optional fifth ingredient — opt-in, structured (never shell-interpolated), with a
confirm token on anything destructive and **no destructive broadcast**. Candidates that fit the
recipe: DER/VPP dispatch, data-pipeline / ETL runs, CI fleets, crawler swarms, GPU training jobs.

## License

MIT
