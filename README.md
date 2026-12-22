# Naru for OpenCode

Naru is one agent you talk to in [OpenCode](https://opencode.ai). It does small jobs itself and splits bigger ones across a team of AI models working in parallel. You choose the models, using the accounts you have already connected to OpenCode.

It is most useful for reviewing pull requests. Models from different companies look for problems independently, then Naru checks what they found against the code before giving you one answer.

[Quickstart](https://sean35mm.github.io/naru-opencode/getting-started/quickstart/) · [Documentation](https://sean35mm.github.io/naru-opencode/) · [Changelog](CHANGELOG.md)

## Before you install

You need:

- macOS on Apple silicon, or Ubuntu x64. Windows and WSL are not supported.
- [OpenCode](https://opencode.ai) 2.0.15 or later, signed in to at least one model provider. `opencode auth list` shows your connections.
- [Node](https://nodejs.org) 24.
- `git`, plus the [GitHub CLI](https://cli.github.com) signed in with `gh auth login` if you want PR reviews.

**Naru and its workers can run commands and edit files without asking first.** They use your logins and are told to stay within your request, but nothing enforces that. Use Naru only in projects you trust. See [what is and isn't enforced](https://sean35mm.github.io/naru-opencode/reference/limitations/).

## Install

1. Download Naru and add the `naru` command to your terminal:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/sean35mm/naru-opencode/main/bootstrap.sh | sh -s -- --modify-path
   ```

2. Open a new terminal, then add Naru to OpenCode and choose your models:

   ```sh
   naru install
   naru configure
   ```

3. Go to your project and start:

   ```sh
   cd your-project
   naru start
   ```

4. Select `naru` in OpenCode's agent picker if it isn't already active, and choose a model for it.

The download is checked against its published checksum. `naru install` changes only Naru's own entries in your OpenCode settings and prints what it did. Add `--dry-run` to see the plan first. If it reports a conflict with an existing setup, see [installation](https://sean35mm.github.io/naru-opencode/getting-started/installation/#conflicts-and-v1-installs).

## Use it

Describe what you want in plain language:

```text
Rate limiting drops valid requests after a deploy. Find out why and fix it.
```

```text
Review PR 123. Have two different models check it independently.
```

Naru decides whether to split the work, tells you who is doing what, and reports what changed and which checks ran. You can ask for a specific model from your pool by name.

To see what the workers are really doing, open another terminal in the same project and run `naru activity`. It lists each assignment with the model that ran it, elapsed time and outcome. [More about activity](https://sean35mm.github.io/naru-opencode/activity/).

## Review pull requests

There are two ways to review. Use the first for everyday work, because Naru can explore the project and run tests. Use the second for a private report from the command line.

| What you do | What reaches GitHub |
| --- | --- |
| Ask Naru to review a PR | Nothing, unless you ask it to post |
| `/naru ship-review 123 --dry-run` in OpenCode | Nothing |
| `/naru ship-review 123` in OpenCode | **An approval, change request or comment from your account** |
| `naru reviews --pr 'owner/repo#123'` in a terminal | Nothing, unless you add `--publish` |

Asking for a review does not give Naru permission to merge.

The command-line review needs a [one-time setup](https://sean35mm.github.io/naru-opencode/automatic-reviews/) listing the repositories and models you allow. Two models from different families then review the PR separately, and Naru checks both reports. These reviewers can read the evidence but cannot run commands or edit files. Add `--checkout` to let them read unchanged source files too.

If Naru cannot reach a confident decision, it marks the review `held`. Treat those findings as leads to check.

Nothing runs in the background unless you start the [optional watcher](https://sean35mm.github.io/naru-opencode/automatic-reviews/#how-naru-selects-reviewers).

### From Amp or another tool

Any agent or script that can run commands on your computer can request a private review and read the result as JSON:

```sh
naru reviews --pr 'owner/repo#123' --checkout --json
```

This uses the models connected to OpenCode on that computer. Run it from a trusted folder outside the repository under review.

## Choose and update models

`naru configure` recommends models from connected OpenAI, Claude, xAI and OpenCode Go subscriptions, or lets you pick from everything OpenCode offers. It asks before saving. To set the whole list yourself, name each model with an optional effort level:

```sh
naru models --list
naru models --set 'openai/gpt-6.3-astra#high,claude-agent/opus#high'
```

Restart OpenCode after a change. Naru does not check your plan or remaining usage, so confirm with your provider that a model is covered by your subscription and that paid overage is off.

Models stay fixed until you change them. `naru configure` can also turn on automatic updates for each provider. `naru start` then switches to new versions of the same models, for workers and command-line reviews, after sending one short message to check that your account has access. Undo a switch with `naru models --rollback`. [More about automatic updates](https://sean35mm.github.io/naru-opencode/model-updates/).

## Update, check or remove Naru

```sh
naru upgrade      # install the latest release
naru doctor       # check that the installation is healthy
naru version      # show installed and latest versions
naru uninstall    # remove Naru from OpenCode
```

Restart OpenCode after upgrading or uninstalling. Upgrades keep your chosen models, and the previous release stays on disk so you can [go back](https://sean35mm.github.io/naru-opencode/getting-started/installation/#quick-install). To remove the `naru` command as well, delete `~/.naru` and its `PATH` line from your shell profile.

`naru doctor` checks the files and settings without contacting a model, so a healthy result does not prove your accounts work.

## Learn more

- [Agents and workers](https://sean35mm.github.io/naru-opencode/workflows/agents/): how Naru delegates, its skills and tools, and what each agent may do.
- [Review lane](https://sean35mm.github.io/naru-opencode/workflows/review-lane/): how interactive reviews gather evidence and post.
- [Review subscriptions](https://sean35mm.github.io/naru-opencode/review-inference/): which accounts work for command-line reviews.
- [Review benchmark](https://sean35mm.github.io/naru-opencode/review-benchmark/) and [historical evaluation](https://sean35mm.github.io/naru-opencode/evaluation/): compare reviewers privately.
- [Compatibility](https://sean35mm.github.io/naru-opencode/reference/compatibility/): tested versions and platforms.

For help, open an [issue](https://github.com/sean35mm/naru-opencode/issues). Report vulnerabilities through the [security policy](SECURITY.md).

## Develop

```sh
git clone https://github.com/sean35mm/naru-opencode.git
cd naru-opencode
npm ci
npm test                    # build, then run the tests
sh install.sh --dry-run     # show what installing this copy would change
sh install.sh
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [development guide](docs/development.md).

## License

MIT. See [LICENSE](LICENSE).
