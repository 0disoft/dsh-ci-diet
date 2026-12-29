# Changelog

All notable changes to this project are recorded here. The format follows
Keep a Changelog, and the project uses semantic versioning.

## 0.55.2 - 2026-12-29

### Fixed

- Keep currency, goal and filter options readable in Windows desktop dropdowns
  by matching both text and background colors to the active Harness theme.

## 0.55.1 - 2026-12-28

### Changed

- Update Harness settings, review navigation, measurement details and the
  layouts of exported reports.

### Fixed

- Keep active review filters available and release locale registrations on unload.
- Preserve YAML indentation, step boundaries and line endings when preparing
  concurrency, cache and artifact retention changes. Match Bun previews to applied edits.
- Honor all consumer retention minimums, reject repeated claims and empty rule
  selections, and count distinct workflow runs in timeout evidence.
- Prevent PR output files from colliding with job summaries. Correct prune
  output for missing state and preserve paths and dry-run flags in preflight.

## 0.55.0 - 2026-12-26

### Harness review and portfolio tools

- Bring candidate evidence, decisions and change controls together. Show
  measurement exclusions inline and group metrics that share a missing
  data source. Keep measured zeroes visible.
- Include actionable drafts and expired approvals in the dashboard.
  Skip unnecessary YAML parsing when checking unchanged workflows.
- Preserve restricted POSIX permissions when replacing reports. Discard
  late GitHub responses when a comparison is cancelled.

- Keep the overview shortcut aligned with the selected report. Label
  unscored findings for review and clear obsolete suggested run IDs.
- Respect billing opt-out on detail refresh, explain account allowances
  and show localized reasons for excluded runs and repositories.
- Hold completed checkouts with changed origins during failed-only resume
  while preserving their original collection records.
- Review a linked portfolio from the Harness overview using local evidence.
  Compare adjacent periods and see why repositories were excluded.
- Preview the collection queue, reuse decisions and request caps offline
  with `portfolio --preview`. Limit a resume to failed and partial jobs with
  `--failed-only`.

### Follow-up tasks and measurements

- Open a finding, approval or applied change from the progress dashboard.
  Browse follow-up tasks in pages of 50 and see why a comparison is on hold.
- Compare recommended run IDs and attempts against the saved selection.
  Flag new timing samples and observed slowdowns separately. Opening a task
  uses local evidence only. Collection still requires an explicit measurement.

### Cost estimates

- Convert signed CSV adjustments and large totals in the selected currency.

- Distinguish observed time, list-price savings, allowance-based estimates
  and reported usage. Explain missing data and partially entered account
  minutes without treating unknown amounts as zero.
- Reuse matching repository usage and model-linked CSV summaries in review
  and automatic advice when billing usage is enabled. Show the source,
  date range and freshness without adding billing requests.

### Candidate search

- Browse large candidate reports in pages of 30. Search, filters and counts
  cover the entire report. Changing the goal, filters or review decisions
  resets the page. Existing clients can still request complete findings.
- Reuse candidate ordering, search text and per-rule coverage calculations
  across the overview and review list.

### Deployment checks

- Handle Git directory options, empty quoted arguments and comments in
  deployment checks and previews.

- Use the current network permission and report source to recommend the next
  action in Harness and the CLI. Explain how to opt in to history sync.
- Preview deployment command recognition in General settings alongside the
  saved preflight mode and applicable rules. Commands stay in the browser
  and are never executed or saved.

## 0.50.2 - 2026-12-22

- Show optional account minutes, cost conditions and measurement warnings
  inline in Harness settings and review.
- Compare metrics, run timings and cache costs in aligned tables. Simplify
  navigation and spacing across findings, approvals and applied changes.

## 0.50.1 - 2026-12-20

- Keep the goal selector in the review candidates tab at the same height as
  the other inputs, including when the browser is zoomed in.

## 0.50.0 - 2026-12-19

- Preview workflows locally on first visit. Run analysis, permitted Actions
  sync and cost recommendations from one review action.
- Show direct repository costs separately from proportional, account-wide
  discount estimates. Model a single period credit with `--included-usd`.
- Load versioned local price schedules for new reports and retain the full
  selected price snapshot for offline replay.
- Preserve exact costs at rounding boundaries and include runs from the
  first second of a rolling history query.
- Keep review selections and approvals in sync during refreshes. Reuse
  verified history and matrix calculations within each request.
- Report failed Git lookups and interrupted GitHub transfers. Restore plan
  metadata if saving a preview fails.

### Included from 0.49.0

- Generate offline cost recommendations from saved Actions history in Harness
  review or via `ci-diet simulate --auto`. Compare equal halves of the window,
  separate retry work and runner mix, and optionally compare discount shares.
- Combine eligible removal intervals before rounding each job. Keep retry,
  cache and hypothetical matrix observations outside the savings total.

### Included from 0.48.0

- Reuse scoped GitHub Actions usage for up to six hours within a UTC month.
  Coalesce concurrent reads and keep monthly snapshots separate from analysis.
- Refresh a repository with `sync --network --billing-only` without rebuilding
  history. Opt into account-wide totals with `portfolio --network --account-usage`.
  Repository reads never request account-wide usage.

### Included from 0.47.0

- Optionally fetch the current UTC month's GitHub Actions runner usage for
  one repository during history sync. Show gross charges, discounts and
  reported net usage separately from modeled savings.
- Keep sync usable without billing access. The new read is off by default
  and shares the existing GitHub request budget.

### Included from 0.46.0

- Show approximate local currency alongside USD in Harness review, text
  reports and HTML. Include the ECB reference date and rate offline.
- Choose the display currency per Harness profile or follow the interface
  language. Preserve USD values in saved reports, JSON and reconciliation.

### Included from 0.45.0

- Use repository visibility and runner evidence from Actions sync to identify
  free standard public runs. Distinguish list-price savings from avoided charges.
- Move optional account minutes into advanced settings. Keep saved values
  and continue showing runner time when rates or allowances are unknown.

## 0.44.1 - 2026-12-19

- Accept authenticated Harness desktop owners in CI Diet review even when
  they have no browser presence stream. Keep the existing web login checks.

## 0.44.0 - 2026-12-17

- Report rolling impact with scoped billing and forecast errors. Keep results
  for available repositories when a portfolio checkout is missing.
- Match simulations to individual critical jobs and PR base branches.
  Compute projected durations without rebuilding the critical path for each variant.
- Preserve billing totals across large CSV imports and assign jobs ending
  exactly at UTC midnight to the preceding day.
- Honor `--format json` for CLI scans, keep nested matrix expressions unresolved,
  and count cache changes exactly at the configured threshold.

### Included from 0.43.0

- Evaluate combined changes by environment and visualize critical work

### Included from 0.42.0

- Audit retry work and verified failure recoveries by job and runner

### Included from 0.41.0

- Catalog advisory phases and preserve review continuity without inheriting decisions

### Included from 0.40.0

- Separate job and definition collection, checkpoint storage and scheduling

### Included from 0.39.0

- Index lifecycle links and reuse history grouping per dashboard

### Included from 0.38.0

- Share actionable review queues between CLI and DSH

### Included from 0.37.0

- Calibrate cache judgments and unify confidence readiness

### Included from 0.36.0

