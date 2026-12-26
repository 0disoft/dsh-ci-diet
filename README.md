<p align="center"><img src="docs/assets/readme-banner.svg" alt="CI Diet" width="820"></p>

# CI Diet

[English](README.md) · [한국어](README.ko.md) · [简体中文](README.zh-Hans.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md)

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-ci-diet"><img src="https://img.shields.io/npm/v/dsh-ci-diet.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license: MIT"></a>
  <a href="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml"><img src="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

Analyze GitHub Actions workflows and run history to identify unnecessary runner usage and prepare reviewable YAML patches.

CI Diet is an alpha CLI and DeepSeek Harness (DSH) plugin. It scans workflow definitions offline and, when network access is enabled, reads GitHub Actions history through the `gh` CLI. It reports findings and drafts narrow YAML edits without modifying workflows automatically.

## Features

- **Static and history analysis**: Scans `.github/workflows` offline and optionally syncs runs and jobs via read-only `gh` API requests.
- **Approval-gated YAML patches**: Previews byte-range edits (`CD001`, `CD005`, `CD006`, `CD008`), verifies digests and backups, and requires human approval before writing.
- **Before/after measurement**: Compares selected workflow runs (`measure`, `compare`) and keeps observed runner seconds separate from modeled estimates.
- **PR and portfolio workflows**: Checks Git commit diffs for new candidates (`pr-check`), compares multiple checkouts (`portfolio`), generates periodic digests (`digest`), and reconciles GitHub usage CSVs offline (`billing reconcile`).
- **DSH integration**: Registers `ci_diet_*` model tools along with **Settings → CI Diet** and **CI Diet review**.

## Install

Requires Node `^22.19.0 || >=24.0.0`. The DSH plugin requires DSH `>=0.2.1-rc.2`.

```bash
npm install --global dsh-ci-diet@latest
ci-diet --version
dsh plugin --profile web add dsh-ci-diet@latest
dsh --profile web
```

The plugin registers the DSH tools (`ci_diet_scan`, `ci_diet_sync`, `ci_diet_report`, `ci_diet_prune`, `ci_diet_plan`) plus **Settings → CI Diet** and **CI Diet review**. Installing the package does not scan repositories or modify workflows. Without a global CLI install, use `npx dsh-ci-diet@latest` in place of `ci-diet`.

## Quick start

Run from the target repository. `scan` runs offline and saves a report. `sync --network` fetches recent runs and jobs through the authenticated `gh` CLI using read-only GitHub API requests.

```bash
ci-diet scan --cwd .
gh auth status
ci-diet sync --cwd . --network
ci-diet report --cwd .
ci-diet report --cwd . --format html --out report.html
```

`gh` needs read access to Actions runs and jobs; write access is not required. The HTML report is a single self-contained file with inline CSS, no scripts, and no external requests. In DSH, `ci_diet_scan` and `ci_diet_sync` both save reports to the configured state directory.

![CI Diet flow: scan, preview, human approval, apply, measure](docs/assets/workflow.svg)

## Patch workflow

Changes follow **scan → preview → approve → apply → measure**. DSH model tools (including `ci_diet_plan`) can only preview edits and compute a plan digest; they cannot approve, apply, or revert. Approval, application, and revert run through the CLI or **CI Diet review** using the plan digest suffix or change ID.

```bash
ci-diet plan --cwd . --rule CD006 --workflow .github/workflows/ci.yml --job test --step 1
ci-diet plans --cwd . --plan PLAN_ID
ci-diet approve --cwd . --plan PLAN_ID --confirm CONFIRMATION
ci-diet apply --cwd . --plan PLAN_ID
ci-diet measure --cwd . --change CHANGE_ID --before-runs 100,101 --after-runs 110,111 --network
ci-diet revert --cwd . --change CHANGE_ID
```

Each approval authorizes one plan digest. `apply` creates a backup, edits only the planned byte range in one existing workflow file, and checks source hash, dependency hashes, policy, digest, lock, and backup integrity. `revert` restores the backup. CI Diet does not commit, push, deploy, dispatch workflows, modify branch protection, or delete artifacts.

## Rules

<p align="center">
  <img src="docs/assets/settings-preview.png" alt="CI Diet settings screen in DSH" width="820">
</p>
<p align="center"><sub>Settings → CI Diet in DSH.</sub></p>

| Rule | Default | Target | Output |
| --- | --- | --- | --- |
| `CD001` | on | PR runs superseded by newer commits | `concurrency` patch plan |
| `CD002` | on | Overlapping or duplicate triggers | Explanation |
| `CD003` | off | Heavy checks on docs-only changes | Explanation |
| `CD004` | on | Large, statically resolvable matrices | Review note |
| `CD005` | off | Jobs without a timeout | `timeout-minutes` patch plan |
| `CD006` | on | Supported npm, pnpm, or Bun frozen installs without an explicit cache | Download-cache patch plan |
| `CD008` | on | Artifact retention longer than required | `retention-days` patch plan (with human attestation) |

- `CD003` and `CD005` are off by default.
- `CD002`, `CD003`, and `CD004` are report-only and do not produce patches.
- `CD005` caps runaway jobs rather than shortening normal execution.
- `CD008` changes artifact storage retention, not runner minutes.
- Supplemental advisory rules `CD009` (cache review) and `CD010` (retries) are available through `ci-diet review cache` and `ci-diet report --focus retries`.

## Example patch (CD006)

