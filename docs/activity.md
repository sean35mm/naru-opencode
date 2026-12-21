---
title: Inspect a Naru swarm
description: See worker assignments, actual models, pending work and outcomes in OpenCode.
---

In chat, the coordinator should briefly name each assignment and explain what changed as results arrive. These are model-written updates. To check what actually ran, use `naru activity` in the directory where you started OpenCode. It shows the most recently updated, unarchived `naru` coordinator there. To inspect a specific conversation, including an archived one, pass its parent session ID:

```sh
naru activity --session ses_…
naru activity --session ses_… --details
naru activity --session ses_… --json
```

Use the printed `opencode -s` commands in the original project to open the parent or child. OpenCode holds the full conversation. Activity reads one local SQLite snapshot of the coordinator and its direct children. It never starts OpenCode, polls workers, sends prompts, or writes a second history. Rerun it for a new snapshot.

## A completed dispatch can still mean pending work

Each row represents one native `subagent` call. A worker name can appear in multiple sessions. A follow-up to the same child gets another round number.

- **Dispatch** describes the tool call. **Receipt** describes the child state that OpenCode returned to the coordinator. A `completed` dispatch with a `running` receipt remains pending without further evidence. Elapsed time for pending work is age, not proof the process is alive.
- **Status** uses the child's first idle outcome within the round, a recorded failure, a matching first-round background notice or an explicit child result. A tool completion alone gives no outcome. A follow-up can join an active run. If no outcome separates the two calls, the earlier round stays unknown. Late notifications carry no round ID, so the reader does not reuse them on continuations.
- **Requested** is the explicit model argument, if recorded. Naru usually requests a named worker instead. **Actual** lists distinct model references from child assistant messages, including `#variant` when recorded. A different route is visible without assuming why it changed. Current configuration, worker names and session defaults cannot prove what ran. Token counts sum recorded assistant usage for that round. They do not establish cost or subscription eligibility.

`--details` adds private excerpts of coordinator text at dispatch, the latest worker text, errors and the latest coordinator response (up to 300 characters each). Compare the evidence with the coordinator's decision. The tested hosts do not normally store a structured selection reason or disposition. Activity leaves those unknown rather than inferring agreement, dismissal or correctness from prose. Treat all output as private, including assignment labels. `--json` works with or without details and uses `null` or an empty model list for absent evidence.

## Standalone reviews

`naru reviews --pr`, `--once` and `--watch` print the team, elapsed times and outcomes to stderr. Each review runs in a separate native Naru session with two children. The CLI requests session deletion after review. Use `naru reviews --json` for the local reports, model receipts and coordinator assessment.

## Find the database

`--db PATH` takes precedence over `OPENCODE_DB`, then `$XDG_DATA_HOME/opencode/opencode.db` (normally `~/.local/share/opencode/opencode.db`). Use Node 24. The reader supports the inline messages observed in OpenCode 2.0.15 and the separate message parts observed in 2.5.1. These are internal formats. If the database is locked, retry after the writer finishes. If it is missing or incompatible, check the path and host version. Activity does not create or migrate the database.