- Summarize local optimization progress, evidence and next steps in reviews and digests.

### Included from 0.35.0

- Improve sampling diversity and show versioned review uncertainty across rules.

### Included from 0.34.0

- Simulate verified job reductions and report observed matrix spread.

### Included from 0.33.0

- Add offline CD009 cache reviews and conservative pip setup hints.

### Included from 0.32.0

- Order CLI and DSH reviews by optimization goal and flag shared run evidence.

### Included from 0.31.0

- Checkpoint changed portfolio rows and adapt collection shares to recent work.

### Included from 0.30.0

- Read compact journal pages from a validated time index and split snapshot pointer parsing.

### Included from 0.29.0

- Version detection and patch capabilities independently per rule.

### Included from 0.28.0

- Use the published latest tag for installation and add guided local and network analysis.

## 0.27.1 - 2026-12-15

- Remove the DSH upper bound while keeping the minimum at 0.2.1-rc.2.
  Match DSH prerelease handling in `ci-diet doctor` and test the latest
  published host alongside pinned versions in browser CI.

## 0.27.0 - 2026-12-12

- Generate weekly and rolling 30-day digests from adjacent portfolio collections
  with Markdown, HTML and JSON output and a scheduled Actions example.
- Audit applied workflow targets and flag possible performance regressions
  from verified saved measurements for human review.
- Gate publishing on DSH, OS and npm compatibility, check installed output
  contracts against 0.26.0 and reinstall the verified public archive.

### Included from 0.26.0

- Read PR severity levels and dated workflow exceptions from the base commit.
- Export reviewable baselines and track new, maintained, resolved and recurrent
  findings. A rule version change requires a fresh decision.
- Aggregate CD003 and CD005 review decisions by rule version across saved
  portfolio collections. Show sample concentration and blockers without
  changing the enabled rules.

### Included from 0.25.0

- Measure up to 20 runs per phase. Show quartiles, outlier IDs, comparable
  pairs and a conditional 95% interval for the difference in median runner time.
- Reconcile saved portfolio collections against GitHub metered usage offline.
  Compare net costs and discounts separately from modeled and observed effects.
- Validate v1–v5 measurements before normalizing them in memory. Original cache
  files remain unchanged on replay.

### Included from 0.24.0

- Refresh multi-page rolling run lists with an overlap and daily reconciliation.
  Use CI_DIET_FULL_SYNC=1 to refresh the whole run list immediately.
- Add opt-in pooled GitHub HTTPS reads and per-request timing, byte and retry diagnostics.
- Distribute portfolio budgets across up to 200 local checkouts using prior
  dispatch counts and the remaining request allowance.

### Included from 0.23.0

- Resolve nested local workflow calls at verified refs and preserve call paths in job attribution and critical work.
- Expand literal JSON matrices and bracket lookups. Show observed-only dynamic labels separately in diagnostics.
- Report repeat runner time under CD002 for verified successful runs, without suggesting removal or counting savings.

### Included from 0.22.0

- Rank candidates in CLI and DSH review using per-finding runner time,
  recurrence, evidence, risk and patchability. Separate unquantified and blocked items.
- Split DSH review into Overview, Candidates, Approvals and Results with
  search, filters and links to plan and change details.
- Add `ci-diet doctor` for read-only setup checks with optional GitHub
  authentication verification via `--network`.

### Included from 0.21.0

- Index patch plans and changes by workspace. Rebuild missing catalogs from
  the journals in memory during read-only review.
- Page through plans, changes and review history. Request workflow previews
  and saved measurements on demand, retaining the original full load API.
- Narrow storage dependencies for patch, finding and portfolio operations.

### Included from 0.20.0

- Isolate CLI streams, paths, clocks and cancellation per invocation. Separate
  option parsing, command dispatch, output and error handling.
- Derive rule defaults, evidence collection, PR checks and patch capabilities
  from shared metadata without changing the output contract.
- Verify the installed archive on four DSH hosts in CI, including settings,
  the plugin icon, review, approval, local apply and byte-identical revert.

### Included from 0.19.1

- Support DSH 0.3.0-alpha.1 and its per-login browser peers for the review screen.
- Show the CI Diet icon in the installed plugin list and plugin details.

## 0.19.0 - 2026-12-11

- Publish an opt-in v1 JSON contract for analysis reports, portfolio reports,
  PR checks, and change measurements. Share aggregate summaries that omit
  workspace paths, repository identities, free-text evidence, and run rows.
- Reopen saved change measurements offline with `measure --saved`, including
  legacy cache versions 1–4. Document and verify CLI exit codes.
- Install and exercise the npm tarball on Linux and Windows CI. Publish uses
  the tarball that passed the installed-package check.

## 0.18.0

- Collect up to 50 Git checkouts from a reusable JSON portfolio profile.
  Limit concurrent repositories and request dispatches across the collection.
- Resume a fixed window after cancellation, rate limiting, or a repository
  failure. Reuse committed repository generations and verified observations.
- Reopen an exact collection offline and compare it with the adjacent
  previous window for the same profile.
- Preserve fractional-second values in the history report contract and
  retain millisecond precision in portfolio aggregation.

## 0.17.0

- Record finding verdicts and reasons in the CLI and DSH review screen. Hide
  false positives or deferred findings until a chosen expiry while the
  checkout binding, fingerprint, and workflow bytes still match.
- Follow a finding through its prepared plan, applied change, and saved
  measurement. Keep human patch approval and recovery procedures independent.
- Evaluate CD003 and CD005 in an opt-in, review-only view. Show reachable
  samples, exclusion reasons, and false-positive rates from decided findings.

## 0.16.0

- Batch PR workflow and dependency blob reads by Git object ID. Analyze a
  commit once when the base and head resolve to the same SHA.
- Carry typed rule targets and source locations through live analysis while
  keeping saved reports and approval fingerprints compatible.
- Emit GitHub annotations and a JSON report from one check. Missing commits
  produce exit 3 and fetch guidance. Ship a read-only Actions example and
  support starting the CLI through npm's executable link.

## 0.15.0

- Reconcile downloaded GitHub metered usage CSVs offline against saved Actions
  history by billing account, UTC date, repository, SKU, and unit.
- Preserve reported gross, discount, and net amounts with exact decimal
  arithmetic. Show unmatched rows and modeled list-price estimates separately.
- Save immutable reconciliation results. Reimporting the same CSV and evidence
  reuses the result, and report retention leaves saved reconciliations readable.

## 0.14.0

- Show observed execution span, observed runner-time reduction, and modeled
  critical-path reduction as separate measurements.
- Compare measured median job durations on the same verified dependency graph.
  Report the critical jobs and whether the path switches or stays the same.
- Show explicit cache restore and save step costs alongside installation and
  setup by verified cache state. Compare totals only within the same state.
- Save measurements in v5 and continue to read v1 through v4.

## 0.13.0

- Attribute observed jobs to their declaration, static matrix values, local
  caller context, and verified definition refs. Reuse this attribution in
  critical-path analysis, change measurement, and timeout review.
- Include one level of repository-local reusable workflows in the observed
  job graph. Read their definitions at the same immutable refs as the caller.
- Reject ambiguous names and duplicate job rows as timeout evidence. Show
  verified called-workflow timeout evidence for manual review.

