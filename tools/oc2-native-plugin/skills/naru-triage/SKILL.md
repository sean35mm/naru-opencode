---
name: naru-triage
description: Diagnoses bugs, regressions, failing tests or incidents when asked why something failed or to diagnose and fix it.
---

# Naru Triage

Reproduce the reported trigger and compare expected with observed behavior. Trace the failing path. When explanations compete, choose a check that predicts different outcomes for each and report what it ruled out.

If reproduction fails, distinguish a blocked setup from a successful run without symptoms. State what you tried, where the evidence ends and the missing input, environment detail or observation that would distinguish the remaining explanations.

For “why did this fail?”, report the best-supported diagnosis and next check without editing. For “diagnose and fix”, address the supported cause and rerun the original trigger. State what remains unverified.
