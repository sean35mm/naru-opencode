---
title: Quickstart
description: Install Naru, pick worker models, select the coordinator, and ask for something.
---

## 1. Install

```sh
curl -fsSL https://raw.githubusercontent.com/sean35mm/naru-opencode/main/bootstrap.sh | sh -s -- --modify-path
```

This installs only the `naru` command and adds it to `PATH` in your shell profile. Open a new terminal, then run:

```sh
naru install
```

`naru install` registers Naru in `~/.config/opencode` and prints what it changed (`--dry-run` shows the plan without writing). You need OpenCode 2.0.15 or a later stable release on `PATH`, and Node 24.

## 2. Pick workers

```sh
naru configure
```

This offers models from OpenCode's catalogue and saves the ones you choose as workers. For a non-interactive setup, use `naru models --set provider/model#variant[,REF]`.

## 3. Select the coordinator

Start OpenCode from your project directory:

```sh
naru start
```

OpenCode keeps your default agent. Pick **`naru`** if it isn't already active, then choose a model for the coordinator.

## 4. Ask for something

```text
Rate limiting drops valid requests after a deploy. Find out why and fix it.
```

The coordinator decides how to split the work. Independent pieces go to workers in parallel; small ones it does itself. It reports what changed, which files it touched, and which checks actually ran.

The coordinator should stop at local changes unless you ask for delivery. Interactive workers have shell access, so this is guidance, not an access restriction. Use trusted projects and credentials.

## 5. Optional

- **Skills.** Ask for a plan, an impact analysis, a triage, or a review, or name a skill: "Use `naru-plan` to plan …".
- **PR review.** `/naru ship-review 123 --dry-run` reviews a pull request without posting. Drop `--dry-run` to post one evidence-gated review.
- **Health.** `naru doctor` checks the install without starting a session.

Continue with [installation](/naru-opencode/getting-started/installation/) for conflicts, v1 cutover, and uninstall, or [agents and workers](/naru-opencode/workflows/agents/) for how delegation and permissions work.