## 0.12.0

- Separate reports, bindings, and history from the approval and recovery journal.
  The CLI and DSH can display a current report without loading workflow history.
- Index workspace bindings and retained report IDs and windows. Rebuild missing
  catalogs from stored records and release their space when a journal write
  needs it.
- Serialize report cleanup with snapshot publishing. Keep existing snapshot
  formats and validate full evidence when preparing or approving a change.

## 0.11.0

- Recommend samples within an observed transition tied to the applied
  change. Check time order and hash continuity before matching job cohorts,
  and revalidate the selected run metadata and job identities on collection.
- Keep exploratory comparisons visible when the saved history cannot verify a
  transition. Report separate timing and reliability sample counts. Verified
  timings use successful first attempts, with reruns counted for reliability.
- Save the transition and source report ID with the measurement. Existing
  v1 through v3 saved results remain readable.

## 0.10.0

- Choose the largest fresh portfolio window using retained snapshots. Provide
  exact start and end timestamps to read or collect one window. Historical
  collections can be retained without changing the current report.
- Export portfolio window selection, collection scope, rule versions, pricing
  snapshot, and the inclusion criteria for each metric. Show alternative
  windows and per-metric exclusions in text and HTML reports.

## 0.9.0

- Compare explicitly selected local GitHub checkouts in the CLI portfolio.
  Refresh them within a shared window or read the saved snapshots offline.
  The report includes per-repository request budgets, coverage gaps, comparable
  totals, and pooled timing medians with sample counts.
- Compare static workflow candidates between two local Git commits with
  `pr-check`. The comparison keeps comment and line changes separate from
  policy changes and cache regressions. Emit JSON or GitHub Actions annotations
  with file and line locations. Incomplete evidence stays visible.

## 0.8.0

- Report first-attempt queue, execution span and verified critical-path work
  separately from total runner time. Matrix review shows how often a matrix
  job appeared on a critical path when its legs and dependencies are known.
- Suggest comparable before/after runs from local history in the CLI and DSH
  Review. Match the applied workflow hashes, branch/event or PR, job keys,
  matrix legs and runner labels. Recheck the selected attempts on GitHub.
- Add successful-run medians and scoped cache/install timings to applied-change
  measurements. Distinguish exact hits and full misses only with verified step
  evidence. Preserve older saved measurements.

## 0.7.0

- Keep bounded, local checkpoints of completed job attempts and immutable
  workflow lookups. Each sync lists the current window again, then reuses work
  from earlier syncs or an interrupted collection. Only completed report
  generations become visible to planning and review.
- Collect protection, pinned PR diffs, retention settings, and artifacts only
  for rules that use them. Keep policy and coverage gaps visible.
- Verify PR workflow bytes from immutable parents or a verified merge commit.
  Definitions that cannot be attributed keep their observed runner time and an
  explicit coverage gap. Concurrency and timeout drafts use verified evidence
  for the target workflow.

## 0.6.0

- Keep static and Actions history reports separately selectable. History-based
  plans use the report and history from the same stored generation, even after
  a newer offline scan.
- Share workflow selection, evidence checks and draft preparation across the CLI,
  DSH model tool and browser review. Open a finding to prepare its exact target
  and review the diff before approval.
- Use shared analysis for deployment preflight. New DSH profiles get an advisory
  notice. Existing migrated profiles retain their previous pause behavior, and
  users can set both the check and pause switches independently.

## 0.5.2 (2026-10-26)

- Map the installed bundle's `include:<entry>` inventory id back to the
  settings namespace the Host serves, so the Settings page works when the
  bundle is composed through a nested include entry.

## 0.5.1 (2026-10-26)

- Resolve the settings form from the current profile's active `dsh-ci-diet`
  inventory entry instead of requiring the installation ID `ciDiet.bootstrap`.
  Explain missing, inactive, duplicate, unreachable, and unexposed settings
  connections in all six languages, with entry IDs and a retry action. Keep
  atomic saves and the original revision fence; refuse to reuse drafts for a
  replacement installation.

## 0.5.0 (2026-10-26)

- Prepare each run's job identities, sorted signature and totals once per
  change-effect measurement, including saved-measurement validation. A 10-by-10
  batch now indexes 20 runs instead of 200, reducing job identity reads from
  4,000 to 400 for 20 jobs per run. Indexes never persist across measurements.
- Expand diagnostic matrices only for job keys not yet reported, preserving
  first-observed matrix summaries while avoiding repeated include/exclude work
  across runs of the same workflow.
- Check global and per-family request budgets before retry backoff. An exhausted
  budget now returns `BUDGET_EXHAUSTED` without waiting for Retry-After or a
  network backoff that cannot lead to another dispatch.
- Enforce claim-lock wait deadlines on vanished, empty-stale and dead-owner
  recovery paths. Allow one immediate recovery retry, then check the deadline
  and back off so repeated contention cannot spin indefinitely. Poll sleeps
  are capped by the remaining wait; zero-wait orphan recovery still works.
- Send only measurement summary fields and per-job durations to the Review
  browser, omitting unused steps, runner metadata and run-pair comparisons.
  A synthetic 20-run, 100-job, 20-step fixture reduces the measurement portion
  of the JSON response from 1,404,210 to 31,503 bytes (97.8%). Cached evidence
  and CLI exports remain complete; chart values, failed samples and warnings
  remain unchanged.
- Share attempt-specific job collection between `compare` and `measure` instead
  of fetching each successful run's metadata twice before and twice after its
  jobs. Measurement retains one before/after check including immutable PR
  metadata, and all job pages share its bounded request ledger. A mocked
  20-successful-run collection uses 62 GETs instead of 102 (39.2% fewer) with
  two workflow definitions and one job page per run; results remain unchanged.
- Store before/after measurement observations once and keep compact scope/timing
  summaries per run pair. A synthetic 10-by-10 run fixture with 100 jobs and 20
  steps per job shrinks pretty-printed JSON from 83,238,162 to 4,655,562 bytes
  (94.4%). Measurement schema v2 retains pair identities and all raw samples;
  legacy caches normalize on read without changing files. Detailed single-run
  comparisons remain unchanged.
- Replace the DSH account-allowance switch with automatic use of two optional
  account inputs. Blank values stay unknown, explicit zero remains valid, and
  missing monetary estimates show an account-information hint. Revision 2
  preserves existing numeric inputs, legacy enabled defaults, and later opt-outs.
- Keep artifact pagination completeness separate from run/job evidence, compare skipped jobs honestly, and paginate up to 1,000 jobs per attempt.
- Revalidate stored patch values at apply and pin documentation-only evidence to each historical run's base/head SHAs.
- Persist CLI scan reports and publish unapproved model-generated plans into the human review flow without resetting an existing approval.
- Expand CD006 to setup-node v3–v7, literal npm/pnpm install directories and selected lockfiles, preserving automatic caching and explicit opt-outs.
- Add read-only `measure --change` for exact-hash before/after run samples, full successful-job runner time, success rates and rerun counts, with explicit sampling/causality limits.

- Allow explicit renewal of expired, unused approvals; show approval expiry in review and preserve the actual approval channel in change journals.

### Changed

