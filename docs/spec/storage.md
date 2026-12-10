# Storage, configuration, and errors

## Where state lives

CI Diet does not assume a per-plugin data directory service exists; the
installed DSH exposes none. Both entry points default to the same user-level
root: `%LOCALAPPDATA%\CI-Diet\profiles\default` on Windows and
`~/.local/state/ci-diet/profiles/default` elsewhere. The DSH plugin config
`stateDir` and the CLI flag `--state-dir` override it, and an explicit value is
the only way to point the CLI at a store the plugin created under a different
root. A browser-supplied name or the literal `web` never merges several hosts
into one store.

| Path | Content |
| --- | --- |
| `bindings/` | Immutable identity and allowed scope per Binding |
| `attestations/` | Human premise revisions and revocations |
| `snapshots/` | Workflow source and normalized collected data |
| `reports/` | Self-contained analysis reports |
| `billing/` | Immutable offline usage reconciliations and source digests |
| `index/` | Rebuildable workspace and report lookups |
| `plans/` | Immutable patch plans, plan status, and finding origins for linked changes |
| `reviews/` | Local finding decisions and optional suppressions per binding |
| `portfolio/` | Collection profiles, window progress, and exact snapshot references |
| `changes/` | Transaction manifests and before/after backups |
| `events/` | Local evaluation and usage summaries |
| `cache/` | Re-fetchable responses and ETags |

Continuing a DSH store from the CLI requires an explicit `--state-dir` and a
verified Binding. Only host configuration or a human CLI can override the root;
model tool input never carries it. First use displays the actual path, account,
and write status.

Every report and plan belongs to a Binding, and a Binding records the workspace
realpath it was created for. A plan never falls back to "the newest report in
the store": it resolves the binding for the current root, then the latest report
for that binding only. If another repository has a report and this one does not,
the command stops and asks for `sync` instead of planning against foreign
evidence.

Only one writer may hold a file transaction at a time. Apply and revert hold a
directory lease under the store's `locks/` directory, and a short-lived claim
serializes every mutation of that lease path. A second concurrent apply, or a
foreign lock left by another process, fails with `WRITE_CONFLICT` before any byte
is written. Plan and approval records use their own per-record claim instead of
the writer lease.
An ownerless stale lock is removed only by an atomic empty-directory removal.
If a creator publishes its owner token after inspection, cleanup leaves it
intact and the contender refuses or waits. Failed owner-file creation uses the
same empty-only cleanup; it never recursively deletes an unverified lock.

The store belongs to one user. On POSIX the store root and every managed
directory are `0700`, and every file, including temp files and backups, is
`0600`; the modes are set explicitly rather than inherited from the umask, and
an existing directory or record with wider modes is tightened on the next open
or write. Windows ACLs and inheritance are confirmed in the Windows spike, and
POSIX modes are skipped there. No strong isolation between plugins of the same OS account and no
encrypted-at-rest storage is claimed. A synced shared folder is never selected
as the default backup location. Relative paths, junctions, and symlinks that
escape the configured root are rejected.

Finding decisions and their optional suppressions are committed together in the
binding's review ledger under the store write lock. They use the
`FindingEvaluation` and `Suppression` contracts. The latest decision for the
exact fingerprint controls visibility until expiry and only while the checkout
bytes match. Review records count against the store quota and age-based report
and plan cleanup leaves them available for history. A linked applied change
retains its display-only finding origin when its preview is pruned. Measurement
links follow the existing cache lifetime. Approval uses its own attestation and
nonce records.

## KV versus files

`ctx.storage` is a backend and form hub. Unverified methods such as
`ctx.storage.get()` are not invented. The adapter uses confirmed domain forms and
`ctx.storageDomain`-style APIs; exact signatures and backend choice are pinned by
the installed combination in the A1 spike.

KV may hold small configuration, rebuildable indexes, and progress summaries.
The product-level cap for one record is 16 KiB of UTF-8 JSON; this is not a DSH
guarantee. If the backend is smaller or the service is absent, the file adapter
is used and a failed KV mirror is reported. Workflow source, before/after
backups, attestations, and transaction records live in the file store from the
start. KV write success never decides recoverability.

