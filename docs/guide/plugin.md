# CI Diet plugin guide

CI Diet ships a command-line tool and a DeepSeek Harness (DSH) plugin in
one package. Both save reports using the same contracts and default local
state directory. Use the same directory when opening CLI collections in DSH.

## Start from the review screen

Open a workspace session and choose **Settings → CI Diet review → Overview**.
On the first visit a local preview counts workflows and findings. It makes
no network requests and saves nothing. Choose **Analyze workspace and sync
Actions** to save the local report and collect history for the GitHub origin.
With network access disabled the action becomes **Analyze locally**.
Missing credentials or an unavailable remote leave the local results
available. No diagnosis changes workflows or approves patches.

The overview shows runner time, modeled savings, price version, optional
monthly usage and recommendations. The **CI Diet** settings page controls
policies and display preferences. No account numbers are required.

The model can scan, sync, report, prune and prepare drafts. Workflow changes
require human approval through the CLI or CI Diet review. The deployment
hook runs in DSH. Ordinary CLI commands do not trigger it.

### Preview deployment checks

In **Settings → CI Diet → General**, enter a literal command such as
`git push origin main` in **Deployment check preview**. The preview uses
the saved mode and enabled rules. It recognizes syntax locally without
saving or executing the input. Save any setting changes before checking again.

Supported commands include `git push`, `npm publish`, `pnpm publish`,
`bun publish`, `yarn publish`, `yarn npm publish`, `wrangler deploy`,
`npx wrangler deploy` and the npm, pnpm and Bun `run deploy` forms.
Dry runs, help requests, pipelines and command substitutions are skipped.

A match indicates eligibility only. The host must allow a stateless DSH
bash tool call with a workdir-capable tool definition. The working directory,
enabled CD001 and CD006 rules, workflow limits and earlier notices for the
same findings affect whether a notice appears. The check is offline and
does not edit workflows. In pause mode, review the notice before retrying.

## Install and update

```
npm install --global dsh-ci-diet@latest
dsh plugin --profile web add dsh-ci-diet@latest
```

The package declares DSH `>=0.2.1-rc.2`. For an unreleased build, run
`npm pack` in the source tree and pass the resulting archive path to
`dsh plugin --profile web add`. Restart DSH and verify the installed version.
Installing registers the plugin tools and the **Settings → CI Diet** page. In this source tree, preflight, network access, and local apply are on by default. Installation and startup do not call `gh`, collect history, start a scan, or modify a workflow.

To update, run the same installation commands with `@latest`, then restart DSH. Confirm the plugin with `dsh plugin --profile web list` and the CLI with `ci-diet --version` or `npx dsh-ci-diet@latest --version`.

## First use

Run `ci-diet doctor` before the first scan.
It checks the state path (or the nearest existing parent), reports for the
current workspace, local GitHub CLI and DSH versions, and CLI network opt-in.
It does not create the state directory. The network flag applies only to the
current command and is independent of the DSH settings toggle.
`ci-diet doctor --network` also runs `gh auth status --hostname github.com`.
The report omits authentication output. If verification fails, check the
connection and run `gh auth login` if needed. Use a DSH version in the printed
range for the plugin. DSH is optional for CLI scans. Use `--json` for automation
or `--require-complete` to exit with code 3 on any unchecked or failed check.

Run CLI commands from the target repository. `--cwd .` selects that checkout; `--cwd` can take another path. The static command is offline. For the CLI, history collection is a separate network opt-in: `DEFAULT_CONFIG.networkEnabled` stays false and `--network` is still required.

```
ci-diet scan --cwd .
gh auth status
ci-diet sync --cwd . --network
ci-diet report --cwd .
ci-diet report --cwd . --format html --out report.html
```

CLI `scan` prints and saves the static report, so `ci-diet report` can follow immediately without network. Use `--json` or `--out FILE` to export it. The sequence above uses `sync --network` when execution history is wanted. `sync` needs `gh` installed, authenticated, and able to read the repository's Actions runs and jobs. It uses read-only access and does not need GitHub write permission.

Run the same sync command again to reuse completed job attempts and immutable
workflow lookups. Each sync checks the current run list for new runs and reruns.
An interruption or deadline can leave completed cache entries for the retry.
The last saved history report remains available while a retry is collecting.
Text output and `ci_diet_sync` show how much data the collector reused.

Protection is collected for CD001 and CD003. CD003 compares the base and head
commits recorded for the run. CD008 collects retention policy and artifact
metadata. A coverage axis skipped by rule selection is marked `NOT_REQUESTED`.
If a PR's executed workflow cannot be verified from immutable refs, its job
times still count as observations and its definition is marked unresolved.
For a new concurrency or timeout plan from older history, sync again to
collect the required definition evidence. [GitHub Actions event refs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)

With DSH, call `ci_diet_scan` with an absolute `cwd` for static analysis. It saves a report, so `ci_diet_report` can follow immediately without network. Network access is on by default, so after `gh` is installed and authenticated you can call `ci_diet_sync` for the same `cwd`, followed by `ci_diet_report`. The switch also permits a user-initiated review diagnosis to collect history. Installation, startup and saving settings do not collect history. To block plugin network use, turn off **Allow network access** in **Settings → CI Diet** and choose **Save changes**. The plugin setting does not enable the CLI's `--network` flag.

A useful chat request names the calls and stops before any mutation:

> Run `ci_diet_scan` with cwd `C:\work\my-repo`, then `ci_diet_sync` for the same cwd and `ci_diet_report`. If `gh` is not authenticated or I turn off network access, stop after the scan. If you preview a patch with `ci_diet_plan`, show the edits only. Do not approve, apply, revert, commit, push, or deploy anything.

## Settings

The Settings page edits the engine configuration read by DSH tools. Every engine field is live: the next tool call reads the current value without reloading the plugin. Saves are validated against the same contract as the CLI and applied as one atomic batch. A save that conflicts with a newer revision is refused. CLI `--config` files and flags remain separate.

The page resolves its host entry ID from the current DSH profile's plugin
inventory, so the installation does not have to use `ciDiet.bootstrap`. If
connection fails, the page distinguishes a missing host, an inactive host,
multiple active entries, an inventory connection failure, and settings the
host is not exposing. It shows the relevant entry IDs and a **Retry connection**
button. Multiple active entries are not selected arbitrarily; configure them
under **Settings → Plugins** or disable duplicates. After replacing an entry,
reload the page before editing so an existing draft cannot target the new entry.

| Group | Fields |
| --- | --- |
| Connection | `networkEnabled`, `stateDir`, `preflightEnabled`, `preflightBlocking`, `localApplyEnabled` |
| Analysis rules | `rules` (`CD001`, `CD002`, `CD003`, `CD004`, `CD005`, `CD006`, `CD008`); at least one remains enabled |
| History collection | `historyLookbackDays`, `historyMaxRuns`, `historyMaxRequests`, `historyConcurrentRequests`, `historyRequestTimeoutMs` |
| Storage | `storageStoreMaxBytes`, `storageWorkflowMaxBytes`, `storageCacheMaxBytes`, `storageCacheDays`, `storageReportDays`, `storagePlanDays`; zero disables that cap |
| Cost estimate | `billingUsage` (default off), `displayCurrency` (default `auto`), plus optional `billingIncludedMinutes` and `billingAccountMinutesUsed` applied together |

Network access defaults to true for DSH tools; the CLI remains offline unless `--network` is passed. Static scans and reports work offline. History sync requires network access and authenticated `gh` read access. Changing settings does not run a scan.

`localApplyEnabled` is a separate Connection switch and defaults to on. It gates
the review page's local apply button. A plan still needs its own digest approval,
and source, policy, TTL, nonce, dependency, backup, and lock checks still apply.