- The DSH CI Diet settings page uses five focused tabs instead of a long stack
  of cards. Edits and staged resets survive tab changes and save in one atomic
  revision-checked batch. Per-tab change counts, inline help, keyboard navigation,
  and navigation to invalid fields keep larger configurations manageable. The
  scrollable body and separate action footer follow the host light/dark theme.
- Add 4px of right-side breathing room for settings content and tabs, and move
  the selected tab underline 8px closer to its label while retaining 44px click
  targets.

## 0.4.0 (2026-10-25)

### Performance

- Semantic patch comparison caches object-pair equality within each check and
  reuses a traversal path stack. Large unchanged mappings are no longer scanned
  again at each changed ancestor, while undeclared changes keep their original
  diagnostics. A 1,001-key fixture reduces mapping key enumeration from 8 to 2
  for a normal timeout edit and from 10 to 4 for an undeclared sibling change.

- History snapshots store repeated parsed workflow definitions once in a
  versioned table, including equal definitions collected at different commits.
  Readers restore shared definitions and reject invalid references; existing
  inline snapshots remain readable. A 100-run, 50-step fixture with 99 equal
  definitions shrinks from 2,730,179 to 71,870 bytes (97.4%) without changing
  the restored history or its analysis report.

### Added

- DSH's **CI Diet review** settings page shows workspace reports, coverage,
  metrics and source-validated plan diffs. Human digest approval, local apply
  and confirmed recovery use the existing single-use approval and backup engine.
  Local apply defaults on; model tools cannot approve, apply or revert.
  The page and settings switch support all six UI languages.

- `ci-diet compare --before-run ID --after-run ID --network` reads successful
  Actions runs and emits JSON or a standalone HTML evidence report. It includes
  attempt-specific job/step durations and added cache steps, rejects incomplete
  collections, and suppresses aggregate reductions across different scopes.
  Observed differences stay separate from causal savings and actual billing.

- CD006 detects a narrow npm shape: a root `actions/checkout` with no user
  `with` options, exactly one `actions/setup-node@v3` or `@v4` step without npm
  caching, then exactly `npm ci`. The plan adds only `cache: npm` and
  `cache-dependency-path: package-lock.json`; Node and action versions,
  `npm ci`, tests, and local cache steps stay unchanged. The rule is enabled by
  default and needs no run history. `ci-diet plan --rule CD006` runs the static
  scan and saves the plan without `sync`, while the plugin preview still reads
  a saved scan. Cache benefit stays unknown until comparable cold and warm runs
  are measured, and every change still needs human approval.
- The v2 contract keeps its `schemaVersion` and extends the rule enums and
  default `apply.allowedRules` with CD006. Coverage policy gains
  `/rules/CD006`, where only `workflowDefinitions` must be complete. CD006 also
  appears in the Settings rule labels, CLI help, findings, six READMEs, and the
  rule and patch specifications.
- A default-on `preflightEnabled` switch guards supported literal deploy
  commands in a stateless DSH bash tool with a `workdir`: `git push`,
  `npm|pnpm|bun publish`, `wrangler deploy`, and
  `npm|pnpm|bun run deploy`. It runs an offline check for npm CD006, missing
  PR-only concurrency, and a Bun frozen install without an explicit download
  cache. While candidates exist the first command does not run; a retry after
  review is allowed. Ordinary CLI runs have no hook, persistent shells and
  complex wrappers are skipped, nothing connects to the network or edits files
  automatically, human approval still gates apply, and savings stay unmeasured.

### Changed

- The DSH plugin now defaults `preflightEnabled`, `networkEnabled`, and
  `localApplyEnabled` to `true`, with CD001, CD002, CD004, CD006, and CD008
  enabled. Profiles without `defaultsRevision: 1` migrate once at startup
  through DSH `configEditor.edit`: one locked save enables the three switches,
  unions the default rules into the existing selection, and records the
  revision in the profile. State paths, history and storage limits, retention,
  quotas, billing inputs, and existing explicit CD003 or CD005 enablement are
  preserved. Billing estimates stay off by default and require explicit
  activation; an existing on setting is preserved. After migration, explicit
  `false` switches and rule exclusions survive restarts and updates. The CLI
  keeps `networkEnabled=false` and requires `--network`.

- The defaults migration was verified on DSH `0.2.1-rc.2` with its
  `configEditor`, `SettingsForms`, and Loader in a temporary profile. Legacy
  `false` values were saved as `true`, and a later explicit `false` stayed false
  after restart. This was a runtime and file-storage check, not a new browser
  render. The report approval, apply, and revert UI had already passed a
  real-browser E2E check in an earlier commit.

- Settings bundle tests compile their unchanged input once per suite instead
  of four times. Each behavior test still loads an independent VM and form.

- Reworked the six README editions and plugin guide around current first-use
  behavior: CLI scan output versus saved reports, the CLI's explicit network
  opt-in, the DSH plugin's opt-out defaults and one-time migration, human
  approval and revert, shared versus overridden state directories, and the
  limits of the DSH plugin tools. Commands and version claims now match
  `0.3.1` and the supported DSH range.

### Fixed

- The shared preview/apply semantic guard rejects CD005 timeout results that
  are not integer literals from 1 through 360. A stored plan with a consistent
  digest and fresh approval can no longer apply an out-of-range number, fraction,
  quoted string, mapping or expression. Refusal precedes backups, change journals
  and approval nonce consumption.

- Apply verifies that the declared rule ids exactly match the unique rules in
  the byte edits. A schema-valid, correctly digested stored plan cannot disguise
  a retention edit as an allowed timeout rule or omit its required policy check;
  inconsistent declarations are refused with `RULE_NOT_ALLOWED` before backups
  or workflow writes, preserving the approval for inspection.

- Current generation report lookup by id uses validated snapshot pointers before
  scanning retained history. A valid current report needs only one generation
  report read, and unrelated corrupt retained reports no longer block it. Missing
  or stale pointers still fall back to the historical scan; target corruption
  remains an error.

- Dependency collection refuses fallback chains with `cd` and unconditional
  continuations after conditional `cd`, instead of pinning a same-named decoy
  script. Operators continued across newlines or comments retain their condition;
  pure `&&` chains stay supported. Apply also rejects older approvals made
  from the incomplete dependency set before creating backups or changing files.

- Patch semantic validation reads only own mapping properties when comparing
  documents. Adding or removing an empty `__proto__` mapping outside the claimed
  edit paths is now rejected instead of being mistaken for an unchanged inherited
  object, including inside an existing step environment.

- Job-name indexing expands each matrix once and shares the combinations across
  literal, template, and default names. Named matrix jobs no longer repeat their
  Cartesian expansion and include/exclude processing; ambiguous names still
  remain unattributed and later lookups reuse the existing job-array index.

- Matrix JSON objects preserve `__proto__` as an own data property during YAML
  conversion and include merging instead of replacing a row's prototype. Dotted
  name lookup and canonical equality now require own properties, preventing
  inherited fields from being used as matrix evidence or equal object keys.

- Matrix include merging prepares each include's entries once, reusing them for
  compatibility checks and updates across all combinations. This avoids two
  entry-array allocations per matching row while preserving axis compatibility,
  last-include-wins behavior, include-only rows, and the expansion cap.

