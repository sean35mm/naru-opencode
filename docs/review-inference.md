---
title: OpenCode review subscriptions
description: Use the accounts already connected to OpenCode for private Naru reviews.
---

OpenCode owns authentication, model discovery and inference. Naru chooses reviewers, checks their work and keeps GitHub access in the parent process. There is no separate Naru login.

1. On the review machine, check `opencode auth list`. Manage connections with `opencode auth login`. Claude Agent needs a compatible local Claude Code login and an OpenCode version that exposes it.
2. Run `naru providers --json`. This reads the local OpenCode catalogue and connection metadata without sending prompts. Use an exact `provider/model#effort` from `models` in [review settings](/naru-opencode/automatic-reviews/). `routes` shows which configured entries are blocked.
3. Check that your subscription covers the exact route, that paid extras and fallback are disabled, and that the provider can receive the code and prior feedback. Verify remaining quota and retention with the provider. `subscriptionOnly: true` records your confirmation until you remove the route or its optional `expiresAt` passes. It cannot enforce provider billing. Recheck permissions when changing plans or accounts.

## Which models can review?

| OpenCode connection | Families | Allowed triggers |
| --- | --- | --- |
| `openai` via OAuth | GPT, including Astra and Sol | Manual and benchmark |
| `claude-agent` | Opus, Sonnet, Haiku | Manual and benchmark |
| `xai` via OAuth | Grok | Manual and benchmark |
| `opencode-go` | DeepSeek, GLM, Grok | Manual and benchmark, plus polling if explicitly approved |

Naru excludes mixed API-key and OAuth connections for OpenAI and xAI. Claude Agent can use a local login without an OpenCode credential entry. Confirm the active Claude account yourself. Fable stays excluded because noninteractive use can consume credits. For Go, turn off **Use balance**, check the shared plan allowance, and approve unattended use only where permitted. Do not wire manual reviews to webhooks or CI.

## What changes from interactive use?

Naru starts a private loopback OpenCode server from `PATH` with a disposable evidence directory and temporary configuration. It reuses the local account store and built-in integrations, without loading your project configuration, custom provider definitions or interactive Naru plugin. Models that depend on those settings may be absent. Run on a trusted host: this is not an OS sandbox.

The CLI checks native worker registration, permissions and route eligibility before dispatch. Only the coordinator can delegate, and only to the two named workers. All three can read frozen evidence. The CLI checks assistant models, efforts, child identities and completion before accepting the final answer. It requests session deletion afterward. OpenCode may retain logs or interrupted sessions. Provider retention and internal retries still apply. Receipts identify the OpenCode model, not the upstream version behind an alias. Naru does not query provider quota APIs.

If you tried the previous review adapters, replace `profile`, `executable`, `opencode` and `qualificationFile` with the [current route format](/naru-opencode/automatic-reviews/). Never put a key in `reviews.json`. Naru does not import or delete old credentials. Revoke unused grants with the provider.
