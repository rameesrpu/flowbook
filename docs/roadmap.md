# Flowbook roadmap

Where Flowbook is going and in what order. Detailed, ready-to-run briefs live in
[agent-workflows/backlog.md](agent-workflows/backlog.md); per-feature decisions and open points
live in [tracker.md](tracker.md).

## Direction (changed 2026-11-28)

**Main purpose: code intelligence for coding agents** working on large embedded C/C++ stacks.
Instrument the stack, record what really happens in conformance tests and scenarios, compress it
into reference flows, components and lessons an agent can query (MCP + clangd), and keep it
checked against the code. Human review of diagrams is secondary. Umbrella design:
[2026-11-28-code-intelligence-design.md](superpowers/specs/2026-11-28-code-intelligence-design.md).

Still holds from 2026-11-15:

- **Audience:** embedded and firmware teams working on large C/C++ protocol stacks on an RTOS
  (state machines, mailboxes, queues, tasks, events posted in one place and handled in another).
- **Deployment:** local and CI only. No server; git is the database.
- **Authoring:** bring-your-own agent (skill + CLI, later an MCP server). The UI stays read-only.
- **License and business:** free open source, MIT throughout.
- **"Enterprise" means:** flows you can verify against the code, CI checks, exports beyond VS Code,
  traceability to requirements and specifications, and speed on large codebases. It does not
  mean SSO, hosted portals, in-UI editing or paid tiers.

Approach for every feature: **rules find the sites in the code, the agent explains and confirms
the pairings, `flowbook check` keeps them honest.**

## Order of designs

Each design goes through brainstorm → design doc (`docs/superpowers/specs/`) → plan
(`docs/superpowers/plans/`) → subagent-driven build → final review.

| #   | Design                                                                                                                      | Status                                                                                     |
| --- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | Connection points and the editor jump (`Go to Reactor` / `Go to Sender`, `flowbook sites`)                                  | Done 2026-11-15 (`bdd6dfc..6f733c7`)                                                       |
| 1b  | Rule format follow-ups: mailbox keys, wrappers, key filters, bulk confirmation (backlog F1–F5)                              | Done 2026-11-21 (`design-1b-rule-format`)                                                  |
| 2   | State machines: states, transitions and what each transition triggers, found by rules and confirmed by agent                | Done 2026-11-21 (`design-2-state-machines`): CLI + lenses; diagram view later (backlog G1) |
| 3   | Code intelligence for agents (umbrella, approved 2026-11-28): pieces P1–P7 below                                            | Umbrella approved                                                                          |
| P1  | Trace library and capture format                                                                                            | Built 2026-11-28 (`design-3-code-intelligence`); hardware check with the user next         |
| P2  | Trace import and reference flows                                                                                            | Built 2026-11-29 (`design-3-p2-reference-flows`); hardware check next                      |
| P2b | Stable reference flows (dispatch-loop folding, task order by name, JSON value summaries)                                    | Built 2026-11-29 (`design-3-p2b-stable-references`); push/merge next                       |
| P3  | Reference diff (+ benchmark checkpoint)                                                                                     | Planned                                                                                    |
| P4  | Coverage check against test spec and network capture                                                                        | Planned                                                                                    |
| P5  | Clustering and the architecture record                                                                                      | Planned (needs the full suite captured)                                                    |
| P6  | MCP server + clangd (absorbs old design 4); a first cut over existing knowledge may run in parallel                         | Planned                                                                                    |
| P7  | Lessons from fixed failures                                                                                                 | Planned                                                                                    |
| —   | Old design 3 (walkthrough mode) deprioritized; old design 5 (spec references) becomes clause references in P4/P5/P7 records | —                                                                                          |

Why 1b before 2: state machines reuse the same rule matchers, and mailboxes pair poorly today
(8 of 13 mailbox sites unpaired in `examples/i-link`).

## Later

- Log replay in the diagrams: show a recorded trace (P2 reference flows) step by step in the webview.
- Nightly hardware runs in CI on a self-hosted runner, feeding the capture store (user-side harness).
- Marketplace / Open VSX publishing ([publishing.md](publishing.md)). The npm names `flowbook`
  and `flowbook-cli` are taken; pick another name before publishing.
- Backlog tracks A–E (webview polish, CLI shipped with the extension, examples in CI, README,
  RTOS notation).

## Out of scope

Embedding-based RAG inside Flowbook (spec search is a separate tool, linked by clause
references in P4/P5/P7 records); Flowbook calling a language model itself; languages other than C/C++; servers or accounts.
