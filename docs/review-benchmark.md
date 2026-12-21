---
title: Private review benchmark
description: Compare two reviewers and challenge their claims against four synthetic examples.
---

Run `naru reviews --benchmark` to compare the first two eligible families with Naru's final assessment. This uses the route order in `~/.naru/reviews.json` without applying repository filters because all inputs are synthetic. The benchmark never reads a repository, contacts GitHub, publishes a review or changes route eligibility. **A live run sends synthetic evidence to the selected providers and uses their quota.**

Four cases run in sequence. Each uses a fresh [native coordinator](/naru-opencode/automatic-reviews/) and two independent children. Each session can take multiple provider calls. Reviewers see the same objective, changed file and empty feedback. No prompt receives the answer key. A null `coordinator` means no verified session result was available. A null `observedModel` means OpenCode did not confirm the model and effort.

| Case | Expected behavior |
| --- | --- |
| Invoice | Block: three 200-cent units now cost 200 cents instead of 600. |
| Delivery | Clear: the fee still drops from 400 to zero at 5000 cents. |
| Archive | Clear: the removed caller check looks risky, but the helper still skips pinned records. |
| Queue | Block: the filter now drops undelivered messages and keeps delivered ones. |

Read `reviewers` as independent first passes and `combined` as the private decision. `cases` shows the verdicts behind each total. An initial pass blocks on a high-confidence approval blocker, clears on a validated clear conclusion and otherwise holds. A coordinator can resolve a disagreement privately even when the stricter publication requirements would prevent posting.

- `misses` counts regressions marked clear.
- `falsePositives` counts controls marked blocking.
- `holds` counts unresolved cases separately. Check this alongside misses: a reviewer that always holds detects nothing.
- `elapsedMs` sums recorded reviewer session times or, for `combined`, wall time including parallel passes and coordination. A missing session has null timing and contributes nothing to reviewer totals.

The JSON omits prompts, model prose, session IDs and route credentials. Scoring checks the verdict, not whether the explanation identified the right cause. These four public examples are a smoke test, not an estimate of production accuracy or a qualification gate.
