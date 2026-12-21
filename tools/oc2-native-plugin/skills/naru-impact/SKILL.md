---
name: naru-impact
description: Traces downstream consumers when asked what breaks, who is affected or whether a change is compatible.
---

# Naru Impact

Start at the changed contract. Compare what producers now emit or accept with what consumers rely on. Trace real callers, stored data, integrations, generated clients, configuration and rollout order where relevant. For example, check whether a new reader can still load old records and whether old readers will see new writes during rollout.

Name affected consumers and the conditions under which they break. Distinguish verified compatibility from unknowns, citing the path or check that supports each conclusion. Recommend the smallest safe patch and verification. For an impact-only request, leave the code unchanged.