For a supported `actions/setup-node@v3`–`@v7` step followed by `npm ci` with a tracked manifest and lockfile (and no npm declaration in `packageManager` or `devEngines.packageManager`), `CD006` adds only the cache inputs:

**Before**

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci
```

**After**

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm
          cache-dependency-path: package-lock.json
      - run: npm ci
```

`--step 1` is the zero-based YAML array index (`checkout` is `0`, `setup-node` is `1`). See the [plugin guide](docs/guide/plugin.md) and [rule specification](docs/spec/rules.md#cd006-npmpnpmbun-download-cache) for pnpm, Bun, and guard conditions.

## Common commands

Run from the repository you want to analyze. Commands use local state unless `--network` is passed. See the [plugin guide](docs/guide/plugin.md#local-optimization-review) for full options.

```bash
ci-diet analyze
ci-diet review list --goal quick-wins
ci-diet review cache
ci-diet review dashboard
ci-diet next --limit 5
ci-diet review rules
ci-diet impact --period monthly
```

| Task | Command |
| --- | --- |
| Check environment | `ci-diet doctor` (offline) or `ci-diet doctor --network` (checks `gh` auth) |
| Check a PR for new findings | `ci-diet pr-check --base origin/main --head HEAD` ([guide](docs/guide/plugin.md#checking-prs-for-new-workflow-candidates)) |
| Preview collection offline | `ci-diet portfolio --preview --profile portfolio.json` |
| Compare repositories | `ci-diet portfolio --profile portfolio.json --network` ([guide](docs/guide/plugin.md#comparing-multiple-repositories)) |
| Generate a weekly digest | `ci-diet digest --checkout . --period weekly --network` ([guide](docs/guide/plugin.md#scheduled-optimization-digests)) |
| Review findings and rule quality | `ci-diet review list` to record verdicts, suppress entries, follow patch history, and inspect rule quality ([guide](docs/guide/plugin.md#reviewing-findings-and-rule-quality)) |
| Reconcile GitHub usage CSV | `ci-diet billing reconcile --help` ([guide](docs/guide/plugin.md#reconcile-github-usage-offline)) |
| Measure an applied change | `ci-diet measure --change CHANGE_ID --suggest` or `--saved` ([guide](docs/guide/plugin.md#measuring-an-applied-change)) |
| Export aggregate JSON | `ci-diet report --contract summary-v1` ([guide](docs/guide/plugin.md#json-export-contract-v1)) |

## Measurement and limitations

- Findings and plans are estimates until measured against real runs. Incomplete history or workflow attribution can produce inaccurate results.
- Dependency caching adds restore and save steps that can outweigh install time; compare comparable cold and warm runs including cache steps.
- `measure` reports observed runner-time differences, success rates, and rerun rates for the selected samples only. It does not establish causation or reproduce an invoice.
- Source hash mismatches, expired approvals, and policy checks block writes until resolved.

| Metric | Meaning |
| --- | --- |
| `observedRunnerSeconds` | Runner time observed across collected runs |
| `modeledRoundedMinutes` | Per-job minutes rounded up (estimate) |
| `listPriceUsd` | List-price estimate from the configured or bundled pricing snapshot |
| `actualBilledUsd` | `unknown` until verified against billing data |

## Default DSH configuration

- **Switches**: `preflightEnabled`, `networkEnabled`, and `localApplyEnabled` are enabled; `preflightBlocking` and `billingUsage` are off.
- **Rules**: `CD001`, `CD002`, `CD004`, `CD006`, and `CD008` are enabled; `CD003` and `CD005` are off until explicitly enabled.
- **Preflight**: Checks supported deployment commands locally in the stateless DSH bash tool and skips unrecognized shells.
- **Network**: The CLI requires `--network` for GitHub API calls. In DSH, `networkEnabled` controls history sync and live measurements from the review view.
- **Updates**: Re-run the install commands with `@latest` and restart DSH.

## Build from source

Build the CLI and plugin tarball with Bun from the repository root, replacing `<version>` with the version in `package.json`:

```bash
bun install --frozen-lockfile
bun run build
node dist/cli/index.js --version
npm pack --ignore-scripts
dsh plugin --profile web add ./dsh-ci-diet-<version>.tgz
```

To run the CLI commands above against the source build, invoke `node /path/to/dsh-ci-diet/dist/cli/index.js` in place of `ci-diet` from the target repository directory.

## Documentation

| Topic | Document |
| --- | --- |
| Installation, settings, CLI, review, and measurement | [Plugin guide](docs/guide/plugin.md) · [Measurement](docs/guide/plugin.md#measuring-an-applied-change) |
| Product scope and contract map | [Specification index](docs/spec/README.md) |
| Rules, cost model, patches, and storage | [Rules](docs/spec/rules.md) · [Cost model](docs/spec/cost-model.md) · [Patch model](docs/spec/patch-model.md) · [Storage](docs/spec/storage.md) |
| Cache-overhead measurement example | [2026-10-25 cache review](docs/measurements/2026-10-25-cache-review.md) |
| Release history | [Changelog](CHANGELOG.md) |

## Contributing and license

Report bugs or submit focused proposals in [GitHub Issues](https://github.com/0disoft/dsh-ci-diet/issues). Before proposing rule or contract changes, review the [plugin guide](docs/guide/plugin.md) and [architecture decisions](docs/spec/decisions.md). Detailed specifications and public documentation are maintained in English.

MIT © Rodisoft
