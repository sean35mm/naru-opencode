---
title: Automatic worker model updates
description: Track qualified stable releases, preview worker changes and roll back an upgrade.
---

Workers stay pinned until you opt them in. Naru upgrades only within the same provider, family and effort. It never changes the coordinator. A successor needs subscription approval and either your exact benchmark attestation or a passing automatic comparison.

| Provider | Supported versioned IDs (examples) |
| --- | --- |
| `openai` | `gpt-6.2-astra` (medium or high), `gpt-6.2-sol` |
| `xai` | `grok-4.7` |
| `opencode-go` | `grok-4.7`, `deepseek-v4.1-flash`, `glm-5.3-flash` |
| `claude-agent` | Versioned `opus`, `sonnet`, `haiku` or `fable` only if the host exposes exact upstream IDs, for example `opus-5.5` or `claude-sonnet-5-5` |

Use an explicit catalogue effort (`low`, `medium`, `high`, `xhigh` or `max`, subject to Astra's restriction). Grok on xAI and Go are separate routes. Naru preserves the Claude ID format and never guesses a version for an alias such as `claude-agent/opus#high`. The provider can still change what an alias serves. Fast models and unversioned IDs cannot opt in.

## Track existing workers

Close existing OpenCode sessions first. Run these commands from the trusted project directory where you will launch Naru. Substitute exact references from your own list.

```sh
naru models --list
naru models --track 'openai/gpt-6.2-astra#medium,openai/gpt-6.2-astra#high'
naru models --status
```

Tracking records a preference. It does not approve billing. **Before the next launch, qualify the current routes and any successors** as described below. If you cannot establish subscription-only use, leave tracking off.

## Qualify the actual route outside the catalogue

Only a trusted operator or local policy tool should supply `naru-subscription-routes.json` beside the native `opencode.json` (normally `~/.config/opencode/`, or the root selected with `--dir`). Use an owner-only regular file, mode `0600`, outside the project. Do not accept a file from a repository, worker or model. Naru keeps this operator-owned file on uninstall.

Confirm that the **actual account, credentials, provider package, endpoint and project configuration** enforce subscription-only requests, including retries and auxiliary calls, even after a limit is reached. Disable pay-as-you-go fallback and extra usage. Confirm the same approved data handling policy applies to every listed reference. A catalogue entry, login, zero displayed price or successful request cannot establish these facts. Never put credentials in this file.

Example format only. The example is expired and uses a placeholder package. Use the actual package identifier from the verified provider, the absolute directory from `pwd -P`, a short UTC expiry and only exact qualified references.

```json
{
  "schemaVersion": 1,
  "directory": "/absolute/path/to/project",
  "providerPackages": {
    "openai": "verified-openai-package",
    "opencode-go": "verified-go-package"
  },
  "expiresAt": "2025-01-01T00:00:00Z",
  "billing": "subscription-only",
  "meteredFallback": false,
  "retries": "subscription-only",
  "auxiliary": "subscription-only",
  "dataPolicy": "same-approved-policy",
  "references": [
    "openai/gpt-6.2-astra#medium",
    "openai/gpt-6.2-astra#high",
    "openai/gpt-6.3-astra#medium",
    "openai/gpt-6.3-astra#high",
    "opencode-go/grok-4.7#high",
    "opencode-go/grok-4.8#high"
  ],
  "privateBenchmarkPassed": [
    "openai/gpt-6.3-astra#medium",
    "opencode-go/grok-4.8#high"
  ]
}
```

List the verified package for each managed provider. Existing OpenAI-only files can keep `providerPackage` instead of `providerPackages`. If the provider guarantees subscription-only access and the same data policy for every stable minor release, `references` also accepts Astra scopes such as `openai/gpt-6.*-astra#medium`. This covers billing for that major series and effort only.

After a private, blind comparison against your current workers, add only exact routes that passed your criteria for bug detection and false positives to `privateBenchmarkPassed`. Never use a wildcard here. In the example, Astra high stays on 6.2 even though billing permits 6.3. Naru sends no benchmark prompts by default. Current workers need subscription approval even when pinned after rollback.

For ongoing consent, **replace** `expiresAt` with `"durable": true`. Supply exactly one of these. Durable consent lasts until you revoke it and does not enable inference by itself.

This file is an explicit attestation. Naru checks the directory, package, consent and references but cannot independently inspect your account or enforce provider billing. Remove it before changing accounts, credentials or routing, then qualify again. An unqualified **current** managed route blocks launch. The check covers managed references only. Check the coordinator and manually selected workers separately. Running OpenCode directly bypasses Naru's preflight.

## Opt in to automatic comparisons

Add `"automaticBenchmarkProviders": ["openai"]` to the same file to allow OpenAI comparisons and automatic rollback. List each provider separately. A connected account or package entry alone grants no permission. Both versions must match `references`. Confirm the subscription and data policy also hold in a clean OpenCode session without project or personal configuration. Remove the provider from this list to stop automatic comparisons and rollback. Manual attestations still apply.

On `naru start` or `naru models --refresh`, Naru considers the newest approved stable successor per tracked worker. Exact manual passes skip inference. **One fresh comparison per invocation uses up to eight prompts** against your subscription. Other uncached comparisons wait until another refresh. Each version sees the same four synthetic patches in separate tool-disabled sessions, without labels, repository contents or the other model's answers. The successor must catch both regressions and introduce no new false positives. It can repeat at most one false positive from the incumbent. This small check cannot establish performance on your code.

Naru saves private `naru-benchmark-<digest>.json` files beside the policy, keyed by project directory, package, exact model pair and fixture suite. They contain errors by fixture path or an incomplete status, never model answers. Concurrent launches share the claim. A rejection, interruption, rate limit or invalid response keeps the incumbent and prevents an automatic retry of that pair. To retry, stop all refreshes, correct the cause and delete only the matching record. This can consume another eight prompts. Clear affected records when changing accounts.

If an upgraded worker loses catalogue eligibility, Naru restores and pins its previous version only when the provider opted in, both routes remain approved and the previous version is still eligible. Otherwise it pauses. A failed catalogue request never triggers a downgrade.

## Preview, refresh and undo

```sh
naru models --preview
naru start
```

Preview shows proposed replacements and pending comparisons without saving or sending prompts. `naru start` runs the preflight before a new session. `naru models --refresh` applies the same update without launching the interactive session. Naru requires an active, enabled catalogue entry with matching upstream ID, tools and text input/output. It preserves pool order and refuses duplicate workers. Discovery uses local OpenCode metadata endpoints without sending inference requests.

Naru checks the coordinator and exact worker inventory in a fresh private OpenCode host. It never reloads a running session. Restart existing clients after a change. If discovery fails or is rate limited, the preflight stops without retrying. If registration fails after an upgrade, Naru attempts to restore the previous selections without overwriting concurrent edits. Resolve the cause and rerun the preflight before dispatch.

```sh
naru models --rollback --dry-run
naru models --rollback
# Or keep a current worker at its exact version:
naru models --pin 'openai/gpt-6.3-astra#high'
```

Rollback restores and pins each upgraded worker at its own previous version, without needing the catalogue. Pinning clears that worker's rollback target. Both keep subscription checks enabled on subsequent launches. Use `--track` again to resume upgrades. `naru configure` preserves tracking for workers you keep. Replacing the pool with `naru models --set` resets tracking, rollback and managed-route checks for the whole pool.