- Workflow discovery rejects canonical paths on a different Windows drive or
  UNC share before inspecting or reading the target file. Parent directory
  links can no longer bypass the workspace boundary through an absolute
  `path.relative()` result; such workflows report `WORKFLOW_OUTSIDE_ROOT`.

- Job collection now verifies each run attempt against its largest reported
  `total_count`. Short or empty terminal pages become partial with
  `JOB_COLLECTION_INCOMPLETE` and identify the affected run and attempt. Collected
  jobs and review candidates are retained, but incomplete timeout evidence can
  no longer enable CD005 patches. No extra API requests are made.

- History sync no longer treats a missing next-page link as proof that all runs
  were collected. If the unique run count falls short of the largest reported
  `total_count`, an otherwise successful listing becomes partial with
  `RUN_COLLECTION_INCOMPLETE`, preserving evidence while blocking writes that
  require complete history. No extra API requests are made.

- History sync bounds every run-list page by both the lookback start and its
  recorded end time. Runs created during collection no longer displace evidence
  inside the window or spend its run slots and downstream request budget.

- Cache pruning does not enter a symbolic-link or Windows-junction cache root,
  preventing deletion of files outside the state store. Cache entries and nested
  size walks also ignore links, avoiding cyclic traversal, external byte counts,
  and eviction of healthy cache files that already fit the configured limit.

- CD005 excludes reusable-workflow caller jobs from timeout cohorts and
  recommendations, including evidence checks for saved findings. The editor and
  apply's semantic validation also reject caller timeouts from older plans,
  preventing unsupported `timeout-minutes` keys beside job-level `uses`.

- History sync deduplicates job IDs within each run attempt and marks overlapping
  or non-progressing pages partial with `JOB_PAGINATION_CHANGED`. Unique jobs
  alone count toward progress and timeout cohorts, and a page with no new jobs
  stops further requests for that attempt.

- CD001 excludes rerun attempts that have no job observed before a replacement
  event from cancellation savings. Already-started attempts still include their
  queued jobs, and excluded reruns remain in observed runner time.

- Patch dependency fingerprints include existing ancestor `package.json` files
  for literal npm script commands. Changing a script after approval now refuses
  apply, including legacy plans that omitted the manifest. Ambiguous npm
  package-selection options are unresolved instead of pinning the wrong package.

- Apply refuses policy-dependent patches when current history is missing or
  its relevant policy is stale, even if the approved plan's policy is fresh
  and the policy values still have the same hash. Refusal precedes backup and
  workflow writes; CD005 remains independent of account policy snapshots.

- Apply and revert recheck the binding's physical workspace root before inspecting
  or replacing workflows, including rename retries. Redirecting the root through
  a directory link no longer makes an unrelated workspace pass containment;
  cleanup also refuses to delete replacement sidecars through a redirected root.

- Apply no longer revives a missing Attestation from the plan's embedded copy.
  Only current stored premises authorize writes; missing, revoked and expired
  records refuse before backup or workflow mutation and keep approval retryable.

- Local-action dependency collection bounds directory enumeration to its remaining
  500-entry budget plus one truncation probe, instead of allocating an entire
  directory listing first. Directory handles close on success and failure;
  truncated collections still block apply.

- Generation pruning validates the surviving binding and its repository/workspace
  identity before deleting recovery metadata. Corrupt, unreadable or conflicting
  bindings keep the generation and current pointer for operator review instead
  of allowing the last valid binding to be deleted.

- History sync counts unique run IDs toward `maxRuns` and fetches each run's
  jobs once when offset pages overlap. Repeated IDs or a next page making no
  progress mark history `partial` with `RUN_PAGINATION_CHANGED`; a page with
  no new runs stops pagination instead of consuming the remaining budget.

- Apply and revert exclusively create replacement sidecars, refusing existing
  files and links instead of overwriting them. The same descriptor is used for
  writing and fsync, and failure cleanup removes only the operation's own file.

- Validate GitHub list response containers for workflows, runs, jobs, artifacts,
  and pull-request files through one page decoder. Missing or non-array lists
  now raise a collection error instead of becoming confirmed empty evidence;
  job/file collection failures retain partial coverage and resumable reasons.

- Remove ownerless claim and writer-lease directories only while atomically
  empty. A creator publishing its owner between inspection and cleanup is no
  longer deleted by stale recovery or failed owner-file creation, preserving
  exclusion for store writes and apply/revert transactions.

- Reject unsupported shell control grammar during dependency collection. A
  conditional or loop such as `if true; then node build.js; fi` no longer hides
  the script behind a reserved word and produces a complete-looking empty hash.
  Apply also refuses legacy approvals issued with the incomplete fingerprint.

- Dependency collection recognizes literal leading environment assignments such
  as `NODE_ENV=production node build.js` before dispatching interpreters or
  tracking `cd`. Executed scripts are pinned again, and apply rejects legacy
  approvals that omitted them. Quoted assignment-looking words remain commands
  and assignment-looking arguments after a command remain arguments.

- Static scans now share content-based report IDs with history reports. Changes
  to selected rules, coverage failures or workflow paths no longer overwrite a
  different report produced at the same timestamp with the same source hashes.

- Plan status compare-and-set now holds the store write lock while reading and
  checking the revision as well as writing it. A writer that commits while an
  approval is waiting for the lock can no longer have its newer status replaced
  using a revision checked before the wait.

- History report IDs now fingerprint the report content, so distinct observations
  or analysis results generated at the same timestamp cannot overwrite each
  other just because their workflow hashes and run IDs match.

- GitHub ETag responses now use a 32-entry LRU bounded by 4 MiB of encoded
  JSON bodies. Oversized or no-ETag replacements discard obsolete entries;
  evictions fetch normally and recent 304 responses still reuse their bodies.

- Run comparison now attributes job and step differences only when the job's
  name and runner labels are unique in both runs. Ambiguous rows show unknown
  after-times instead of reusing a first match, including in HTML reports.

- Plan previews preserve the original line after a line-start insertion and no
  longer invent an extra blank added line. CD006 cache diffs retain existing
  setup-node inputs; insertion prefixes without a newline show a replacement.

- Reusing a local action, or referencing nested action directories, no longer
  marks already-pinned files as unresolved and blocks valid patches. Each
  canonical action directory is scanned once per dependency collection; apply
  still collects fresh hashes and rejects changed or incomplete dependencies.

- DSH review loads read and hash each workflow once per request instead of once
  per stored plan. Missing or unreadable sources still block every affected
  plan; reloading, approving and applying always check fresh source bytes.

- `ci_diet_scan`, `ci_diet_sync`, and `ci_diet_plan` now use the session
  working directory when `cwd` is omitted instead of the DSH Host launch
  directory. A scan started from the Web UI no longer reports zero workflows
  from the home directory.

## 0.3.1 (2026-10-23)

### Added

- A **Settings → CI Diet** page registers through the public `settings.section`
  slot and edits the engine configuration used by the DSH tools. It reads and
  writes the host `ConfigForm` for `ciDiet.bootstrap`, so the host validates the
  complete contract and refuses a stale revision. Edits are staged and saved as
  one atomic batch with a per-field reset, the page labels its scope and when a
  change applies, and it has no apply, approval, or revert controls. All six
  display languages ship complete dictionaries.
