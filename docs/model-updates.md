---
title: Automatic model updates
description: Let Naru switch to new versions of the models you use, and undo a switch.
---

Naru keeps your chosen models until you change them. If you turn on automatic updates for a provider, `naru start` looks for newer versions of the same models, checks that your account can use them and switches before opening OpenCode. This applies in every project.

## Turn it on

Run `naru configure` and answer the question for each provider, or use the provider names directly:

```sh
naru models --track openai,xai,opencode-go
naru models --status
```

**Turning on a provider lets Naru send it one short message for each new model.** Check that your plan covers new models and that paid overage is off. Naru cannot see your billing settings or remaining usage.

Open Naru with `naru start`. Running `opencode` directly skips the check.

## What gets updated

Naru changes only the version. The provider, model type and effort stay the same, so `gpt-6.3-astra#high` can become `gpt-7-astra#high`, but `glm-5.3-flash` never becomes `glm-5.4`.

| Provider | Models |
| --- | --- |
| `openai` | Versioned GPT models, such as Astra, Sol and Luna, including Fast versions |
| `xai` | Grok |
| `opencode-go` | Grok, DeepSeek, GLM, Kimi, Qwen and MiniMax |
| `claude-agent` | Numbered Opus, Sonnet and Haiku models, such as `claude-opus-5-5` |

Plain Claude names such as `claude-agent/opus` have no version for Naru to change. Claude Code decides which version they use, so keep it up to date. Naru does not update Fable because some plans bill it as extra usage.

The same update applies to the models in `~/.naru/reviews.json`, which `naru reviews` uses. Your approved repositories and other review settings stay the same. An alternate installation selected with `--dir` never changes that file.

Naru does not add new model lines or change the main agent's model. Choose that one in OpenCode.

## When Naru does not switch

Naru ignores beta and retired models, and any version released before the one you use. It also keeps your current model when:

- **OpenCode doesn't list the new model yet.** OpenCode refreshes its list in the background, so a new release can take one more start to appear. If it still doesn't, update OpenCode.
- **The new model lacks your effort level.** Naru tells you which one it skipped.
- **The access check fails.** Naru reports the reason and waits a day before `naru start` tries again. Run `naru models --refresh` to retry now.
- **The provider uses an API key.** OpenAI and xAI must be connected by subscription login. OpenCode Go uses its own key.

A failed update check never stops OpenCode from opening.

The access check confirms only that the model answers. It does not compare quality, so undo the switch if a new version works worse for you.

## When a Go model uses your allowance faster

OpenCode Go models share one allowance, and a new version can use it much faster. For example, GLM 5.4 uses the Go plan's allowance about 13 times faster than GLM 5.3 at the same token prices.

Before switching a Go model, Naru compares both versions in OpenCode's public model list. **If the new one could use your allowance at least 1.5 times faster, `naru start` keeps your current model and tells you.** It does the same when it cannot compare them. Run `naru models --refresh` to switch anyway. That command switches every available update and prints the same warning first.

Naru cannot see your plan or how you use the model, so the warning shows the worst case across the Go plans. To stop the reminder, keep the model with `naru models --pin`, which also stops later updates to it.

## Preview, undo or stop

```sh
naru models --preview              # show available updates without sending anything
naru models --refresh              # check and switch now
naru models --rollback             # return to the previous versions and keep them
naru models --pin xai              # stop updating a provider
naru models --pin 'xai/grok-4.7#high'   # keep one model at this version
```

Restart open OpenCode sessions after a switch or rollback. To resume updates after a rollback, run `naru models --track` with the provider again. This also clears the pins for that provider.

Replacing the pool with `naru models --set` keeps your update choices.

## Coming from Naru 2.0.0

Tracking for individual models no longer applies, and `naru start` tells you if you had it set up. Turn on the provider instead. Naru no longer reads `naru-subscription-routes.json` or `naru-benchmark-*.json` in your OpenCode configuration folder, so you can delete them.
