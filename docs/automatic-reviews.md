---
title: Automatic PR reviews
description: Review selected repositories privately and authorize GitHub submissions separately.
---

`naru reviews` reads local results. Nothing starts automatically. Run `naru reviews --once` to check your selected repositories privately, or `naru reviews --watch` to repeat the check every five minutes. Both send evidence to the configured providers and consume subscription quota. Neither posts to GitHub by default.

## Start with a trusted repository

1. Use Node 24 and sign in to github.com with `gh`. Confirm the login with `gh api user --jq .login`. Start the watcher from a trusted directory outside the reviewed checkout.
2. [Qualify each subscription route](/naru-opencode/review-inference/). Interactive workers are not automatically eligible. If you cannot guarantee subscription-only use or authorize sending repository data and prior feedback, do not run the watcher.
3. Create `~/.naru/reviews.json` outside the checkout, owned by you and readable only by you (`chmod 600`). Use your GitHub login, approved repositories and exact references from `naru providers`. These manual permissions last until you remove them. For temporary access, add `expiresAt` with a UTC timestamp to each route.

```json
{
  "account": "your-login",
  "repositories": ["your-org/private-repo"],
  "routes": [
    {
      "model": "openai/gpt-6.3-astra#high",
      "repositories": ["your-org/private-repo"],
      "subscriptionOnly": true
    },
    {
      "model": "claude-agent/opus#high",
      "repositories": ["your-org/private-repo"],
      "subscriptionOnly": true
    }
  ]
}
```

4. Run `naru providers` to check routes without inference. After verifying spending controls, run `naru reviews --benchmark` on synthetic inputs. Inspect usage and client behavior before running `naru reviews --pr 'your-org/private-repo#123'`. Read the result with `naru reviews`. Inspect `naru reviews --json` for individual reports, the coordinator's decision, requested and observed OpenCode models and session IDs. Treat this output and `~/.naru/reviews.sqlite` as private.

## How Naru selects reviewers

For Amp or another client, run `naru reviews --pr 'owner/repo#123' --json` from a trusted directory. This private command returns one object for the configured account and exact base and head, including `status`, `cached` and `result`. Check both SHAs against GitHub before reporting a verdict. Read `result.sessions` for observed models and the coordinator's full report. Only `private` and `posted` indicate finished assessments. Omit `--publish`: this mode never submits a review. Without `--pr`, `--json` lists the entire private history.

`--pr` checks one open, non-draft PR. Only you should start it. `--once` and `--watch` require `"unattended": true` on at least two Go families, for example `opencode-go/deepseek-v4.1-flash#high` and `opencode-go/glm-5.3-flash#high`. Polling includes **all open, non-draft PRs** in scope, including contributions from forks. Stop a foreground watcher with Ctrl+C. Restart it after editing settings.

Naru checks routes in order before collecting evidence. The first two available families review independently. Different efforts and direct versus Go access to Grok do not count twice. If fewer than two families qualify, the revision stays eligible for a later run.

Native Naru coordinates every review on the third eligible family, or the second if only two qualify. It assigns complementary investigations to both pinned workers before seeing either verdict. Each reads the same frozen objective, patches or recovered files and prior feedback. Naru checks the results against the evidence even when both agree.

The team uses the interactive review skill to look for concrete regressions, including nonblocking ones. `naru reviews` shows the coordinator's findings. `naru reviews --json` also includes individual reports. The CLI applies the release threshold separately, so a clear release verdict can still have private findings.

Each review uses one coordinator session and two child sessions. Reads, delegation and background notifications can each add provider calls. The CLI allows ten minutes for the team to finish and does not automatically rerun a malformed review.

After a timeout or other hold, run `naru reviews --pr 'owner/repo#123' --retry-held --json` to review that exact revision privately again. A completed retry replaces the held result. An interrupted retry restores the hold. Naru refuses retries after a submission attempt, on a new revision, during another review or with `--publish`.

Naru can use a partial report alongside a complete one for a private decision. Missing worker receipts, incomplete evidence, initial inputs over 100 KiB, failed requests and unresolved or invalid final decisions hold the review. Coverage acknowledgements cannot prove what a model understood.

## Inspect callers and unchanged source

Run `naru reviews --pr 'owner/repo#123' --checkout` when the patch alone may leave out a caller, guard or related test. You can also pass `--checkout` to `--once` or `--watch`. **Only use this option if all selected providers may receive excerpts from unchanged files.** It applies to every eligible revision in that run. The normal review history still applies: adding the option does not reopen a previously reviewed revision.

Naru uses Git and your `gh` login to fetch the exact head SHA into a temporary directory. It verifies the revision and file contents and deletes the Git directory before inference. OpenCode's native `read` tool can access the frozen brief and a separate filtered text copy under `source/`. The CLI removes that copy when the review ends. Agents have no shell, edit or GitHub tools.

The checkout excludes hidden paths, common credential paths, symlinks, submodules, binary files and files over 512 KiB. Secret detection is best effort. Naru stops if the selected files exceed 20,000 files or 64 MiB. These limits apply after the shallow Git fetch. Long lines and large results can be clipped. If you need more context or a running test, review interactively.

## Enable publishing separately

After checking private results, add `--publish comments` or `--publish formal` to **one** `--pr`, `--once` or `--watch` run. This authorizes submissions as the configured account for every new eligible revision in scope during that run. Manual and polled reviews share the same history. A private or held result is never retroactively published. Use the interactive review command to revisit an unchanged revision.

| Mode | What reaches GitHub |
| --- | --- |
| Default | Nothing. |
| `--publish comments` | Verified release blockers, as a comment. |
| `--publish formal` | Approval only for complete, clear assessments. Verified blockers can request changes. Your own PRs can only receive comments. |

Publication needs two complete independent reports and a complete coordinator assessment. Approval requires all three to be clear. For a blocker, another family must have reported the same path and finding text as the coordinator, both with high confidence, P0/P1 priority and High or Critical severity. A newly discovered or rewritten claim stays local for inspection. A private conclusion alone never grants permission to post.

The local publisher checks the account, open state, draft flag, base, merge base, head, coverage and feedback before submitting a single review through `gh api` with the reviewed `commit_id`. GitHub can still change between the final read and the write. No mode merges PRs or runs code from them.

One local database coordinates processes on the same machine. A new base or head triggers fresh analysis. A prior Naru submission on the same head may prevent another post. Interrupted work before submission can run again. If the submission may have reached GitHub, the next poll looks for a matching author, commit and marker, even on a closed PR. An `unknown` receipt requires inspection, never a blind retry. Keep the database intact and use only one machine per account and repository.