## Size and retention

CLI and DSH history snapshots record the request ledger and collection scope
for multi-repository reports. Legacy snapshots can be read with unavailable
request and collection limits. The portfolio reads retained generations by
their exact creation-time window. An explicit backfill publishes the complete
generation without replacing a newer current pointer. Retained generations
follow the existing report retention policy.

History snapshots with repeated workflow definitions use `storageVersion: 2`:
`definitions` contains each distinct parsed value once, and each run's
`definition` is its zero-based table index or `null` when unresolved. Equality
includes the full parsed value, so matching source hashes cannot merge different
paths or parser metadata. Readers restore the runtime objects before analysis,
reject unknown versions and invalid references as store corruption, and continue
to read older snapshots with inline definitions. Snapshots without repeated
definitions retain the inline format. This reduces stored bytes and parsing work
for repeated definitions; comparing separately parsed definitions still requires
linear work in their serialized size. Older CI Diet versions cannot read the
indexed format; keep an upgraded reader when reusing these snapshots.

| Setting | Default | Over-limit handling |
| --- | ---: | --- |
| Whole store | 256 MiB | Warn at 80%; block writes that exceed remaining space |
| One workflow input | 512 KiB | Mark over the analysis limit; no apply |
| Cache | 64 MiB, 30 days | Only rebuildable cache may be pruned |
| Report | 90 days | Data referenced by recovery records is excluded |
| Unapplied plan | 7 days | Expired plans cannot apply and are cleanup candidates |
| Applied backup | No automatic TTL | Deleted only after a human confirms revert is impossible; `ci-diet prune --applied-backups` lists targets and a deletion token, and `--confirm <token>` deletes exactly that listing; at quota, block new applies; silent deletion forbidden |
| KV mirror record | 16 KiB | Fall back to the file adapter; no silent truncation |

An apply reserves space for before, after, manifest, and target temp file. The
store quota and the target volume's free space are separate checks: a write can
fail below quota when the OS disk is full, and the project stays untouched. A
quota reservation does not replace a durable write. A write that would exceed
the store quota fails with `STORAGE_QUOTA_EXCEEDED` before any file is created,
so a refused backup or record leaves no partial directory behind. Quota
admission re-reads usage after taking the store write lock; the cached usage
used for display is never trusted for admission. Automatic cache or report
cleanup never reclaims space by deleting recovery backups; only an explicit
`--applied-backups --confirm` procedure deletes a backup, after the listing
shows the targets and confirms that revert will be lost.

Cache cleanup ignores symbolic links and Windows junctions. A linked `cache/`
root is not enumerated, linked entries are not cleanup targets, and recursive
cache/backup byte accounting does not follow links. External target bytes never
contribute to cache capacity or the reported freed bytes.

A sync publishes its binding, history window, and report as one generation: the
three files are written into `snapshots/generations/<binding>/<generation>` and
the last step switches `snapshots/current/<binding>.json`. If writing any of
them fails, the generation is removed and the previous pointer still names a
complete snapshot. Readers resolve the pointer first, retry once if a
concurrent save removed that generation, and fall back to the legacy
`bindings/`, `snapshots/history/`, and `reports/` records for stores written by
an older version.

The sync checkpoint under `cache/` is scoped to the checkout root and requested
repository. A current repository read must match the stored numeric ID. Each
sync relists runs in the requested window. Complete terminal job attempts and
immutable contents and parent records can then be reused. Missing or unstable
job pages, active attempts, and mutable policy reads are collected again. The
checkpoint is merged under the store write lock and bounded by cache retention,
the configured size limits, and a per-record cap of 16 MiB. A missing or damaged
checkpoint is treated as a cache miss.

A portfolio collection records a profile, frozen window, repository status,
and exact generation references. Its ID binds the collection settings and
window, and a per-collection claim prevents concurrent resumes. Snapshots land
before the status update. A deterministic generation ID lets a resume recover
a complete snapshot after an interruption between those writes. Collection
journals count against the store quota. Referenced generations follow normal
history retention, and an expired generation appears as unavailable on replay.