- The package exports `./client` and declares `dsh.client`; the lazy-CJS bundle is
  built at pack time into `client/` and requires only `react` from the loader.
- `ci-diet report` without `--report` now shows the latest report for the
  repository at the effective `--cwd`, matching `plan`, instead of the newest
  report anywhere in the store.
- `ci-diet plan` prints the proposed lines as a small diff, and
  `ci-diet plans --plan <planId>` re-shows a saved plan from its byte edits. This
  makes the reviewed change visible before the approval step.
- The `ci_diet_prune` model tool runs cleanup with the live storage settings:
  report, plan, and cache retention days plus the cache byte cap. It reports the
  freed bytes and quota state and never deletes applied-change backups, which
  still require the CLI listing token.

### Security

- The copied `nextCommand` shell-quotes every argument, so a workflow filename
  with spaces, quotes, `$`, or `;` cannot execute when pasted into a shell.
- Applying a plan re-collects the workflow's current dependencies and compares
  the complete set; a symlink swapped after approval is refused. Hashing uses
  raw bytes, so binary files that decode to the same replacement text no longer
  share a hash. Local action directories are capped by file count and bytes.
- One approval authorizes one transaction. The journal, not the nonce, blocks a
  second apply after APPLIED, APPLYING, REVERTING, or REVERTED, including a
  crash between a confirmed replacement and nonce cleanup, and a change left in
  CONFLICT or RECOVERY_REQUIRED cannot be replayed even after its workflow bytes
  are restored by hand.

### Changed

- The `nextCommand` returned by the DSH plan preview now pins `--cwd` and
  `--state-dir`, so a copied command targets the same workspace and state store
  that produced the preview.
- The DSH plugin marks every engine setting as live: network access, state
  directory, the enabled-rule list, history caps, storage limits, and the cost
  estimate. The Plugins page and the new Settings page can edit them without
  reloading the plugin, and every tool call reads the current value.
  `localApplyEnabled` remains an ordinary reserved field until an apply tool
  exists and is not exposed.
- The Settings page follows the host settings layout and resolves the same
  `--dsw-alias-*` tokens as the built-in screens, so light and dark themes need
  no fallback colors. Only the settings body scrolls; the save bar sits below it
  as a separate footer inside the page width, so scrolled content never shows
  underneath the bar and the last field stays reachable. The draft-discard
  action is named "Discard changes" instead of an ambiguous reverse-change
  label.
- The CLI accepts an injected process boundary (`executeCli(argv, context)`):
  cwd, stdout, stderr, environment, clock, and abort signal. Relative `--out`
  and `--state-dir` paths resolve against the effective working directory,
  including a relative `--cwd`, and `scan` stamps the report with the injected
  clock. Production behavior is unchanged because the defaults are the real
  process.
- `--config <file>` loads a partial JSON configuration, merges it over the
  built-in defaults, and validates the result against the frozen contract before
  any command runs. Storage, history, and analysis limits now come from that
  effective configuration instead of hardcoded defaults.
- Applying a plan is split into a read-only inspection phase (target, approval,
  journal, policy, and byte verification) and a commit phase that only records
  intent and replaces the file. The refusal paths and transaction order are
  unchanged.
- The CLI and the DSH plan tool share one requested-plan use case. It builds the
  named edit, dependency snapshot, attestation, eligibility re-check, policy
  snapshots, and plan, while each caller keeps its own storage and error text.
- Dependency collection separates the hash sink, the local-action walk, and the
  per-command interpreter parsing. Each piece is independent of the workflow
  loop, so the traversal rules can be tested without building a repository.
- Patch and analysis limits live in one shared policy module. Plan lifetime, policy
  freshness, approval lifetime, and attestation lifetime accept the configured
  values; CLI lookback and timeout bounds use the same constants as the contract.
- Workflow discovery and the static scan accept a `FileSystem` port and a command
  runner, so an in-memory tree can exercise the size cap, symlink rejection, and
  binding creation without touching the disk. Production defaults to `node:fs`
  and `git`.
- `apply`, `revert`, and `sync` honor an abort signal. Cancellation before the
  transaction commits leaves the target, journal, and approval untouched and
  releases the writer lease; once a replacement starts the journal still reaches
  a consistent state, and a cancelled sync kills its `gh` child and never saves a
  partial snapshot. The first Ctrl-C forwards the signal before scheduling a
  bounded graceful exit; a second one exits at once.
- Writer serialization uses a claim directory plus a lease. A stale claim left
  by a dead process is recovered; a live owner's lease path is never moved, and
  a takeover re-checks ownership under the claim.
- `revert` keeps CONFLICT retryable and converges when the target already holds
  the original bytes.
- CD001 requires complete protection for the pull request's base branch: an
  unknown or different base, classic protection (including rule count 0), or
  unowned required checks block automatic planning. A claim can no longer lift
  the exact-`pull_request` requirement.
- CD005 aggregates every matrix and runner leg into one job-wide recommendation
  and never proposes a timeout below the slowest measured leg; every leg needs
  20 samples.
- Matrix expansion applies `exclude` to the axis product before enforcing the
  256-row cap, so an excluded oversized product is accepted; it still applies
  `exclude` before `include`, lets a later include overwrite a value an earlier
  include added, keeps include-only matrices as separate rows, and caps include
  rows together with the axis product.
- CD008 treats `retention-days: 0` as the repository default and requires a
  temporary artifact purpose before a retention edit.
- GitHub transport keeps the server's `Retry-After` without a 30 s cap, treats a
  secondary-limit 403 as retryable, forwards the configured request timeout, and
  carries abort signals. Run truncation is reported even when the last page has
  no next page; workflow files resolve through `workflow_id`; unused request
  budget is donated across stages.
- POSIX stores create and repair `0700` directories and `0600` records
  regardless of the umask.
- Plan, attestation, and nonce expiry share one boundary rule: a record is
  expired once the clock reaches its timestamp. Policy freshness uses absolute
  age, so a future-dated snapshot 600 s ahead is stale exactly like a back-dated
  one.
- The GitHub transport retries only rate limits, 502/503/504, and network-level
  failures; deterministic 4xx responses such as 400 and 422 surface on the first
  attempt instead of consuming additional quota.
- `sync --days` accepts only 1 through 30 to match the config contract, and the
  sync entry point validates the whole config before making a request.
- The patch layer accepts optional clock and id seams, and workflow binding
  accepts an optional command runner, so lease aging, expiry, and git discovery
  are testable without real time or a spawned process.
- A history sync has one overall deadline (five minutes by default) in addition
  to the per-request timeout. A server-requested Retry-After is honored up to one
  hour; a longer pause fails fast and reports the rate limit instead of leaving
  the process asleep. The configured request timeout now also bounds the gh
  version probe.
- History collection runs jobs, workflow-definition, and pull-request reads with
  at most concurrentRequests gh requests in flight, and maxRequests now caps the
  whole sync instead of only summing the family quotas. Results are merged in
  repository order, so concurrency does not change the report.
- The store keeps an in-process usage snapshot adjusted by its own writes and
  rescans at most once per second, and latest-report lookups read an index pointer
  with a full-scan fallback when the pointer is missing, corrupt, or dangling.
