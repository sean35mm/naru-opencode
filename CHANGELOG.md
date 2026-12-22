# Changelog

All notable user-visible changes are recorded here. The canonical semantic product version is the contents of [`VERSION`](VERSION).

## [2.1.0](https://github.com/sean35mm/naru-opencode/compare/v2.0.0...v2.1.0) (2026-12-22)


### Features

* update models automatically from one setting per provider ([#24](https://github.com/sean35mm/naru-opencode/issues/24)) ([ed5680c](https://github.com/sean35mm/naru-opencode/commit/ed5680cfb094ab6cfbe09129e41f7b9b0cf9db45))

## [2.0.0](https://github.com/sean35mm/naru-opencode/compare/v0.13.2...v2.0.0) (2026-12-21)


### Features

* coordinate private PR reviews and worker selection in native Naru ([#21](https://github.com/sean35mm/naru-opencode/issues/21)) ([f2b5c05](https://github.com/sean35mm/naru-opencode/commit/f2b5c052018565b3a64e20b227a68b58c1d38713))

## [0.13.2](https://github.com/sean35mm/naru-opencode/compare/v0.13.1...v0.13.2) (2026-10-30)


### Bug Fixes

* **compat:** accept OpenCode 2.0.15 and every newer stable release ([282b5ba](https://github.com/sean35mm/naru-opencode/commit/282b5ba8d6a52790932fc6ec3a245329767a5e06))
* **compat:** accept OpenCode 2.0.15 and every newer stable release ([70dd438](https://github.com/sean35mm/naru-opencode/commit/70dd4388002ca4bd0cabf381b10f195193109581))

## [0.13.1](https://github.com/sean35mm/naru-opencode/compare/v0.13.0...v0.13.1) (2026-10-09)


### Bug Fixes

* **native:** tune prompts from 14-day session audit ([24ae9f4](https://github.com/sean35mm/naru-opencode/commit/24ae9f4a382cc63589837e08a0044899210858b8))
* **native:** tune prompts from 14-day session audit ([19a9576](https://github.com/sean35mm/naru-opencode/commit/19a95764a0b1b6e040ea53e57c6f09659cb922a8))

## [0.13.0](https://github.com/sean35mm/naru-opencode/compare/v0.12.0...v0.13.0) (2026-10-06)


### Features

* **permissions:** allow all Naru tools by default ([782277c](https://github.com/sean35mm/naru-opencode/commit/782277ce1f5e3b10b1b91692a9962a4a4d42d32b))

## [0.12.0](https://github.com/sean35mm/naru-opencode/compare/v0.11.0...v0.12.0) (2026-10-06)


### ⚠ BREAKING CHANGES

* mutating naru commands no longer preview and prompt by default; they apply straight away, so scripts and habits that relied on the preview-first flow will now change the machine. Use --dry-run for the old preview output. --preview is kept as an alias for --dry-run and --apply is accepted as a no-op; combining --dry-run (or --preview) with --apply is an error. naru upgrade --dry-run reports the pending upgrade without downloading. All existing safety checks (fail-closed validation, locking and transactions, host version check, kept-modified-agent reporting) are unchanged.

### Features

* apply naru changes by default; add --dry-run ([c85708b](https://github.com/sean35mm/naru-opencode/commit/c85708b31d1bc870c15cd1ebd48a42ab9d7b2c81))
* **review:** simplify requested GitHub review posting ([757648c](https://github.com/sean35mm/naru-opencode/commit/757648cf5af4159190425f38c13146ace6eb7ec9))

## [0.11.0](https://github.com/sean35mm/naru-opencode/compare/v0.10.0...v0.11.0) (2026-09-29)


### Features

* add native naru uninstall ([941d845](https://github.com/sean35mm/naru-opencode/commit/941d8451ec89562d2c66262cff04e9b1a1c95169))
* add native naru uninstall; tidy bootstrap, dead helpers, and preview-era names ([682c979](https://github.com/sean35mm/naru-opencode/commit/682c979a1f3cc348a1612d222f1bedc090b423fa))


### Bug Fixes

* **bootstrap:** require Node 24 ([7c1a9f5](https://github.com/sean35mm/naru-opencode/commit/7c1a9f5696a82cdc8e5a34cfef93af34b02f9eeb))
* **doctor:** report absent agents when Naru is not installed ([b7912d6](https://github.com/sean35mm/naru-opencode/commit/b7912d6c2599fbb2df6ceea3a4401cb575db991c))

## [0.10.0](https://github.com/sean35mm/naru-opencode/compare/v0.9.0...v0.10.0) (2026-09-29)


### ⚠ BREAKING CHANGES

* `--legacy`, the v1 install/uninstall/rollback lifecycle, `naru doctor --legacy`, and the `stable` compatibility profile are removed. OpenCode 1.x is no longer supported; 0.9.0 was the last release with the v1 installer. `naru uninstall` and `naru rollback` are not yet available for native installs.

### Features

* remove OpenCode v1 legacy path ([6b07daf](https://github.com/sean35mm/naru-opencode/commit/6b07dafcbc516ee4c343bafb1031cf1c91f2f6d2))

## [0.9.0](https://github.com/sean35mm/naru-opencode/compare/v0.8.2...v0.9.0) (2026-09-29)


### ⚠ BREAKING CHANGES

* removes the `oc2` launcher (`oc2`, `oc2 naru ...`), the `install-oc2`, `naru-preview`, `naru-eval`, and `naru-session-report` tools, the `v2-beta-exploratory` compatibility profile of `naru-compat-smoke`, and the `test:preview:built`, `test:native-readers:built`, and `test:native-catalogue:built` npm scripts. Use `naru install`, `naru configure`, and `naru models` on OpenCode 2.0.15 instead.

### Features

* remove OC2 preview track ([38b601c](https://github.com/sean35mm/naru-opencode/commit/38b601c5b5d67965a69477296b0b0b8f393881a1))


### Bug Fixes

* **doctor:** read native configs larger than 64 KiB ([c60385e](https://github.com/sean35mm/naru-opencode/commit/c60385e0ed2c81e86c7fb0034ed81d49208eb843))
* **doctor:** read native configs larger than 64 KiB ([dbf643b](https://github.com/sean35mm/naru-opencode/commit/dbf643b58a0a09c0d0cb00de8b69d8d6673dbdad))

## [0.8.2](https://github.com/sean35mm/naru-opencode/compare/v0.8.1...v0.8.2) (2026-09-29)


### Bug Fixes

* **native:** accept OpenCode 2.0.x patch releases from 2.0.15 ([57d1db4](https://github.com/sean35mm/naru-opencode/commit/57d1db474df6d5c88b19eda5afda2a91528f6105))
* **native:** grant Naru skill access and add worker delivery guardrails ([a074527](https://github.com/sean35mm/naru-opencode/commit/a0745276532909382b81ce28f7701be4e58e9fa7))
* **native:** harden plugin command, config, and upgrade edges ([bb3b332](https://github.com/sean35mm/naru-opencode/commit/bb3b332593dee0bf7a91d202f9ba6f996f937c21))
* **native:** limit worker release deny to write subcommands ([03035c4](https://github.com/sean35mm/naru-opencode/commit/03035c4fd5bd47c88188e01f3836ba23aaa4787e))
* **native:** restore Naru skill access, add worker guardrails, accept 2.0.x patches ([da13e5a](https://github.com/sean35mm/naru-opencode/commit/da13e5ac2ca979dffa78bf4fa3b74e420984b4e3))

## [0.8.1](https://github.com/sean35mm/naru-opencode/compare/v0.8.0...v0.8.1) (2026-09-28)


### Bug Fixes

* improve coordinator model selection and explicit delegation ([0619293](https://github.com/sean35mm/naru-opencode/commit/06192936e20f311995de9c58791099ca765f5820))
* improve coordinator model selection and explicit delegation ([ac98ccf](https://github.com/sean35mm/naru-opencode/commit/ac98ccff9d0fd890791f93f80382b261fde485c3))

## [0.8.0] - 2026-09-28

### Changed

- Made native OpenCode v2 integration the default installation. OpenCode owns sessions, providers, permissions, background work, and persistence; the historical v1 installation is available only with `--legacy`.
- Replaced fixed worker roles with reusable native subagents for exact model/effort references. The parent model and thinking level remain user-selected in OpenCode.
- Added `naru configure`, `naru models --list`, and offline `naru models --set` for the global worker pool, including selection of all advertised effort variants.
- Added native installation diagnostics and gated release publication on qualification of the same packaged archive on macOS arm64 and Linux x64.

### Fixed

- Made configured workers visible to native delegation and clarified background-task outcome handling.
- Allowed explicit worker-pool restoration without requiring live catalogue discovery.
- Prevented concurrent first launches from reading another live process's lock staging file during profile initialization.

### Upgrade notes

- Native installation requires **Node.js 24** and OpenCode **2.0.15**. `naru upgrade` updates Naru, not OpenCode or Node.js.
- Existing native installations can update through `naru upgrade`; review the installation preview before applying changes.
- `naru configure` previews the selected worker pool; use `naru configure --apply` to save it. Restart OpenCode after installation or model changes.
- Automatic migration of historical v1 Naru assets is not included. The native installer refuses conflicting legacy assets rather than overwriting them; back up and migrate those assets before applying a native installation, or explicitly retain the historical installation with `--legacy`.
- Upgrade switches the global CLI before installation confirmation. Declining or failing installation leaves the new CLI available without updating the installed OpenCode integration. Native uninstall and rollback commands are not yet supported.
- Offline model selection does not verify provider availability or account entitlement. `naru doctor` reports installation health separately from live runtime qualification.

## [0.7.2] - 2026-09-08

### Changed

- Added review capability preflight and a single evidence-acquisition owner that shares immutable exact-SHA evidence and coordinates supplemental read-only local Git access.
- Centralized review drift and rate-limit handling across agents while preserving schema v5 evidence, freshness, and posting guards.

## [0.7.1] - 2026-09-02

### Fixed

- Bound GitHub compare responses to the canonical pull-request repository and immutable base/head identities, including fork-qualified heads and repository alias redirects.

## [0.7.0] - 2026-08-28

### Added

- Added schema v5 review identities with GitHub compare `diffBaseSha`, bounded status-aware exact-content recovery for `missing-patch`, and digest-bound recovery-batch provenance.
- Added the native `/naru ship-review` convenience command with independent batch processing, release-critical automatic decisions, concise rendering, dry-run and profile/state overrides, and no automatic follow-up tickets.

### Changed

- Valid patches that exceed line-map retention remain path-level complete while inline locations fail closed. New review mutations require v5; v2/v3/v4 keep historical marker and idempotency compatibility only.
- Evolved canonical schema v5 with review profile, output mode, bounded objective assessment, mechanically derived release-critical conclusions, manifest-bound PR objective text and completeness, and auditable decision metadata. Historical v2-v4 behavior remains read-only compatibility.
- Added strict optional persistent review defaults; they are injected into the orchestrator prompt but never authorize posting or formal state selection.

## [0.6.1] - 2026-08-25

### Added

- Added a strict TypeScript checking and build pipeline for the authoritative runtime, tool, plugin, and test sources.

### Changed

- Migrated the authoritative JavaScript and MJS sources to TypeScript and MTS while continuing to emit the existing JS and MJS runtime entry points and contracts.
- Routed CI, release packaging, compatibility checks, and installer tests through built artifacts, and updated the typed tests and documentation for the build-first workflow.

### Limitations

- Installing or running development commands from a source checkout requires `npm ci` and `npm run build` first; release archives already contain the built runtime artifacts.

## [0.6.0] - 2026-08-20

### Added

- Added schema v4 manifest-bound per-file coverage with bounded file-batch and feedback-page provenance.
- Added read operations for `pull-manifest`, manifest-bound `pull-files`, and bounded `pull-feedback`.
- Added limited-to-complete same-head review supersession under fresh authorization.

### Changed

- New review mutations now require schema v4; schemas v2 and v3 remain available only for compatibility and idempotency. Posting a limited review requires explicit current-message authorization.

### Fixed

- Prevented premature partial review posting and exact current-head duplicate reposting while retaining blockers for review decisions.
- Corrected repeated or oversized limitation rendering, same-head stale deduplication, ambiguous supersession recovery, GitHub CLI projected-pagination compatibility, and fail-open behavior when `changed_files` inventory metadata is missing.

### Limitations

- Missing patches remain limited rather than guessed, and semantic deduplication remains agent-owned. Patch evidence is limited to 1 MiB and 1,024 retained line-map entries per file, 16 MiB and 16,384 retained line-map entries per declared batch, and 32 MiB per transport response; crossing a line-map ceiling clears the affected map and digest and marks that evidence limited.

## [0.5.0] - 2026-08-11

### Added

- Added schema v3 formal pull-request review decisions: explicit current-message policies can authorize evidence-gated `APPROVE` or `REQUEST_CHANGES`, while the posting tool derives the event and accepts no raw event input.
- Added limited-evidence review comments with a generated warning; incomplete inventory or feedback integrity remains unpostable.

### Fixed

- Replaced patch-size heuristics with structural patch-completeness validation so complete large patches remain formally eligible while malformed, missing, redacted, or bounded-out evidence fails closed.

## [0.4.1] - 2026-08-10

### Fixed

- Hardened pull-request review posting with machine-readable mutation state, strict canonical-or-alias schema handling, complete-body size checks, and limitation-aware deduplication. Honest limitations remain publishable for complete reviews, while corrected tool calls are allowed only after a correctable pre-POST rejection; attempted or unknown POST outcomes remain terminal and never use another mutation path.
- Expanded the tool's nested schema and contract tests for aliases, fail-closed dual keys, preflight correction, mutation outcomes, limitations, body bounds, deduplication, and posting policy.

## [0.4.0] - 2026-08-07

### Added

- `naru doctor` validates the `models` block: it reports the configured class names and raises `invalid-models-block` with the exact parse error when the block is malformed — previously a typo silently removed every generated variant, since the plugin fails open by design.

### Changed

- `naru-dispatch` now works through generated agent variants instead of a custom tool. The plugin's config hook clones the base subagents into hidden per-class variants — `naru-reader-<class>`, `naru-runner-<class>`, `naru-writer-<class>` — with the class's model and thinking effort baked in, and the orchestrator dispatches them through OpenCode's native `task` tool. This restores the TUI's native subagent rendering: proper cards, click-to-open child threads, and thread cycling, with the class visible in the agent name. The `models` block in `naru-runtime.json` is unchanged; a class's first authenticated chain entry is baked into its variants at startup.

### Removed

- The `naru-dispatch` tool and its SDK session path. Model selection no longer creates sessions by hand, so Naru no longer carries custody of session-creation safety invariants — variants are byte-for-byte permission clones of the base agents, and OpenCode's task tool owns spawning end to end. The per-dispatch `effort` override is expressed as additional classes (for example `deep-max`) rather than a call argument.

## [0.3.0] - 2026-08-07

### Added

- The `naru-dispatch` plugin and tool: the orchestrator can now pick a model class per dispatch. An optional `models` block in `naru-runtime.json` maps class names (for example `light`, `standard`, `deep`) to ordered model chains like `"openai/gpt-5.6-sol@high"`; the tool description is generated from the configured classes, an optional per-dispatch `effort` overrides the chain default, chains fall through on failure, and an unconfigured or fully failed chain inherits the parent session model instead of failing the dispatch.
- Dispatch visibility: the running tool title and the child session title carry `agent · provider/model@effort`, results name the model that actually ran (including fallbacks), and the orchestrator reports a one-line dispatch ledger.

### Security

- Dispatched children are bound to their agent by name, so OpenCode applies the agent's own permission frontmatter; the dispatch prompt body never carries a `tools` map, session permissions passed at create are deny-only, only `naru` may call the tool, and children are denied `naru-dispatch` and `task`, keeping delegation at depth 1.

## [0.2.1] - 2026-08-06

### Fixed

- `naru install` and `naru upgrade` now pin copies instead of symlinks. A symlinked release install pointed into `~/.naru/versions/<version>`, which later upgrades supersede and users may prune, leaving dangling links in the OpenCode config. Installing from a cloned checkout with `install.sh` still defaults to symlinks, where `git pull` is the point.

## [0.2.0] - 2026-08-06

A large simplification. Naru is now thin hard walls and a free interior: the walls
are mechanical, and inside them the orchestrator plans and fans out on its own
judgment.

### Added

- `bootstrap.sh` and a `naru` command. `curl -fsSL .../bootstrap.sh | sh` downloads a checksum-verified release into `~/.naru` and installs the CLI without touching OpenCode configuration. `naru install`, `upgrade`, `doctor`, `uninstall`, `rollback`, and `version` front the existing installer; every mutating command previews and asks before applying.
- A release workflow that verifies the tag matches `VERSION`, runs the suites, publishes a tarball with a SHA-256 checksum, and installs that tarball into a disposable HOME before publishing.

### Changed

- Simplified the agent surface to `naru` plus three subagents: `naru-reader`, `naru-runner`, and `naru-writer`. Only `naru-writer` can edit files; readers are fail-closed read-only with no shell. Delegation remains depth-1.
- Agents no longer declare a `model:`; each inherits the user's configured OpenCode default, so Naru runs on any provider without configuration. Per-agent models are set through OpenCode's native `agent` block in `opencode.json`.
- Replaced fixed analysis modes and child-count ceilings with orchestrator judgment. The only concurrency setting is the `implementation.maxConcurrentWriters` brake.
- Migrated from the five retired Core slash commands and workflow-agent tree to four native on-demand skills: `naru-plan`, `naru-impact`, `naru-triage`, and `naru-review`.
- Kept review dry-run by default; only an explicit current natural-language request to the directly selected orchestrator can make one validated `COMMENT`-only post.
- Reinstall retires healthy manifest-owned legacy definitions while preserving, reporting, and backing up modified or unowned paths according to the reviewed preview.

### Removed

- Scheduling Protocol 2 and Protocol 3, the `naru-scheduler` tool and plugin, admission tokens, run manifests, work-item DAGs, and quality artifacts. Protocol 3 defaulted to `off` and could not refuse anything in `observe`.
- The `naru-delegate` plugin, generated model aliases, Sol xhigh escalation, and `naru-models.json`.
- The Naru Activity dashboard plugin, its TUI registration, and scheduler telemetry. Naru now ships no plugins.
- The TypeScript `src/` tree and release-candidate assembler; `tools/` and `scripts/` are now edited directly as plain JavaScript.
- The live-evaluation harness, and `--with-dashboard`, which is now a deprecated accepted no-op.

### Limitations

- Removing Protocol 3 removes no real enforcement: it was process-local, non-durable, off by default, and fail-open in `observe`. Enforcement continues to come from OpenCode's permission evaluation, the comment-only posting tool, and worktree path containment.
- Prompt policy is not a sandbox. Checkpoints, scope discipline, and evidence requirements are instructions to a model, not mechanisms.

## [0.1.0] - 2026-07-22

### Added

- Read-only `/naru-plan`, `/naru-impact`, `/naru-triage`, and `/naru-review` workflows, plus the explicit comment-only `/naru-review-post` boundary.
- The visible `naru` and Naru Minions workflow for scoped implementation, debugging, verification, and judgment, with fail-closed role permissions.
- Naru Delegate routing across Luna, Terra, and Sol profiles while preserving OpenCode's native Task and child-session behavior.
- Optional Protocol 2/3 scheduling, bounded shared or isolated worktree execution, transactional recovery metadata, and the opt-in full-TUI Naru Activity dashboard.
- Transactional installation with preview/apply boundaries, ownership manifests, conflict handling, backups, rollback, uninstall, and the provider-free read-only local doctor.
- Provider-free deterministic evaluation of sanitized summaries and a contract-gated live-evaluation scaffold whose current local adapter fails closed before OpenCode or provider execution.
- User, development, runtime, safety, and integration documentation, with repository CI covering Node tests, the Bun smoke test, installer tests, documentation builds, and whitespace checks.

### Limitations

- The scheduler is process-local and optional; it is not a sandbox, provider-wide concurrency cap, cross-process coordinator, or proof that reports or background work are correct.
- Worktree isolation is narrow Naru-owned recovery tooling and does not protect against unrelated external workspace mutation. Dashboard telemetry is unavailable in `opencode --mini` and is not global or durable.
- The initial entry does not establish a complete OpenCode, operating-system, runtime, dashboard, or compatibility support matrix. The existing [compatibility reference](docs/src/content/docs/reference/compatibility.md) records the release target, exclusions, and provider-free evidence boundary without claiming that the matrix passed.
- No paid benchmark, live model-quality result, or compatibility evidence is claimed by this entry. The contract-gated scaffold currently fails closed before OpenCode or provider execution, so no live-pilot result or provider cost is claimed.