A resumable portfolio may keep a verified complete discovery inventory for a
fixed window when all listed runs are terminal. Other history syncs re-list
runs as usual. Reopening any report or portfolio collection is offline.

The collector saves completed entries after collection stages and on normal
cancellation or deadline. Checkpoint entries are never served as reports or
used directly to approve edits. The current snapshot changes only after the
collection has produced a report with explicit coverage and a committed
generation. New history runs store their definition verification method and
commit refs. Older reports remain readable and a fresh sync supplies proof for
new history-based concurrency and timeout drafts. Repository-local calls
add their verified child definitions to the root's existing storage record.
Sync and change measurement obtain each child at the immutable refs used for
the caller. When a pull request requires agreement across two parent refs,
the child's bytes must also agree. A failed child read records the path in
definition coverage and preserves the root definition. Previously stored
definitions without child evidence remain readable.

A retained generation keeps its report addressable by ID until cleanup removes
it. The current report view uses the workspace binding and current snapshot
pointer. It validates the report against the pointer and reads the report
without loading the history payload. Planning, approval, and recovery still
use the canonical evidence and journal records.

The workspace catalog and each binding's retained-window catalog are small
lookups under `index/`. The window catalog records report IDs, exact windows,
and completeness. The canonical records remain in `bindings/`, `reports/`,
and `snapshots/`. A missing, invalid, or stale catalog can be rebuilt by
scanning those records. Read-only views keep rebuilt catalogs in memory;
a later binding or snapshot write can repopulate them on disk. ID lookups
validate the target report and fall back to scanning if there is no usable
index entry. Target report corruption remains an error. Catalogs release
their disk space when a canonical write needs room under the store quota.

`prune` holds the store write lock while removing reports and applies
`reportDays` to each generation report and deletes the whole generation as one
unit; when the removed generation is current, its pointer is removed too. Before
deleting, the generation's binding is kept as `bindings/<binding>.json` when no
binding record exists, because revert and recovery need the workspace root
regardless of how long reports are retained. An existing binding must pass
schema validation and match the generation's repository and workspace identity
before it counts as a preserved recovery record. If either record is corrupt,
unreadable, or conflicting, cleanup skips that generation and leaves both the
records and current pointer for operator review; it never overwrites the bad
record automatically. Generation cleanup uses age. A sync keeps earlier
generations until that retention period expires.

## Billing reconciliation records

`billing/<reconciliation-id>.json` holds the declared billing scope, the
original CSV's SHA-256 digest, grouped amounts and exclusion reasons, and the
model report and pricing snapshot identifiers when available. It uses the
same atomic writer and store quota as the report store. The result ID derives
from its content, so repeating an import with the same input and model
evidence reuses one file. Separate reconciliations keep separate scopes and
totals. Report retention leaves them readable after the model snapshot expires.
The source CSV stays at the user-supplied location. Usernames, user IDs, and
cost-center labels are omitted from the stored result.

## Configuration

`examples/default-config.json` is the authority for exact defaults. Network access
is off until the first connection approval, and local apply is off by default.
Default history is `lookbackDays=7`, `maxRuns=100`, `maxRequests=400`, and
`concurrentRequests=4`. Extending to 14 days and 200 runs keeps the request
budget independent; it is not silently increased.

Each sync fixes an inclusive run-creation window from `requestedFrom` through
`requestedTo` and sends both bounds in GitHub's `created` filter on every page.
Runs created after that end time belong to the next sync, so they cannot consume
this window's `maxRuns` slots or its job/definition request budget. This bounds
run selection by creation time; job status and duration updates remain live.

Run-list completeness also checks the largest valid `total_count` reported
across its pages against the unique runs collected. A missing next-page link
does not prove completeness: when a shortfall has no existing limit, pagination,
or request-error explanation, history becomes `partial` with
`RUN_COLLECTION_INCOMPLETE`. Collected runs remain available, and the check adds
no API requests. A later page reporting a lower total cannot erase an earlier
shortfall; totals that are absent or invalid are not used as completeness proof.