- Rule evaluation indexes the pull-to-run, superseded-run, workflow-definition,
  job, and matrix-name lookups it used to rescan, and dependency collection
  resolves each run script once. Report order, finding order, and duplicate
  semantics are unchanged.
- Job-key attribution treats the key, literal name, and matrix renderings as
  alternative candidates for one run name. A name explained by more than one
  job or leg is unattributed instead of taking the first or the key-priority
  match.

### Fixed

- The release workflow builds workflow paths with the host separator, so the
  unit suite passes on Linux as well as Windows. The previously tagged 0.3.0
  was never published; 0.3.1 is its first public release.
- A history sync deadline stays referenced until the collection finishes, so a
  stalled child process cannot let the runtime exit before the timeout is
  reported.
- The Settings page now translates every visible field label. The state directory
  row and the six rule checkboxes fell back to raw dictionary keys because their
  entries were missing or named differently, which a live DSH check exposed; the
  dictionaries and the label coverage test now cover both.
- Re-showing a saved plan verifies that the workflow bytes still match the
  plan's source hash. Missing workspace or workflow bytes, or changed bytes, hide
  the diff, keep the plan JSON, explain the state, and exit 3 instead of
  reporting success or rendering a misleading diff against the new file.
- Saving the DSH settings now validates the whole engine contract in the host
  schema: the enabled rules are one field that rejects an empty list or an unknown
  id, and every numeric field carries its contract bounds. An out-of-contract
  lookback or an all-off rule set is refused at save time instead of failing on
  the next tool call. The page also pins the revision it started editing, so a
  save made after another screen changed the configuration is refused instead of
  overwriting the newer values.
- A per-field reset on the Settings page now joins the staged batch and saves
  with the pinned revision. Resetting a field while a draft is open no longer
  clears the revision guard, so the reset cannot overwrite a change another
  screen saved first. Duplicate rule ids are canonicalized to one entry in
  contract order instead of failing the next tool call.
- A permission 403 is no longer mistaken for a secondary rate limit just
  because it carries a quota reset timestamp. Only `Retry-After` or the response
  body marks a secondary limit, so an unreadable resource fails at once instead
  of waiting for the rest of the primary quota window.
- Degraded coverage no longer turns historical scenarios into known savings.
  CD001 keeps its candidate and `COVERAGE_DEGRADE` blocker, but reports the
  standalone seconds as unknown and emits no removal rows, so a partial history
  window cannot inflate the report's saved total.
- A job display name that two jobs or two matrix legs render identically is now
  unattributed instead of silently picking the first match, so one leg's
  samples cannot stand in for another leg's cohort.
- Planning and applying now enforce `apply.allowedRules`. `plan` refuses a
  requested rule outside the configured list instead of producing a plan the
  engine would never apply, and `apply` refuses a plan whose rules are no longer
  allowed before it writes a backup or the workflow.
- The retention and cache settings edited on the Settings page now have an
  execution path: the `ci_diet_prune` model tool applies them to the same store
  the other DSH tools use, instead of cleanup existing only in the CLI whose
  configuration is separate.
- A failing git origin lookup is no longer reported as a missing remote: the
  CLI and the DSH tool show the git explanation, and coverage reasons keep the
  GitHub error code alongside its message. A gh response with no HTTP block but
  auth guidance is classified as a credential problem rather than HTTP 0.
- Binding, history, and report are committed as one generation. The three files
  are written into a new directory and only then does the current-snapshot
  pointer switch, so a quota or I/O failure while writing the report leaves the
  previous generation visible instead of a new binding and history without a
  report. When an older overlapping sync finishes last, it writes nothing and
  says so. A report kept by an earlier generation stays addressable by its id,
  and `prune` applies report retention to generation reports and removes an
  expired generation together with its pointer. The binding is preserved before
  the generation is deleted, so revert keeps working after report retention has
  expired, and sync no longer deletes older generations by count.
- A valid report index answers latest-report lookups without parsing every stored
  report, so unrelated or corrupt older records no longer slow the common path.
- Coverage documents, merged configs, and attestations copy the arrays and
  objects they receive, so mutating a result or an input can no longer change
  the other object. Job parsing returns its unsupported-feature list instead of
  appending to a caller-owned array.
- A crash between replacing a workflow and journaling APPLIED converges on the
  next apply instead of leaving a PREPARED record that cannot be reverted. A
  failed replacement classifies by the target hash and keeps the approval
  usable when the target is untouched.
- A revert crash after restoring bytes converges to REVERTED on retry, including
  from a CONFLICT record.
- A repository with genuinely zero runs in the lookback window reports a
  complete history instead of a partial collection.
- A known runner SKU with no removable minutes reports a known `$0.000000`
  marginal estimate instead of an unknown SKU.
- A file-permission test skips when the process can bypass directory permissions
  instead of failing the suite under root.
- A failed replacement or journal write leaves no temporary workflow file and no
  backup that no journal record can reference. The store removes a partly written
  backup only when it created that backup directory.
- Store writes reserve quota and write their bytes under one filesystem lock, so
  two processes can no longer pass the same free-space check and together exceed
  the store limit. The backup reservation and its three files share that lock.
  Quota admission re-scans after taking the lock instead of trusting this
  process's display cache, so a second process cannot spend bytes the first one
  already wrote.
- Confirmed backup cleanup re-lists under a maintenance lock that revert also
  holds, and its token now binds each change's state, update time, size, and
  backup manifest. A concurrent revert or a backup changed after the listing is
  refused instead of deleted.
- Plan status writes compare the revision they read, and approval removes its
  nonce when that write loses, so a prune or a second writer cannot leave an
  approved nonce pointing at a stale or missing plan. Plan pruning skips a plan
  while its approval claim is held.
- History snapshots keep the newest requested window, and sync publishes a
  report only when its snapshot was stored. An overlapping older sync can no
  longer shrink the stored history or attach a stale report to it.

## 0.2.0 (2026-10-21)

### Added

- Display languages: English, Korean, Simplified Chinese, Hindi, Spanish, and
  French. Every dictionary is complete, and a missing key fails the type check.
  Regional tags resolve by language; unsupported tags fall back to English.
- Locale selection for the CLI and the DSH host: an explicit `--lang`, then the
  DSH locale preference, then `LC_ALL`/`LC_MESSAGES`/`LANG`, then English.
- `Finding.message` (optional `titleKey`, `textKey`, `params`) so a stored
  English finding can be rendered in another language without changing its
  identity. The field is a tracked contract extension outside digests.
- `ci-diet diagnose` reports job-name attribution, matrix legs, unresolved
  definitions, and every incomplete coverage axis from the latest stored
  history. `--require-complete` exits `3`; the command is offline and read-only.
- Advisory cache hygiene hints for dependency installs without a cache and
  literal cache keys that cannot follow a lockfile. They never become findings
  or patches because the frozen contract has no cache rule id.
- Billing estimate configuration (`billing.includedMinutes` and
  `billing.accountMinutesUsed`, or the matching `sync` flags).
  `estimatedMarginalUsd` now prices only minutes already above the account
  allowance and stays `unknown` when the SKU is unknown.
- Storage quota enforcement: writes that would cross `storage.storeMaxBytes` fail
  before any file is created, warnings appear near `warningPercent`, the cache is
  capped by `cacheMaxBytes`, and applied backups are deleted only after
  `prune --applied-backups` lists them and the exact listing token is confirmed.