### Defaults and one-time migration

New DSH profiles use these server-side defaults: `preflightEnabled`,
`networkEnabled`, and `localApplyEnabled` are `true`, and CD001, CD002, CD004,
CD006, and CD008 are enabled. The bundle patch repeats the three switch values.
CD003 and CD005 stay off unless explicitly enabled. Cost estimation is automatic. Sync Actions history to see runner time,
list-price savings where rates are available, and zero modeled charge savings
for confirmed standard GitHub-hosted jobs in public repositories.
**Cost estimate → Display currency** follows the interface language by default.
Korean uses KRW, Simplified Chinese CNY, Hindi INR, Spanish and French EUR,
and English USD. Choose any of these currencies or JPY to override the profile.
Save and refresh review to display old reports with the new preference.
The CLI follows `report --lang` for text and HTML. JSON always keeps USD.

Local amounts use the bundled [ECB reference rates](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html)
dated 2026-12-18, with no live lookup. The date and conversion rate appear
alongside estimates. Small positive amounts that round to zero display below
one minor unit. The display currency never changes billing reconciliation.

Under **Cost estimate → Advanced**, optionally enter both account-wide minute
totals to estimate savings above your allowance on the next analysis.
Leave unknown values blank (`null`). An explicit `0` means zero minutes.
Clearing or resetting either input returns to automatic estimation.
The old `billingEnabled` switch is hidden and no longer controls calculation.

### Optional monthly Actions usage

