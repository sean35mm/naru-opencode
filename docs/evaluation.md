---
title: Compare private reviews on frozen PRs
description: Compare production decisions, individual models and review teams on the same historical patches.
---

`naru evaluate FILE` replays saved answers offline. It reads local JSON and prints JSON to stdout. It never fetches a PR, posts, writes review history or updates routing. No login is needed for replay. Use `naru reviews --benchmark` for the separate synthetic benchmark.

## Freeze the sample before comparing

Get approval for the exact revisions and models. Keep the file outside the checkout, owned by you, mode `600`. Configure the same permissions on `~/.naru/reviews.json` with your account, repositories and subscription routes. Each repository must appear in both the global list and every selected route, including the coordinator. Normal route expiry rules apply even to replay. The evaluator checks the whole sample first and rechecks route eligibility at each call.

Choose both clean and defective historical PRs. For each, copy the original objective, base/head commits and complete patches as they appeared **before review**. Remove secrets, outcome hints, comments, subsequent fixes and reviewer names. Use 1–100 unique files (`added`, `modified`, `removed` or `renamed`), up to 100 KiB of encoded evidence. Naru checks structure and common secret patterns; only you can verify provenance, completeness and redaction.

Record production's actual verdict, duration in milliseconds and final blocking findings for that revision. Use `clear` or `held` with `findings: []`, or `blocking` with one or more findings. Independently verify defects by reproduction or a confirmed fix. For each verified blocker supply the changed path and a distinctive literal phrase or identifier in `body`. Use `[]` only for verified clean cases. Don't tune phrases after seeing candidate answers.

This fictional example is a complete offline file. Substitute your configured model references, including effort, in both `pairs` and `replay`.

```json
{
  "pairs": [["opencode-go/deepseek-v4.1-flash#high", "opencode-go/glm-5.3-flash#high"]],
  "cases": [{
    "repository": "org/app", "number": 42,
    "baseSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "headSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "objective": {"title": "Extract pricing", "body": "Preserve invoice totals."},
    "files": [{"path": "pay.js", "status": "modified", "patch": "@@ -1 +1 @@\n-return price * quantity;\n+return price;"}],
    "verifiedBlockers": [{"path": "pay.js", "body": "quantity"}],
    "production": {"verdict": "clear", "elapsedMs": 8200, "findings": []},
    "replay": {
      "opencode-go/deepseek-v4.1-flash#high": {
        "complete": true, "reviewedPaths": ["pay.js"], "summary": "Multi-unit totals changed.",
        "objectiveAssessment": {"source": "pull-request", "status": "missed", "confidence": "High", "summary": "Totals changed", "rationale": "Only one unit is billed."},
        "findings": [{"path": "pay.js", "priority": "P1", "severity": "High", "confidence": "High", "body": "Restore multiplication by quantity to avoid underbilling."}]
      },
      "opencode-go/glm-5.3-flash#high": {
        "complete": true, "reviewedPaths": ["pay.js"], "summary": "Checked pricing.",
        "objectiveAssessment": {"source": "pull-request", "status": "met", "confidence": "High", "summary": "Pricing preserved", "rationale": "Single items cost the same."},
        "findings": []
      },
      "0:opencode-go/glm-5.3-flash#high": {
        "complete": true, "reviewedPaths": ["pay.js"], "summary": "Two units now cost one.",
        "objectiveAssessment": {"source": "pull-request", "status": "missed", "confidence": "High", "summary": "Invoice totals changed", "rationale": "The single-item check missed multi-unit orders."},
        "findings": [{"path": "pay.js", "priority": "P1", "severity": "High", "confidence": "High", "body": "Restore multiplication by quantity to avoid underbilling."}]
      }
    }
  }]
}
```

Add rows `[A,B]`, `[A,C]`, `[A,B,C]` to compare combinations of distinct families. Each live pair gets a fresh native team. The first two models review independently and the last model coordinates, even when both agree. Replay keys are model references for blind answers and `zero-based-pair-index:model` for the coordinator's complete assessment. Missing decisions hold the affected review; replay never falls back to a provider.

**Only after inspecting the entire file and approving quota use**, run `naru evaluate FILE --use-subscriptions` manually outside CI. This ignores `replay` and sends evidence and independent reports to configured OpenCode providers. Budget three sessions per pair per case, each with potentially multiple provider calls. Provider data policies still apply.

For historical cases, `naru evaluate FILE --use-subscriptions --checkout` also fetches each exact `headSha` from its configured GitHub repository. Use it only when you approve sending [surrounding source](/naru-opencode/automatic-reviews/#inspect-callers-and-unchanged-source) to the selected providers. Each team receives a separate filtered copy of the same source. Supply real, fetchable revisions and verify the patches match them. Offline replay and the synthetic benchmark do not fetch source.

## Read the comparison

Cases and pairs follow file order. Reviewer totals use each model’s first assignment per case. Pair totals measure each team's release verdict and elapsed wall time. A hit requires the same path and exactly one case-insensitive phrase match. Duplicate hits count once. Unmatched or ambiguous claims count as false positives, even on defective PRs. Unmatched verified defects count as misses. Holds are separate abstentions, never successes. Check hold counts before preferring a lower miss rate. Replay time measures local processing only; don't compare it to provider latency.

Phrase matching can miss paraphrases or reward a wrong diagnosis. Use `naru evaluate FILE --details` to inspect private finding text and challenge evidence locally. Have a second person hide model identities and shuffle results. For each claim record whether the trigger reproduces, impact warrants blocking, evidence identifies the cause, and the fix is actionable. Mark duplicates, overlooked defects and unjustified holds. Reconcile disagreements against the frozen code before choosing a pair. Keep detailed output out of logs and source control; retain only sanitized counts with the Naru version, model efforts and evidence digests.