- Coverage reasons for every collection page cap: workflow discovery, job pages
  per attempt, pull-request file pages, and artifact pages are reported instead
  of silently truncating.
- A recorded `REVERTING` journal state, so a revert that restores bytes but
  cannot finish its record converges on retry instead of looking applied.

### Changed

- The HTML report, CLI finding lines, and DSH tool descriptions, parameter
  descriptions, and render text are localized; the HTML report sets its `lang`
  attribute. Rule ids, error codes, enum values, paths, hashes, and numbers stay
  untranslated.
- GitHub transport honors `Retry-After`, retries network failures and request
  timeouts, and uses the configured `requestTimeoutMs` instead of a hard-coded
  20 s timeout.
- CD005 keeps an existing timeout that is at or below the recommendation,
  reports a reduction for a larger literal, and reads the job definition whose
  hash matches the cohort instead of the current working tree.
- CD008 treats `retention-days: 0` as the repository default, and its retention
  edit aligns with the step mapping indentation for both `uses`-first and
  `name`-first step layouts.
- Matrix replay keeps every leg of a single-job matrix, and coverage composition
  fails closed on an unmapped rule, axis, or status cell.
- Apply saves `APPLYING` before replacing and consumes the approval nonce only
  after a confirmed replacement; revert saves `REVERTING` before restoring. A
  failed replacement leaves the change retryable, and an expired or
  subject-mismatched approval is refused.
- The writer lease records the owner process id: a stale lease is taken over only
  after that process is gone, and a live owner is never moved out of the lease
  path. Release never moves a lease owned by another writer.
- CLI expiry failures exit `3`, `--minutes` accepts `1..360` to match the timeout
  edit, and `apply`/`revert` finish their journal before a SIGINT exit.
- Packaging builds `dist` in `prepack`, the test runner fails on zero collected
  tests, CI provisions the Node floor, and the contracts check validates the
  design-pack lock instead of approving itself.
- `ci-diet --version`, report `engineVersion`, and plan `engineVersion` report
  `0.2.0`.

### Fixed

- Reports resolve the binding for the current workspace, compare timestamps
  chronologically, and reject corrupt stored documents instead of trusting them.
- Stored approvals and patch metadata are validated before use, and a workflow
  path that resolves outside the workspace is refused.
- A committed apply, revert, or approval keeps its result when summary event
  logging fails.
- Release artifacts include `dist` in a clean checkout, and the release tag check
  rejects a tag that does not match `package.json`.

## 0.1.1 (2026-10-21)

### Added

- Release workflow: pushing a `v*` tag runs the CI checks in
  `.github/workflows/publish.yml`, verifies the tag against `package.json`,
  refuses to overwrite an already published version, and publishes with npm
  trusted publishing (GitHub OIDC) and provenance. No npm token is used.

### Changed

- The README, Korean mirror, and specification describe the published package
  and the tag-driven release process.
- `ci-diet --version` and report `engineVersion` now track the package version.

## 0.1.0 (2026-10-21)

### Added

- Frozen contracts imported from design pack v0.2.1, with Ajv validation and a
  deterministic TypeScript mirror (`scripts/gen-types.mjs --check`).
- YAML workflow parser with unsupported-node detection and job key recovery.
- Rules CD001, CD002, CD003, CD004, CD005, and CD008 with coverage composition.
- Cost model: per-job rounding, interval unions, pricing snapshot verification.
- Read-only GitHub transport restricted to an endpoint allowlist, with request
  budgets, retries, and ETag caching.
- Patch engine: byte-range edits, plan lifecycle, attestation nonces, durable
  backups, apply, and revert.
- Plan eligibility gate shared by the CLI and the DSH tool: a finding must be
  patch-eligible, coverage must allow a write, and the rule's policy snapshot
  must be fresh. Refusals return the remaining reason codes.
- Attestation claims for CD001 (`ci-only`, `replace-safe`) and CD008 (artifact
  purpose, consumer minimum days), passed with `--claims` and stored before a
  plan is built.
- CLI commands `scan`, `sync`, `plan`, `approve`, `apply`, `revert`,
  `changes`, `plans`, `report`, and `prune`.
- Self-contained HTML report with inline CSS, escaped text, and no external
  references; text and JSON formats share the same stored record.
- Sync progress line on interactive terminals, and coverage that records the
  negotiated GitHub API version and the `gh --version` used for an observed
  report.
- DSH bundle plugin with `ci_diet_scan`, `ci_diet_sync`, `ci_diet_report`,
  and `ci_diet_plan`.
- English and Korean message catalogs; Simplified Chinese is a slot.

### Fixed

- The semantic guard now parses the whole YAML tree and rejects any path outside
  the declared edits, not only a hand-picked list of keys. Adding
  `permissions.contents`, changing a step `env` value, or attaching
  `environment` to a job fails the plan even when the digest still matches.
- A plan refuses a finding whose `workflowHash` no longer matches the file.
  Editing a workflow after a report now requires a fresh `sync` instead of
  producing a plan from stale evidence.
- A plan must target the job and step the finding measured, and the requested
  value must come from the collected evidence: CD005 minutes must be one of the
  cohort recommendations for that job, and CD008 must name an actual
  `actions/upload-artifact` step. The CLI and `ci_diet_plan` share this check.
- Dependency hashes are filled from the local scripts, composite actions, and
  files the edited workflow references, so changing one after approval fails
  apply with `DEPENDENCY_HASH_MISMATCH`. The scan resolves interpreter
  arguments such as `node build.js`, honors step and job
  `working-directory`, hashes a local action directory as a whole, and reports
  references it cannot resolve as `UNRESOLVED_DEPENDENCY:<path>` blockers.
  Boolean interpreter flags such as `--enable-source-maps` no longer consume
  the script path, and flags that take a value (`--require`, `--loader`,
  `--import`, `--env-file`) hash that value when it names a repository file. A
  local action that hits the 500-file limit or contains an unreadable file or
  directory now reports an unresolved entry instead of looking complete.
- The semantic guard now reports added or removed empty mappings and sequences
  plus parent node type changes, so deleting `permissions: {}` or replacing
  `steps` with `null` can no longer ride along with a plan.
- CI now builds and runs the packaged entry point (`smoke:node`) in addition to
  typecheck, lint, and the test suites.
- The semantic guard also compares every step key, including `env`, `if`, and
  each `with` entry. A digest-consistent payload that drifted outside its rule
  can no longer be applied.
- A plan resolves the binding for the current workspace root before choosing a
  report, so a second repository in the same store never supplies evidence.
- Policy freshness is checked per rule: an unrelated stale snapshot no longer
  blocks a timeout plan.
- Apply holds a writer lease; a concurrent apply fails with `WRITE_CONFLICT`
  before touching the target.

### Known gaps

- The DSH Web client screens are not implemented yet; the HTML report covers
  reading and sharing a report until the client contribution format settles
  (see ADR-16).
- The package is not published to npm.
- CD003 and CD005 are disabled by default pending real-history measurement.

- CD006 can propose an explicit Bun dependency cache with runtime-version/lockfile keys, canonical insertion checks and approval-bound dependency hashes.