Enable **Cost estimate → Read monthly GitHub usage** once for the profile,
save, run `ci_diet_sync` and refresh **CI Diet review → Overview**.
In the CLI use `ci-diet sync --network --billing-usage` for a text summary.
Billing reads run only on an enabled sync or an explicitly started diagnosis. Opening the page does not query billing.
The optional GET uses the existing GitHub connection and the remaining
sync request budget. It requests only the synced repository and current UTC
month. [GitHub usage summaries](https://docs.github.com/en/rest/billing/usage)
are in public preview. Personal accounts require Plan read access and
organizations require Administration read access with an eligible account.

A separate local snapshot stores the collection time, month, status and aggregate minutes,
gross USD, discount USD and net USD for minute-based Actions usage.
It excludes storage and other products. The review shows the latest matching
snapshot when enabled. Turning the option off hides the summary and stops
future reads. It does not erase existing snapshots or legacy history.
Version 0.47 reports with embedded usage remain readable.

The review and `simulate --auto --billing-usage` select the latest local
repository snapshot for the current UTC month. Older snapshots are marked
as stale after six hours. When fresh totals are missing, a saved
`billing reconcile` import can supply the net USD amount for its stated
date range and supported runner types. The owner, repository and month
must match. Imports without stable IDs require the exact linked report.
Imports without model evidence, enterprise totals and inconsistent amounts
are excluded. The displayed CSV save time is the local file timestamp.
CSV amounts never replace account minutes or contribute to the API discount
comparison. A sync still checks GitHub when the API cache expires.

Successful results, including empty results, are reused for less than six
hours and only within the same UTC month. The next enabled sync refreshes
expired data. Permission failures and unavailable results are retried on the
next enabled sync. Concurrent requests in one process share the same read
when the state directory, owner, month and scope match. Review reads only
local data and shows the collection time. No background timer is installed.

Run `ci-diet sync --network --billing-only` in a previously synced checkout
to force a new repository usage snapshot without collecting workflows or
rebuilding history. This command uses the last synced repository identity.
After a rename or transfer, run a regular sync first. Use `--json` for the
standalone summary. The normal sync report contract is unchanged.

For account totals, explicitly add `--account-usage` to
`ci-diet portfolio --network --checkout ./one --checkout ./two`.
This broader query includes other repositories in each account. It runs
after history collection within the remaining portfolio request budget.
Repositories with the same verified owner ID share one account read.
Older snapshots without owner IDs need a fresh history collection.
Account summaries are separate from repository amounts and never added to
savings. The flag is independent of the Harness repository setting and is
not available with the frozen output contract.

No result, an incomplete response or unavailable access leaves estimates
usable. The monthly total cannot establish a plan allowance, a final invoice
or the savings from an individual change. Report JSON remains unchanged.

### Account allocation and period credits

When `portfolio --network --account-usage` finds fresh, locally cached
repository usage for the same account and month, it shows the direct net USD
and a proportional discount scenario side by side. Repositories outside the
selection retain their share of the discount. Inconsistent totals suppress
the allocation. This does not trigger more repository billing requests.

For `billing portfolio`, the default allocation redistributes reported
discounts across the selected repositories in each period by gross usage.
Pass `--included-usd 20` to model a single USD 20 credit available to the
current selection for the current period. It replaces the pooled discount in
the scenario only. The amount is capped at gross usage. Supply the available
credit for that scope after accounting for other repositories. The CSV net
amounts and period comparison remain unchanged.

### Optional local price catalog

Place a trusted `pricing-catalog.json` in the CI Diet state directory to
update list prices independently of the installed package. It is a JSON
array of entries with `from`, `to` and `snapshot`. Use UTC ISO timestamps
with seconds and a trailing Z, sorted by ascending start, without overlaps.
The start is inclusive and the end exclusive. Each snapshot has the shape
of [the packaged table](../../contracts/pricing-2026-10-20.json) with a new
ID, documented GitHub source, evidence references and one row per SKU.
The content hash is the CDJ1 digest of the snapshot ID, observation time and
rows, using the same keys as the bundled table. Validation checks consistency
and source URL, but cannot authenticate the publisher.

New static reports select by generation time. History reports select one
rate table at the window end for the entire comparison. Gaps and an absent
catalog use packaged rates. Invalid schedules fail validation. Saved reports
retain the selected snapshot for offline calculations. No price file is
downloaded automatically.

New profiles use advisory preflight. CI Diet checks supported deployment
commands and attaches any findings to the tool result. Turn on **Pause deployment
for CI review** to pause the first supported command for the same finding
set. To continue, retry the command. Turn off **Check CI before deployment**
to disable both modes.

Revision 3 uses DSH's locked profile editor to preserve the pause behavior of
previously migrated profiles with preflight enabled. Existing opt-outs and saved
pause settings are kept. Earlier revisions still migrate legacy account inputs
and initial rule defaults. If the editor cannot save the revision, startup can
retry the migration later.

## Reports and approval

**Settings → CI Diet review** shows reports, plans, and applied changes for the
current DSH session. Run `ci_diet_scan` or `ci_diet_sync`, then refresh. When
both reports exist, use **Actions history** and **Static scan** to switch
between them. The page shows the report source and generation time.

**Overview** summarizes coverage, metrics and the leading recommendation.
**Candidates** groups findings by priority and includes review history.
**Approvals** contains plans and **Results** contains changes and measurements.
Candidate search, filters and counts cover the entire selected report.
The client requests up to 30 findings at a time. Changing the report, goal,
filters or a decision resets the page. Plan and result filters search loaded rows.

The page starts with the ten most recent plans and changes for the workspace.
Choose **Load more** to see older entries. Open **View prepared plan** to check
the current workflow and see the diff. **Measured effect** retrieves the saved
result for one change. **Finding review history** opens past decisions in pages
of ten. Loading these details does not start a network measurement.

Open **Review target** on a supported finding to prepare its exact workflow,
job, and step. Confirm the rule-specific facts when prompted. **Prepare plan**
saves a draft and links to its diff for approval.

The report view lists findings and incomplete coverage dimensions. Every metric
shows its status and the basis or reason for the value. Account estimates
show the included minutes and the overage used by the saved report. A zero
overage can yield zero estimated charge savings despite positive list-price
savings. Unknown or inapplicable amounts are marked as unavailable. Plans show the rule, workflow, state, expiry,
blockers, source validity, and diff. A changed or deleted source makes the plan
unusable in the page, and the host checks the files again before writing.

Approve and apply are separate actions. To approve, type the final 12 characters
of that plan's digest. **Apply locally** is available only when the plan is
approved, its source is valid, it has no blockers, has not expired, and
`localApplyEnabled` is on. Neither action is automatic. Apply does not commit,
push, deploy, run a workflow, or change repository settings.

Applied changes appear with their change ID. Reverting requires typing that ID
exactly before the explicit revert action. The host rechecks the saved backup
and current bytes. After every load, approval, apply, or revert request, the
page reloads host state. A session change clears the visible result and ignores
an older in-flight response.

The page calls `ctx.connection.rpc.call("/api", "ci-diet-review", ...)` for
`load`, `diagnose`, `portfolio`, `evaluate`, `prepare`, `approve`, `apply`,
`revert`, `suggest` and `measure`. The portfolio request accepts only an
action, session ID and collection ID. Its summary omits local paths and
account totals. The host
resolves the workspace from the live session. Approval TTLs, one-use approvals, policy freshness, dependency and
source hashes, backups, and locks are still enforced on the host. Reports and
plans remain session-scoped, and the model tools still have no approve, apply,
or revert action.

## Model tools

| Tool | Network | Writes | Purpose |
| --- | --- | --- | --- |
| `ci_diet_scan` | no | saves a report | Static scan of `.github/workflows` in a checkout |
| `ci_diet_sync` | yes | saves history and a report | Read-only GitHub Actions history sync with `gh` |
| `ci_diet_report` | no | nothing | Summarize the latest saved report |
| `ci_diet_prune` | no | deletes expired data | Apply configured report, plan, and cache retention to the local store |
| `ci_diet_plan` | no | saves an eligible draft | Preview patch eligibility and edits for human review |

`ci_diet_scan` accepts `cwd` and an optional `rules` list. Use an absolute repository path so the binding and saved report target the intended checkout. It never fetches history.

`ci_diet_sync` accepts `cwd`, optional `repo`, and `days`. Without `repo`, it uses the checkout's GitHub origin. It requires the Settings network switch. A partial collection still saves a report and marks incomplete coverage.

`ci_diet_report` reads the latest saved report. Pass `source: "static"` or
`source: "history"` to select a specific kind. Run scan or sync first.

`ci_diet_prune` removes reports, plans, and cache entries according to live storage settings, then reports freed bytes and quota state. It never deletes applied-change backups. Removing those requires the listing token from the CLI.

`ci_diet_plan` takes `rule`, `workflow`, `cwd`, optional `job`, numeric
`step`, `minutes`, and `claims`. CD006 and CD008 use the zero-based step
index. CD006 performs a fresh offline scan. CD001, CD005, and CD008 use
the matching stored history generation for a draft that can be approved.
The tool returns edits, coverage, blockers, and `nextCommand`. An eligible
draft appears in DSH Reports and can be inspected with `ci-diet plans`.
CD001 requires human `ci-only` and `replace-safe` attestations.


## Command line

```
ci-diet scan --cwd .
ci-diet scan --cwd . --json --out static-report.json
ci-diet sync --cwd . --network --repo OWNER/REPO --days 7
ci-diet plan --cwd . --rule CD001 --workflow .github/workflows/ci.yml --claims ci-only,replace-safe
ci-diet plan --cwd . --rule CD005 --workflow .github/workflows/ci.yml --job build --minutes 20
ci-diet plan --cwd . --rule CD006 --workflow .github/workflows/ci.yml --job test --step 1
ci-diet plan --cwd . --rule CD008 --workflow .github/workflows/ci.yml --job build --step 0 --claims artifact-purpose:temporary,consumer-min-days:7
ci-diet plans --cwd . --plan PLAN_ID
ci-diet approve --cwd . --plan PLAN_ID --confirm CONFIRMATION
ci-diet apply --cwd . --plan PLAN_ID
ci-diet revert --cwd . --change CHANGE_ID
ci-diet changes --cwd .
ci-diet report --cwd .
ci-diet report --cwd . --format json
ci-diet report --cwd . --format html --out report.html
ci-diet diagnose --cwd .
ci-diet prune
ci-diet report --cwd . --lang ko
```

Replace `PLAN_ID` with the id printed by `plan`, `CONFIRMATION` with the final 12 characters of the plan digest, and `CHANGE_ID` with the id printed by `apply`. `OWNER/REPO` is a literal argument shape, not a shell redirection. The CD006 `--step 1` example assumes checkout at index 0 and setup-node at index 1. The CD008 `--step 0` command is valid only when the target retention step is actually step index zero; use the correct zero-based numeric index for another step.

CLI `scan` saves a static report and optionally exports it to `--out`. CLI
`sync` saves the history and its report as one generation. Use
`ci-diet report --report static` or `ci-diet report --report history` to select
a report. A later scan leaves the stored history generation available to plans.

For CD001, CD005, and CD008, `plan` requires a matching saved history
report and eligible evidence. A single workflow with a matching rule finding
can be selected automatically. Missing workflow or argument errors can exit
`1`. Stale evidence, incomplete coverage, a changed source, and other refused
writes exit `3`. The command saves the plan and prints its ID and confirmation.
Use `plans --plan` to reopen it. If the workspace or workflow has disappeared,
or the workflow bytes have changed, the saved-plan view hides the diff,
preserves the plan JSON, asks for a replan, and exits `3`.

CD006 is the exception to the sync requirement: `plan --rule CD006` runs a fresh static scan in memory and saves the binding, attestation, and plan without replacing the latest saved report. The narrow target uses root-level `actions/checkout` without user `with` options, one `actions/setup-node@v3` or `@v4` step without caching, and the immediately following `npm ci`. The plan adds only `cache: npm` and `cache-dependency-path: package-lock.json`; Node and action versions, `npm ci`, tests, and local cache steps stay unchanged. The manifest hashes are fixed at planning, so a later manifest change makes apply refuse with `DEPENDENCY_HASH_MISMATCH`. The benefit of a warm cache is unmeasured, so the plan makes no time or money saving claim.

`approve` consumes the 12-character confirmation tail and creates a one-use approval. `apply` verifies the digest, approval nonce, policies, dependencies, source bytes, command, backup, and lock before rewriting one file's planned byte range. `revert` restores the backup for the printed change id. None of these commands commits, pushes, deploys, runs a workflow, changes branch protection, or deletes artifacts.

All commands accept `--config FILE`, which merges a partial JSON configuration over defaults and validates the result before running. `--lang` selects display language. Relative `--out` and `--state-dir` paths resolve against the effective `--cwd`.

## Plan requirements and blockers

Except for CD006, a plan requires a patch-eligible finding in the stored history generation for the same binding. It refuses when evidence no longer matches, coverage does not permit a write, or a required policy snapshot is stale. CD006 plans from its fresh in-memory static scan and a targeted job and step.

| Rule | Human claims | Other evidence |
| --- | --- | --- |
| CD001 | `ci-only`, `replace-safe` | PR-only trigger, no existing concurrency, no deploy job, fresh branch-protection policy |
| CD005 | none | A qualifying cohort, measured timeout recommendation, no existing timeout |
| CD006 | none | Supported npm/pnpm/Bun setup and frozen-install shapes, tracked manifests and lockfiles, no existing cache; see [current guards](../spec/rules.md#cd006-npmpnpmbun-download-cache); no history |
| CD008 | artifact purpose and consumer minimum days | Artifact retention evidence above the proposed value and a fresh retention policy |

CD005 caps abnormal runs and does not reduce normal job runtime. CD008 changes artifact storage retention, not runner minutes. CD003 and CD005 are disabled by default until their quality gates pass. CD006 is enabled by default: npm/pnpm variants edit setup-node cache inputs, while the Bun variant inserts a guarded download-cache step and identifies setup-bun. Installation and tests still run. No saving is claimed before cold and warm runs are compared.

## JSON export contract v1

Pass `--contract v1` to `scan`, `sync`, `report`, `portfolio`, `pr-check`,
or `measure` to get the versioned JSON envelope. Existing `--json` and
`--format json` invocations emit the original shape. The envelope's
`contractVersion` is independent of the stored record's `schemaVersion`.
`kind` describes the document and `view` is `full` or `summary`. The full
view carries the detailed report in `data` and may gain optional fields.

```sh
ci-diet report --report history --contract v1
ci-diet portfolio --collection COLLECTION_ID --contract summary-v1
ci-diet pr-check --base origin/main --format github --json-out pr-check.json --contract summary-v1
ci-diet measure --change CHANGE_ID --saved --contract summary-v1
```

`--contract summary-v1` exports coverage, counts, and aggregate metrics
from a fixed field list. It omits checkout, workflow, and dependency paths,
repository and account identities, Git refs and hashes, job and step labels,
free-text reasons, raw evidence, and individual run, finding, and review rows.
Dates, rule IDs, and numeric aggregates are part of the summary. The choice
applies to JSON only. GitHub annotations and the step summary still display
workflow locations, so use the JSON artifact as the sharing surface.

Use [the output schema](../../contracts/output-v1.schema.json) and register
[the core record schema](../../contracts/ci-diet.schema.json) by its
`urn:ci-diet:schema:2` identifier. Both ship under the npm package's
`contracts/` exports. `measure --saved` reads and verifies the saved effect
offline. It exports the normalized v5 measurement when the stored cache
uses v1–v4. An unsuccessful measured comparison still emits structured
evidence. Missing saved data gives exit `3` and a diagnostic on stderr.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success. A partial report can succeed without a completeness gate |
| `1` | Usage, missing input, or other command error |
| `2` | Invalid configuration, contract violation, or corrupt state |
| `3` | Incomplete or unavailable evidence. Also used for authentication, request-budget, and rate-limit failures in history collection or measurement |
| `4` | Policy or recovery failure. PR checks found a blocking new or recurrent candidate |
| `5` | Approval refused or nonce invalid |
| `6` | Backup unavailable |
| `7` | Store quota exceeded |
| `130` | Cancelled with Ctrl+C |

In `pr-check`, unavailable base/head commits and a failed
`--require-complete` gate take precedence over `--fail-on-new`. Use the
exit code alongside the JSON's coverage fields. Usage errors and failures
before a document is available write a diagnostic on stderr.

## State

The CLI and plugin use the same default store by default: `%LOCALAPPDATA%\CI-Diet\profiles\default` on Windows, otherwise `~/.local/state/ci-diet/profiles/default`.

The plugin's `stateDir` override points at a separate store. When it is set, use the same absolute directory with CLI `--state-dir` for scan when needed, sync, plan, plans view, approve, apply, and revert. Relative CLI state paths resolve against the effective `--cwd`, but the plugin override should be treated as an absolute path. Existing state is never migrated automatically.

Bindings, reports, plans, attestations, backups, changes, and the event log live in separate subdirectories. Default report retention is 90 days and plan retention is 7 days. Applied-change backups are not removed by automatic prune.

## Reports and diagnostics

The text report shows the report id, observed runner time, modeled minutes, list price, findings, and incomplete coverage axes. JSON emits the stored `AnalysisReport`. HTML is one self-contained file with inline CSS, no scripts, and no external URLs.

Reports separate `observedRunnerSeconds`, `modeledRoundedMinutes`, `listPriceUsd`, `estimatedMarginalUsd`, and `actualBilledUsd`. The actual billed value remains `null` until it can be proven. Each report embeds the pricing snapshot and content hash used for reproduction. A finding or plan is not a claim that CI time was saved.

`ci-diet diagnose` is read-only and works from stored history. It explains job-name attribution, matrix expansion, incomplete collection axes, and advisory cache hygiene. `--require-complete` exits `3` when an axis is incomplete or a run has no resolved definition.

## Compare actual CI runs

After an optimization has been reviewed, applied, and pushed, compare two
successful runs of the same workflow, branch, event, job names, and runner
labels. This command only reads GitHub; it never starts or cancels a run:

```sh
ci-diet compare --before-run 123 --after-run 456 --repo owner/repo --network
ci-diet compare --before-run 123 --after-run 456 --repo owner/repo --network --format html --out comparison.html --lang ko
```

JSON includes both commit SHAs, run attempts, total job duration, matching step
durations, newly added steps (including cache overhead), and signed observed
reductions. A negative reduction means the later run was slower. Missing job
pages, failed runs, or a run attempt changing during collection cause an error.
Different workflow/branch/event/job/runner scopes produce evidence but exit `3`
with no aggregate reduction. Existing output files are never overwritten.

A single pair is an observation, not proof that the patch caused the change.
Review the source diff and test scope, and include cache restore/save overhead
in the total. Runner images, workload, and cache warmth can differ even when
labels match. Actual billed cost remains unknown; this comparison does not add
observed differences to the analysis report's modeled savings. HTML is
self-contained and script-free; run links open GitHub only when clicked.

## Languages

The DSH Settings UI, CLI messages, HTML reports, and the six READMEs support English, Korean, Simplified Chinese, Hindi, Spanish, and French. Detailed specification documents remain English.

Selection order is `--lang`, the DSH locale preference, `LC_ALL`/`LC_MESSAGES`/`LANG`, then English. The CLI language codes are `en`, `ko`, `zh-Hans`, `hi`, `es`, and `fr`; replace `ko` in the example command with the desired code. Regional tags resolve by language. An explicit unsupported `--lang` falls back to English.

Reports are stored in English and translated when displayed. Rule ids, error codes, enum values, paths, hashes, and numbers stay literal. HTML sets `lang` to the selected locale. Model tool descriptions are captured when the plugin loads, so reload after changing the DSH language preference.

The detailed specs and decisions remain English: [specification index](../spec/README.md), [rules](../spec/rules.md), [cost model](../spec/cost-model.md), [patch model](../spec/patch-model.md), [storage and errors](../spec/storage.md), and [decisions](../spec/decisions.md).

### Saved model plans

`ci_diet_plan` now saves eligible plans as unapproved drafts and returns `planId`. Open **CI Diet Review** to inspect the diff, type its digest suffix, approve, and separately apply it. The model tool cannot approve or apply. The returned CLI command inspects the same saved plan instead of generating another one. Repeated publication never resets an existing approval.


## Reviewing findings and rule quality

The overview shortcut opens the displayed report and its first visible
candidate. If the report has no scored candidates, the first item is shown
as **Needs review**. The separate reliability view lists retry evidence. The priority score starts with the individual scenario’s
runner seconds. Each additional distinct affected run for the same rule and
workflow adds 10% up to 40%. A replacement run is excluded from the count.
Missing recurrence evidence gives no bonus. Multiply by coverage (full 1,
subset 0.75, degraded 0.5), evidence (observed 1, inferred 0.75, static 0.5),
risk (0.75 for CD001, CD003 or CD008, otherwise 1) and patch eligibility
(1 for an eligible supported patch, otherwise 0.8). The finding ID breaks ties.
Blocked, skipped, zero and unquantified effects appear under **Needs review**
without a score. Scores only order review work. Individual scenarios can
overlap, so use the report metrics for aggregate estimates. All plans still
require independent validation and explicit approval.

Use the CI Diet review screen in DSH or the offline CLI to record a finding
as valid, a false positive, or deferred. Include a reason with each decision.

```sh
ci-diet review list --cwd .
ci-diet review record --report REPORT_ID --finding FINDING_ID --verdict deferred --reason "Revisit after the runner migration" --suppress-days 14
ci-diet review list --cwd . --show-hidden
ci-diet review history --cwd . --json
```

A false-positive or deferred finding can be hidden for 1–365 days. The hidden
state applies to the exact binding and fingerprint while the working workflow
hash matches. An expired hide period, changed source, or new fingerprint brings the
candidate back into the review list. Record a new decision without a hide period
to show the candidate immediately. Findings and metrics in saved analysis reports
reflect the original analysis. The review history links to available plan previews,
applied changes, and cached measurements. Approval still requires the existing
explicit confirmation.

To collect additional PR file evidence, run `ci-diet sync --network --quality`
or invoke `ci_diet_sync` with `quality: true` in DSH. Use the CD003/CD005 review
button or `ci-diet review quality --json` to analyze the saved window offline.
The quality view supplies review-only findings and reports the observed PR/run
or job/cohort counts and the reasons candidates were excluded. CD005 reports
cohorts reaching 5 and 20 samples. Use the returned quality report ID to record
a verdict via the CLI.

The false-positive rate is false positives divided by valid plus false-positive
decisions among distinct candidates in the quality view. Deferred and unreviewed
candidates are excluded from that denominator. Zero decided candidates produces
an unavailable rate. The default rule set retains CD003 and CD005 as opt-ins.
To consider a default change, review at least 30 candidates per rule from at
least five representative repositories and check that the false-positive rate
is at most 10%. Record the sampled windows and scope. For CD005, verify the
20-sample condition independently for each cohort used in a patch-eligible
recommendation. The [A0a evidence](../spikes/a0a-rules.md#gate-decisions)
provides historical reachability counts. This release still needs representative
manual verdicts to assess default activation.

## Measuring an applied change

After reviewing/applying a plan, commit and run the workflow through your normal
process and sync Actions history. Use the change ID from `ci-diet changes`.
The suggestion command reads local history and shows matching run IDs, attempts,
and exclusion reasons. Recommended measurement fetches and verifies those runs.
You can also enter run IDs from GitHub Actions directly.

```sh
ci-diet measure --cwd . --state-dir .ci-diet --change change_123 --suggest
ci-diet measure --cwd . --state-dir .ci-diet --change change_123 --recommended --network --out effect.json
ci-diet measure --cwd . --state-dir .ci-diet --change change_123 --before-runs 100,101 --after-runs 110,111 --network
```

Suggestions use a complete saved history window that covers the local
application time. The selector checks the repository, workflow, branch, event,
and PR where applicable. It looks for the last observed before-version run
and the first observed after-version run since local application.
It then checks for an unbroken after-version sequence through the end of the
saved history. A reappearance of the before hash or an intervening unknown
version blocks a verified recommendation for that scope. Sync a narrower
window around the application if the run limit left coverage incomplete.

Within that observed transition, the selector checks workflow hashes, stable
job and matrix leg identities, and runner labels. It keeps up to twenty recent
runs per phase with at least one successful first attempt in each phase.
Compatible failures and reruns contribute to the selected-sample reliability
rates. GitHub fixes the original commit and ref for reruns, so their latest
attempts are excluded from verified timing summaries. [GitHub Actions reruns](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)

An explicit selection can use the same verified interval when its runs are
in the saved evidence. Other comparable hand-picked runs produce an
`exploratory` comparison with their observed successful-attempt times.
Known reversed or overlapping creation times block the comparison. Select
at most twenty runs per phase. Live collection rechecks the selected run's
attempt, creation time, workflow hash, and job scope against the recommendation.
If the proposal has changed, refresh the suggestion before measuring.

The command reads workflow bytes at immutable SHAs. For same-repository
`pull_request` runs, the recorded PR snapshot must identify exactly one PR and
its base and head SHAs. A merge SHA must have those two parents. A head-only
SHA requires identical workflow bytes at both parents. Comparisons are scoped
to a single PR and base branch when recorded. All collection uses the
read-only GitHub API with a two-minute deadline. [GitHub pull request workflow semantics](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)

The full measurement and DSH review show Q1–Q3 and flag runs outside the
1.5 IQR fences without dropping them. The match rate counts comparable pairs
among the timing candidates. It checks observed scope, job identities and
runner labels. Exact runner images and cache state can still differ.

A verified transition with at least seven successful first attempts per phase
and distinct commits can show a 95% interval for the before median minus the
after median, in runner seconds. It uses binomial order statistics with a
1.25% allowance per tail across the two medians. Coverage assumes independent,
representative observations within each phase. A range crossing zero allows
both faster and slower runs. The interval cannot establish causation.
Other comparisons include a reason for withholding the interval. Reading
a saved measurement validates its original calculation and derives these
fields in memory without rewriting older generations.

The JSON links the change ID, plan digest, source history report, transition
bounds and run attempts. It reports mean and median successful-run runner
seconds, signed observed differences, and selected-sample success and rerun
rates. `timingSamples` and `reliabilitySamples` give the separate denominators.
Incompatible samples produce a null reduction and exit 3. Negative differences
indicate slower runs. Actual billing and causal savings remain unverified.

Measurement JSON uses `schemaVersion: 5`. Raw jobs and steps appear once in
`before.runs` and `after.runs`. Each `comparisons` entry records run IDs,
attempts, scope blockers, warnings, and totals. Existing v1 through v4
measurements are revalidated on read. A saved v4 transition remains available,
and timings missing from older records stay unavailable. The output file is
created exclusively, and the latest
measurement per change also stays in the local cache. The separate `compare`
command includes detailed job and step differences.

Each phase shows the median observed execution span and its sample count.
`criticalPathScenario` shows the baseline and modeled critical-path work
using before and after median job durations on the same verified graph. The
critical job lists and path-change flag identify the modeled bottleneck. See
the [timing specification](../spec/cost-model.md#wait-span-and-critical-path).

For recognized npm, pnpm, and Bun installs, `cache` groups each job or matrix
leg by package manager and working directory. Within each cache state, the
report shows setup, installation, cache action totals, and the explicit restore
and save step durations that could be attributed. Recorded post steps count
toward the total. Cache work embedded in setup stays under setup. Successful
marker steps guarded by the exact `actions/cache` restore output can prove an
exact hit or a full miss. Partial hits, missing markers, and integrated cache
actions remain unverified. A before-to-after difference is available only when
both samples belong to the same confirmed state.

Collection reads each selected run's metadata once before collecting its
workflow definition and jobs, then once afterward to reject changed attempts,
SHAs, scope or PR snapshots. Successful runs use at most ten attempt-specific
job pages each. All measurement requests share one bounded ledger: 120 metadata
and merge-commit reads, 80 workflow-definition reads and 400 job-page reads.
Repeated immutable workflow SHAs reuse their definition hash within the request.

CD006 Bun cache plans use the setup-bun step index, require a tracked text `bun.lock`, and preserve frozen installation and tests. Custom Bun configuration stays review-only; see the [rule specification](../spec/rules.md#bun-dependency-cache-variant). Cache restore/save overhead can exceed its benefit.

### Reconcile GitHub usage offline

Download a summarized or detailed metered usage CSV from GitHub Billing.
Use the matching billing account and inclusive UTC dates. The command uses the
workspace's saved history by default. Use `--report <id>` to pin a retained
history report or `--repository <owner/repo>` to select the repository
explicitly. With a known repository and no saved history, the source totals
remain available and matches are reported as unavailable.

```bash
ci-diet billing reconcile --cwd . --usage usage.csv --account organization:example --from 2026-10-12 --to 2026-10-18
ci-diet billing report --id <reconciliation-id>
```

For multiple repositories, supply a saved portfolio collection ID and
optionally an earlier collection ID. Use a single CSV covering both periods.

```bash
ci-diet billing portfolio --collection CURRENT_ID --previous PREVIOUS_ID --usage usage.csv --account organization:example --state-dir .ci-diet
```

Only full UTC days inside each collection are included. Each period has
its own exclusions. The comparison subtracts previous from current for
supported runner usage. It requires non-overlapping periods of equal length,
matching repository identities and source rows for each repository.
Unsupported units or SKUs in scope and inconsistent amounts block the delta.
The CSV alone cannot prove that the export includes every charge.
The result lists matched model costs separately from net usage and shows
local measurements recorded in each period by measurement date. No net
charge is attributed to an individual workflow edit. Use `billing report`
to reopen the immutable result.

Account prefixes are `organization:`, `user:`, and `enterprise:`. Use the
account that produced the export. For an organization or user export, a bare
repository name uses the declared account when the row has no organization.
Enterprise reconciliation requires organization attribution in the source row.
All billing commands run offline and emit JSON. Use `--state-dir` to select the store
or `--out` to write to a new file. A reconciliation can use up to 366 UTC days
and a CSV up to 16 MiB with 100,000 data rows.

The result separates matched, unmatched, and excluded source amounts and
retains the model report and pricing snapshot identifiers. Interpret the
reported net amount as usage after discounts and the modeled savings as a
list-price estimate. See the [cost model](../spec/cost-model.md#offline-usage-reconciliation).

### Measured effects in DSH

In **CI Diet Review**, choose **Find candidate runs** to fill the before and
after fields from saved history and review exclusions. You can also enter
1–20 comma-separated IDs per phase. Choose **Measure selected runs** with
network access enabled. A saved CLI measurement appears on refresh.
The panel shows the verified transition bounds or an exploratory label,
signed runner-time differences, observed execution spans and the modeled
critical path. It also gives timing and reliability sample counts and the
selected success and rerun rates. Expand cache and install timings for
per-state setup, install, restore, and save costs. The chart shows eligible timing samples
in selection order. Dashed lines mark before samples and solid lines mark
after samples. Blocked comparisons show the reason and a null reduction.

The browser receives summary metrics and job durations for the chart, rather
than the full raw steps, runner metadata and run-pair comparisons. The complete
measurement stays in the local cache and CLI JSON; loading the Review page
neither rewrites that evidence nor makes a GitHub request.

See the [measured cache-removal example](../measurements/2026-10-25-cache-review.md)
for a real run pair where cache overhead exceeded installation time, and why its
overall runner-time difference cannot be attributed to the cache alone.

## Comparing multiple repositories

Run `portfolio` with one to 200 local Git checkouts and a shared state
directory. With `--network`, each GitHub origin uses one frozen window.
Repositories run concurrently within a shared request limit and their own
request limits. A failed repository leaves its reason and the command
continues other collections while requests remain available.

```sh
ci-diet portfolio --checkout ./frontend --checkout ./api --state-dir .ci-diet --network --days 7 --format json
ci-diet portfolio --checkout ./frontend --checkout ./api --state-dir .ci-diet --format html --out portfolio.html
```

For repeated collections, save a JSON profile. Checkout paths are relative
to that file. `history` supports the regular history settings, including
`lookbackDays`, `maxRuns`, `maxRequests` per repository, and
`concurrentRequests` within a repository. `repositoryConcurrency` defaults
to 3 and accepts 1–8. `totalMaxRequests` caps requests across all repositories
in one invocation, including retry attempts. Its default is the per-repository
limit multiplied by the checkout count, up to 100,000. An optional
`quality: true` collects PR file evidence for CD003/CD005 review.
Saved collection reports combine pinned evidence with the latest local verdicts.
Each rule needs at least 30 distinct decisions across at least five repositories
and at most 10% false positives among decisions. Deferred, unreviewed, duplicate
and other-version candidates do not count. Inspect the largest repository share
and the JSON distribution before acting on a recommendation. Incomplete evidence
holds the recommendation. Neither rule is enabled automatically.

```json
{
  "version": 1,
  "checkouts": ["./frontend", "./api"],
  "history": { "lookbackDays": 7, "maxRuns": 100, "maxRequests": 250 },
  "rules": ["CD001", "CD002", "CD004", "CD006"],
  "repositoryConcurrency": 3,
  "totalMaxRequests": 500
}
```

```sh
ci-diet portfolio --profile portfolio.json --state-dir .ci-diet --network --require-complete
ci-diet portfolio --resume COLLECTION_ID --state-dir .ci-diet --network --require-complete
ci-diet portfolio --collection COLLECTION_ID --state-dir .ci-diet --compare-previous --format json
```

Use an offline preview before collecting or resuming.

```sh
ci-diet portfolio --preview --profile portfolio.json --state-dir .ci-diet
ci-diet portfolio --preview --resume COLLECTION_ID --failed-only --request-limit 100 --state-dir .ci-diet --json
ci-diet portfolio --network --resume COLLECTION_ID --failed-only --request-limit 100 --state-dir .ci-diet
```

Preview reads local Git metadata and retained evidence without creating a
collection or contacting GitHub. It lists reuse, refresh and hold decisions,
the UTC window, concurrency and dispatch ceiling. Alternate checkouts share
one job and can serve as fallbacks. The actual budget share depends on
earlier jobs. Use fixed bounds for a reproducible new collection. With
`--failed-only`, only failed and partial jobs are retried. Pending jobs and
lost completed snapshots require a normal resume. Restore a changed origin
before retrying. Failed-only resume rechecks the checkout even for completed
entries. It excludes changed or missing origins from that attempt and keeps
their original snapshots available for offline replay. Optional account usage shares the same overall limit.

In **CI Diet Review → Overview → Portfolio review**, enter a saved collection
ID from the same state directory. The current workspace must be a member.
The view compares the prior adjacent window and ranks compatible repositories
by the increase in observed runner seconds. New and recurring counts follow
the digest rules. Missing or partial evidence appears separately with reasons.
Opening the view never refreshes repositories or adds account totals.

Profiles accept up to 200 local checkouts and at most eight concurrent
repositories. Collection groups duplicate origins and schedules cheaper
repositories first using previous dispatch counts from a resumed collection
or the adjacent window. Each group receives a share of the remaining budget.
Unused requests return to the pool for later groups.

The command prints the collection ID before contacting GitHub. Resume uses
the same profile and window. It skips complete repositories and reuses
checkpointed terminal job attempts, immutable definitions, and complete
terminal discovery for unfinished repositories. Repository identity is
verified before reusing those observations. Mutable policy data and discovery
that could not be closed conclusively are collected again when needed.
`--request-limit` can override the total limit for a single invocation, such
as a resume after the original limit was reached. Authentication and rate
limit failures remain visible per repository. Request counts refer to
transport dispatches. GitHub CLI's internal wire retries are unobserved.

`--collection` reopens the exact saved generations offline. `--profile` with
explicit `--from` and `--to` can select the same result by window.
`--compare-previous` uses the adjacent window with the same number of
seconds and the same profile. Since the API uses inclusive bounds, the
previous window ends one second before the current window starts. To
populate it, collect the shown previous bounds with `--network --profile`.
Delta values require the same participating GitHub repository identities
and compatible metric scopes. The report gives a reason when either
condition is missing. `--require-complete` also checks the previous
collection when comparison is requested.

Offline mode groups retained history snapshots by exact start and end time.
By default a window is fresh if it ended in the past 24 hours. The report
picks the fresh window with the most distinct repositories with complete
history, then uses the number of recorded repositories and the latest end
time to break ties. If all windows are stale, the widest retained group
remains visible with a stale status. Set `--max-age-hours` to adjust this
threshold for automatic offline selection.

Use `--from` and `--to` to open an exact window. Timestamps accept UTC or a
numeric offset and are shown in UTC. Add `--network` to collect that exact
window. Explicit network windows use whole seconds, span at most 30 days, and
end by the time collection starts. A historical refresh saves a retained
generation while a newer current snapshot remains active.

```sh
ci-diet portfolio --checkout ./frontend --checkout ./api --state-dir .ci-diet --from 2026-12-01T00:00:00Z --to 2026-12-08T00:00:00Z --format json
```

Only matching windows with complete run history and a comparable collection
scope contribute to runner totals and pooled first-attempt timing medians.
Savings metrics also require complete relevant coverage and matching rule
versions. List-price deltas require a common pricing snapshot. The JSON
records the selected window, alternate groups, the per-repository history
report IDs and collection limits, and the inclusion conditions and exclusions
for each metric. Older snapshots remain readable even when request budgets
and collection limits are absent.

Use `--require-complete` for exit 3 when automatic selection falls back to a
stale group or the selected group has missing or incompatible history or
coverage. An explicit historic window can be complete despite its age.
Refreshing the same window may produce a newer generation with updated run
evidence. The exported JSON retains the report IDs and results used at export.

## Scheduled optimization digests

Run the first command to collect two adjacent periods. Repeat with the same
state directory, profile and end time to render saved generations offline.

```sh
ci-diet digest --checkout . --period weekly --network --out weekly.md
ci-diet digest --checkout . --period weekly --format html --out weekly.html
ci-diet digest --profile portfolio.json --period monthly --network --format json --out monthly.json
```

The default weekly period spans seven full UTC days. Monthly spans 30 days.
Both end at the previous UTC day's last second. Pin an inclusive end with
`--to 2026-12-09T23:59:59Z`. Each window gets its own profile request budget.
Without a current collection the command exits 3. Missing previous data
leaves changes unavailable. Use `--require-complete` for exit 3 on gaps.
Runner seconds and modeled list price compare equivalent populations.
New finding fingerprints identify newly observed evidence, which can include
a changed source hash. Static rules use the checkout at collection time.
Collecting both windows on a fresh runner cannot reconstruct an older checkout.
Keep earlier collections for historical static comparisons. A disappearing
finding alone does not count as a fix.

The audit reads the current checkout and local applied changes even during
offline replay. It counts only changes applied in the period whose targets
are still present. Unrelated YAML changes are ignored. Ambiguous steps,
unreadable workflows and missing evidence for changed files produce unknown
status. Modified or removed targets are flagged for review.

The latest saved measurement must show a verified transition and at least
seven independently timed commits on each side. CI Diet compares runner
time medians in the first and last halves after application, excluding an
odd middle observation. After an initial improvement, a rise of at least
20% and 10 seconds flags a possible regression. Review the sample IDs and
measurement date before drawing conclusions. Refresh samples with
`ci-diet measure`. The digest never applies or reverts changes.

Copy the [scheduled workflow](ci-diet-digest.yml)
to `.github/workflows/`. A fresh hosted runner collects both windows but has
no local change journal. Use a persistent trusted checkout and state directory
for change tracking. Reports may contain private repository names and paths.

## Checking PRs for new workflow candidates

Run `pr-check` with the base and head Git commits available locally. It uses
CD004 for matrix review, CD006 for dependency download caching, and CD008 for
artifact retention. The default head is `HEAD`. Workflow and dependency bytes
come from the selected commits. The checker batches Git blob reads and scans a
commit once when both refs resolve to it.

```sh
ci-diet pr-check --base origin/main --head HEAD --format json --out pr-check.json
ci-diet pr-check --base "$PR_BASE_SHA" --head "$PR_HEAD_SHA" --format github --json-out pr-check.json --require-complete
```

For GitHub Actions, copy the [PR workflow example](ci-diet-pr-check.yml) to
`.github/workflows/ci-diet-pr-check.yml` in the repository to check. It uses
`pull_request`, a token with `contents: read`, and the two SHAs supplied by the
event. It checks out the head SHA so files match the reported line positions.
The example pins the published CI Diet 0.50.2 package and makes one comparison.
It emits annotations, appends a Markdown job summary, and uploads the JSON
result even when the check reports incomplete evidence. The workflow needs
the referenced npm release to be available.
[GitHub Actions workflow commands](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands)

The example configures checkout with `fetch-depth: 0`. For a shallow local
checkout, fetch the base and head commits or their refs before running the
checker. When a ref is missing, the output identifies the side and requested
ref. `--format github --out` writes the Markdown summary. Add `--json-out` to
save JSON from the same comparison.
[Checkout fetch depth](https://github.com/actions/checkout#fetch-all-history-for-all-tags-and-branches)

Comparison keys stay stable across comments, step movement, and dependency
content changes. A finding remains unverified when baseline evidence is missing.

| Exit | Meaning |
| --- | --- |
| 0 | The check ran and passed the selected gates. |
| 1 | The invocation has invalid arguments or could not run. |
| 3 | A commit is unavailable, or `--require-complete` found evidence gaps. |
| 4 | A verified new or recurrent candidate triggered an error level or the fallback `--fail-on-new` gate. |

Exit 3 takes precedence over exit 4. The example requires complete evidence
and emits warnings for new candidates. Add `--fail-on-new` to make those
candidates fail the check.

### PR policy and approved baselines

Pass a trusted base commit to `--base`. CI Diet reads both files from that
commit. Edits on the PR head take effect only once merged into the base.
For example, commit this as `.github/ci-diet-policy.json`.

```json
{
  "version": 1,
  "rules": { "CD004": "notice", "CD006": "error", "CD008": "off" },
  "exceptions": [{
    "ruleId": "CD006", "file": ".github/workflows/ci.yml",
    "expires": "2027-01-31", "reason": "Cache migration in progress"
  }]
}
```

An exception matches one exact workflow path through the end of its UTC
expiry date. Explicit levels override `--fail-on-new` and rule selection.
`off` disables the rule, `notice` and `warning` annotate, and `error` blocks.
Unspecified rules retain the existing CLI behavior. Invalid files fail the check.

On a trusted checkout, create a proposal with the full rule selection.

```sh
ci-diet pr-check --base HEAD --head HEAD --export-baseline proposed.json
```

Review the proposal before committing it as `.github/ci-diet-baseline.json`.
Export requires complete evidence, refuses `--rules` and never overwrites a file.
Each settings file is limited to 1 MiB. Without an approved baseline the base
commit supplies the comparison counts. With one, only occurrences present in
both the approved counts and the base are maintained. Excess occurrences within
a recorded peak are recurrent. Beyond that peak they are new. Both face the
same policy. Review and refresh the baseline after fixes to preserve resolved
targets at count zero. A changed rule version invalidates its previous approval.
See `tracking` in JSON for maintained, resolved, exempt and stale entries.

## Rolling history and GitHub transport

Regular sync refreshes the repository and workflow inventory every time.
After a complete listing of more than 100 runs, the next sync for the same
repository, branch and limits refreshes the last hour before the checkpoint
plus all newer runs. The interval extends back to the oldest unfinished run
still in scope. Changes outside that interval, including reruns and deletions,
may take until the first sync after 24 hours to appear. Set
`CI_DIET_FULL_SYNC=1` to refresh the whole list immediately. This still
reuses completed job attempts and immutable definitions. Fixed portfolio
windows use their own resume checkpoints.

By default requests use `gh api`. Set `CI_DIET_GITHUB_TRANSPORT=https` in
the invoking process to use pooled GitHub.com GET requests for history and
portfolio sync. This requires an existing read-only `GH_TOKEN` or
`GITHUB_TOKEN` environment variable. It does not read the gh credential
store or follow redirects. Other commands using gh are unchanged.

For diagnostics set `CI_DIET_GITHUB_METRICS=1`. Single-repository sync
reports the number of reused run records and per-request measurements
on CLI stderr or in the DSH sync result. Times are milliseconds spent in
dispatch and retry backoff. Bytes count decoded response bodies across
attempts. No request paths, headers or response content are included.

<a id="local-optimization-review-in-v044"></a>

## Local optimization review

Run them in the checkout you want to inspect. Only commands with an explicit
network option contact GitHub.

```bash
ci-diet analyze
ci-diet analyze --network
ci-diet review list --goal latency
ci-diet simulate --auto
ci-diet simulate --workflow ci.yml --job test --reduce-percent 30
ci-diet review cache --json
ci-diet review quality --json
ci-diet review dashboard --json
```

**Automatic cost advice.** After history sync, open **CI Diet review → Overview →
Analyze costs and savings** or run `ci-diet simulate --auto --json`. Both read
the current local history and report without network requests or workflow
changes. The UI shows leading candidates. Use `--out advice.json` for the full
result. The advice export is separate from manual forecast files.

- The midpoint splits runs by creation time into two equal windows. The
  midpoint belongs to the second half. List-price changes use the original
  report rate table. The model changes run count, ordinary jobs per run,
  verified matrix legs per run, rounded minutes per job and the weighted
  runner rate in sequence. Retry costs are calculated separately. These
  contributions reconcile to the total and depend on substitution order.
  Missing matrix attribution folds matrix work into job count. Incomplete
  history, unknown rates or insufficient observations suppress the comparison.
- Only eligible observed removal intervals contribute to combined savings.
  Each job is rounded after merging all overlaps. Blocked and actively
  suppressed findings are excluded. Individual estimates are non-additive.
  List-price changes can occur even when an account incurs no charge.
- Retry work and measured cache changes are review leads. A hypothetical
  replay models omitting one of the three busiest observed matrix legs.
  The median is per comparable run. Removing a leg can reduce test coverage.
  None of these estimates are included in combined savings.
- Add `--billing-usage` to `simulate --auto` to compare the discount shares
  of the current and previous UTC months from locally saved repository
  summaries. Harness uses the existing billing opt-in. Both months need
  positive gross usage. Snapshot dates can cover partial months and are
  independent of the history midpoint.

- `analyze` saves a static scan by default. Its network mode follows the same
  rules and request limits as `sync --network`. Text output suggests the next
  command. JSON uses the existing report contract.
- Choose `cost` for modeled list price when available, then weighted runner time, `storage` for retention,
  `latency` for matrix and install candidates, or `quick-wins` for eligible
  standard-risk edits. The DSH candidate selector uses the same groups.
  Shared run references flag potential overlap. Do not sum individual scores.
- `simulate` uses verified, completed first attempts and groups results by
  definition and graph. Use a top-level YAML job key. A matrix reduction
  applies to all its legs. The median of paired reductions can differ from
  the difference between the two medians. Missing legs and unresolved graphs
  are excluded. Queueing, capacity and external delays are outside the model.
- `review cache` reads saved CD006 measurements and local Python workflows.
  CD009 is a separate advisory for reviewable cache changes. It requires a
  verified transition, matching environments and sufficient distinct timings.
  Time differences are setup, cache and install subtotals. A low reuse signal
  needs seven known states. Unknown states never count as misses. Use the
  returned report and finding IDs with `review record` for reviewable rows.
  Suppression and patch generation are disabled for these rows. A literal
  pip requirements install after an unconfigured setup-python is a hint only.
- `review quality` groups observed decisions by rule version and shows a
  Wilson interval among accepted and rejected candidates. Unreviewed and
  deferred candidates are outside this denominator. Biased sampling remains
  possible. Quality results do not enable rules.
- `review dashboard` audits applied changes against current files and local
  evidence. Use `--reconciliation ID` to attach matched net usage from a
  saved reconciliation for this repository and current history report.
  Net usage is distinct from measured time and modeled savings. In DSH,
  choose **Refresh progress** on the overview to load counts on demand.
  Follow-up tasks are paged in groups of 50. Open a task to inspect its
  finding, plan or result. Ready tasks use local history to suggest runs.
  Compare added and removed runs with the last saved selection before
  explicitly requesting measurement. Manual selections require review.
  A changed proposal ID alone does not trigger a remeasurement recommendation.
  If the suggested selection expires, request fresh samples before measuring.
  A failed suggestion clears automatically filled IDs while preserving manual edits.
  Each phase needs at least seven successful first attempts on distinct
  commits. A recent slowdown is an observation and does not establish cause.
  Weekly and monthly digests include follow-up commands for the corresponding checkout.

### Review queues and reliability

```bash
ci-diet review rules --json
ci-diet next --goal latency --limit 5
ci-diet review cache --min-seconds 2 --min-percent 10
ci-diet report --focus retries --format html --out retries.html
ci-diet review list --goal reliability --json
```

The next queue is read-only. It lists reviews of changed targets or potential
regressions first, then measurements, collection, pending approvals and open
findings. Deferred findings remain open after their suppression expires.
A related finding can help locate a previous decision after an unrelated edit.
Only the original exact fingerprint can carry that decision.

CD009 defaults to a one-second floor and five percent of the baseline subtotal.
The larger threshold applies. An interval overlapping zero leaves a material
change inconclusive. Keep the same optional thresholds when recording a cache
decision. The quality overview uses the default thresholds.

CD010 counts unique jobs in attempts after the first. Runner time is observed
work. It is not a savings projection. The recovery signal requires a failure
and a later success in the same run, verified job identity and matching labels.
Two distinct recovered runs flag an investigation candidate. Unverified work
is separate. Review decisions use the retry report ID and finding ID with
`review record`. The DSH reliability view shows up to 100 groups. The regular
v1 report export remains unchanged.

### Combining changes and measuring impact

Save this example as `scenario.json`, adapting job keys to your workflow.

```json
{"jobs":[{"job":"build","reducePercent":25},{"job":"test","reducePercent":30}]}
```

```bash
ci-diet simulate --workflow ci.yml --scenario scenario.json --out forecast.json
ci-diet impact --period monthly --json
ci-diet impact --period quarterly --portfolio portfolio.json --format html --out impact.html
ci-diet impact --forecast forecast.json --change CHANGE_ID
ci-diet impact --reconciliation RECONCILIATION_ID
```

Use one to eight non-overlapping targets. Optional `leg` is the exact observed
job name. Optional `caller` is the slash-separated chain of local reusable
workflow job keys. Each cohort uses the same definition, topology, event,
branch, PR context and job environment. The model compares singletons, pairs
and the full set within a 250,000 job-evaluation budget. Targets in the result
are zero-based input indexes. It favors fewer changes on ties. Cache warmth
and future runner availability are unknown. Inspect exclusions before drawing
conclusions. DSH shows the measured before/after critical work and a diagram
for graphs of up to 24 top-level groups.

Impact uses the last 30 or 90 days of applied journal entries and audits their
current status. Reverted changes are outside this denominator. Missing
checkouts, inaccessible files and overlapping history windows require review.
A forecast file is a user-provided estimate. Save it before applying a change.
Comparison requires matching binding, workflow, baseline hash, affected job
set, environment, measured graph and validated transition. Error is observed
median runner reduction minus predicted reduction in seconds.

Billing figures use the reconciliation's own dates and matched SKU buckets.
Discounts and unmatched amounts remain separate. A portfolio comparison can
show a net change if scope checks pass. The output does not attribute a bill
change to a specific patch. Reports can contain private paths and job names.