Job lists apply the same maximum-total check independently for each run attempt.
A terminal page with fewer unique jobs than reported marks history `partial`
with `JOB_COLLECTION_INCOMPLETE` and a resumable `jobs` missing scope containing
the run ID and attempt. Existing request-error, page-limit, and pagination-change
reasons remain distinct. Collected jobs are preserved for review, while CD005
findings backed by incomplete history remain review-only. This check makes no
additional API requests.

`concurrentRequests` is the maximum number of GitHub requests in flight at once;
it bounds the parallel jobs, workflow-definition, and pull-request reads without
changing the sequential discovery and policy stages. `maxRequests` caps the total
dispatches for one sync even when the per-family quota sum is larger: once the cap
is reached, remaining reads are recorded as missing scopes instead of being
attempted. Concurrency never affects output order; runs, jobs, definitions, and
pull files are merged in repository order, so the report is deterministic no
matter which response arrived first. Requests are not batched through GraphQL.

## Error and exit codes

| Error | User meaning | CLI exit |
| --- | --- | ---: |
| `AUTH_REQUIRED` | `gh` credentials are missing or rejected | 3 |
| `BUDGET_EXHAUSTED` | The local request budget ran out before a required call | 3 |
| `PERMISSION_DENIED` / `RATE_LIMITED` / `NOT_FOUND` / `NETWORK_ERROR` / `GH_NOT_INSTALLED` / `INVALID_ENDPOINT` | Collection could not start; a failure during collection is recorded as a missing scope instead and keeps the partial report | 1 |
| `SCHEMA_INVALID` | A stored or produced record violates the frozen contract | 2 |
| `PLAN_EXPIRED` / `POLICY_STALE` | The plan basis aged out | 3 |
| `ATTESTATION_MISSING` / `ATTESTATION_EXPIRED` / `ATTESTATION_REVOKED` / `ATTESTATION_HASH_MISMATCH` / `ATTESTATION_SCOPE_INSUFFICIENT` | The premise is missing or does not cover the current bytes | 3 |
| `DEPENDENCY_HASH_MISMATCH` / `SOURCE_HASH_MISMATCH` / `BLOCKERS_PRESENT` / `COVERAGE_INSUFFICIENT_FOR_WRITE` | An apply invariant failed | 3 |
| `NONCE_INVALID` | The approval challenge is absent, already consumed, or the plan was never approved | 5 |
| `BACKUP_UNAVAILABLE` | The backup could not be stored; nothing was applied | 6 |
| `STORAGE_QUOTA_EXCEEDED` | The local state store is full; prune expired data or remove confirmed backups | 7 |
| `CURRENT_BYTES_CHANGED` | Revert refused because the file no longer equals the applied result | 3 |
| `BACKUP_HASH_MISMATCH` / `RESTORE_HASH_MISMATCH` / `RECOVERY_REQUIRED` | The journal and the bytes on disk need human review | 4 |
| `WRITE_CONFLICT` | The path escapes the workspace, is a symlink, or the replacement failed | 3 |
| `UNKNOWN_COMMAND` / `UNKNOWN_FLAG` / `MISSING_VALUE` / `INVALID_VALUE` / `UNKNOWN_RULE` | Usage error | 1 |

Exit 0 means the command completed; it does not mean no findings. A run that
stops early because the window was truncated or a dimension is missing still
exits 0 and records the cause in coverage: a successful partial analysis must
include completeness and a cause in its JSON. Only `--require-complete` turns an
incomplete collection into exit 3. Cancellation is 130, and if a file
replacement already started, the actual transaction state is recorded in the
receipt first. `AppliedChange` records `planId`, `planDigest`, the before and
after hashes and byte counts, and the approval reference, so a revert can be
matched to the exact bytes it must restore. The reason codes here, the apply
invariant table in `patch-model.md`, and `ApplyReasonCode` in
`src/core/patch/verify.ts` are maintained together.

Synthetic records (`provenance=synthetic`) are rejected by every production
writer: they can never become an Attestation, plan, or apply source.
