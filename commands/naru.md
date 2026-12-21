---
description: Naru convenience commands
agent: naru
subtask: false
---

Handle this Naru convenience invocation exactly as the current user request:

`$ARGUMENTS`

Supported syntax is `ship-review <pr> [<pr> ...] [--dry-run] [--comment-only] [--standard] [--concise|--detailed]`.

This invocation explicitly requests review and posting for each listed PR. Flags apply to the entire target list. `--dry-run` overrides posting intent and posts nothing. `--comment-only` limits the decision to COMMENT. Default to release-critical unless `--standard` is present. Use concise review content by default or with `--concise`; `--detailed` expands the review, not the chat receipt.

Load `naru-review` and follow its coordinator guidance. Never let one target's failure or ambiguity trigger or prevent another target's independent review or submission. After all targets finish, return only a terse per-PR list or table with profile, coverage and material gaps, decision, and delivery status (dry-run, posted, skipped, failed or unknown).
