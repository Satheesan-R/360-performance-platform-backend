# Backend Stage 15 - Authorized progress reports

Implemented in the existing Goal module. No new models, collections, migrations, frontend changes, shared authentication/RBAC changes, Review writes or performance ratings.

## Endpoints and contract

| Method | Path relative to /api/goals | Response |
|---|---|---|
| GET | /progress-reports | {success:true,data:Report} |
| GET | /progress-reports/export | UTF-8 CSV attachment goal-progress-report.csv |

The exact DTOs and future handoff boundary are in `src/modules/goals/contracts/reports.d.ts`.

Only `planId`, `scope`, `status`, `departmentId`, `teamId`, and `search` are accepted. Empty IDs mean no filter; populated IDs must be ObjectId hex strings. Scope: all/organization/department/team/individual. Status: all/draft/active/completed/cancelled. Search is literal, case-insensitive title or already-authorized owner-name matching, at most 160 characters. All filters are conjunctive and are applied after row/field authorization.

Report fields: asOf, normalized query, authorized pre-filter options, summary, four scope groups, separate department/team groups, safe rows, canExport. Authorized empty Plans remain valid filter options. Unit options contain only authorized labels actually represented by stored Goal context in the pre-filter dataset.

Errors: 400 INVALID_FILTER, 401 UNAUTHENTICATED, 403 FORBIDDEN, identical 404 UNAVAILABLE for unknown/inaccessible filter IDs, 409 INCOMPLETE for volume/response limits, 500 INVALID_DATA for inconsistent source mappings, and 503 READ_CONTEXT_UNAVAILABLE if snapshot reads cannot be supported. Unexpected server details are not returned. Every report endpoint response, including authentication failures, uses Cache-Control: private, no-store.

## Identity, dataset and field authorization

The trusted adapters reload persisted active User and distinct Employee identities, unique/reverse-compatible mappings, active singleton company, actual reporting/unit relationships and authorized Plans. JWT role claims and client identities/predicates are not authorization inputs. Null-organization and foreign-organization Employees cannot establish access.

The repository reuses readaccess.authorizedGoalStages, including its organization-scoped owner join before counts/limits, and the existing Goal listing visibility predicate. Navigation flags use the existing Goal-specific detail/history visibility policy. Internal Mongoose/source objects are never returned.

Explicit unit-label grants are independent from Goal visibility. Only same-organization permitted Department/Team labels are projected. Basic readers use their actual visible/current/managed units; company administrators retain their existing validated company-wide visibility. Rows are grouped only by stored immutable Goal.departmentId and Goal.teamId. Current owner membership and a Team's current parent department never fill or replace historical grouping. Missing/restricted context is null and grouped as Unassigned / unavailable. Labels are current authorized labels for those stored IDs, not fabricated historical names.

## Progress and reporting mathematics

Report channels consume stored Goal reportedProgress and verifiedProgress only when existing read-side source validation proves them. The module does not invoke recalculateAfterMutation, update projections, derive legacy Goal percentages from currentValue, reweight children in reporting, or substitute report means for authoritative Goal progress. Missing, stale or unsupported caches remain null. Supported zero-progress drafts require known initial metadata and absence of check-ins.

The existing Stage 12 read-side validator may validate its graph internally; reports only consume a stored channel when it matches that trusted projection. No authoritative calculation engine is replaced or persisted by reporting.

- Lifecycle counts include all matching Goals.
- Eligible progress cohort: active plus completed.
- Each channel independently excludes unavailable values and retains confirmed zero; return average, available and eligible.
- Empty channel averages are null. Completion rate is completed/(active+completed)*100, or null with no eligible Goals.
- Completed means Goal.status, never a percentage threshold.
- verificationIncomplete comes from matching trusted provenance. Missing flags stay null; equality of progress channels does not establish completeness.
- Each Goal appears once in each grouping dimension. Department and Team totals overlap and must not be added together.
- Mixed-scope means can contain aligned parents and children. They describe Goal rows, not unique work, hierarchy aggregation or individual performance.

An existing authoritative verified zero is retained even if verification is incomplete; it is not a fabricated accepted measurement or achievement certification. Legacy completed lifecycle is counted without claiming independent completion proof.

## Export permission and CSV

The approved explicit Goal-module export policy requires a persisted active HR/admin account, valid unique company Employee identity, active organization and authorized report access. Other authorized readers/managers receive canExport:false and export returns 403. Read visibility alone does not authorize export. No global permission schema was changed.

Export establishes a fresh read snapshot and repeats authorization; it does not reuse the displayed Report or trust a posted capability. All matching authorized rows are exported. Changes since the displayed report can therefore appear in the CSV; exact stored-snapshot export is outside Stage 15.

CSV uses a UTF-8 BOM, CRLF, quoting for every cell, doubled quotes, and neutralization of formula prefixes after whitespace, control and format characters. Columns: report timestamp, Plan, Goal, scope, owner, permitted Department/Team, lifecycle, reported/verified progress and verification completeness. No Goal/Employee/User source IDs, evidence, comments, approval/completion proofs, audit contents or ratings are exported. The fixed filename avoids filename/header injection.

Each data row includes the fresh report asOf. X-Report-As-Of also carries it for empty exports, which contain only CSV headers. Responses include attachment Content-Disposition, text/csv; charset=utf-8, nosniff and private/no-store.

No approved general export-audit sink exists in this repository. Stage 14 history records Goal business events and has no export event type. Stage 15 does not write Goal history, create an audit collection, log CSV contents, or claim export-audit integration. Connecting an approved audit interface remains a separate dependency.

## Consistent reads and scale

Identity, policies, Plans, unit labels, source projection validation, options, rows and all statistics share one MongoDB snapshot session via the existing alignment.repository.withReadContext helper. asOf is UTC server time captured when starting that read. Queries within a transaction are sequential.

The full authorized pre-filter population is bounded at 2000 Goals, using a 2001 sentinel. A narrower filter does not hide an incomplete population. Oversized data is rejected before any partial rows/counts are returned. JSON and CSV each have an explicit 8 MiB capacity guard; no partial success is sent.

A future production-scale extension should apply trusted authorization/field availability in database aggregation, use facets for complete-population summaries/options, and expose snapshot-consistent paginated rows and authorized streaming export. That would require a separately approved contract change; Stage 15 keeps the supplied complete-dataset API. Existing Stage 12 graph/history validation limits can make progress unavailable without hiding authorized Goal rows.

## FR-14 Performance Review handoff

VerifiedAchievementSnapshot is a deeply read-only TypeScript contract only, not a report DTO or runtime publisher/consumer. Existing draft Review Cycles, template snapshots and framework scoring remain unchanged.

A future separately approved integration must validate the specific Employee, tenant, period/cycle and authorized consumer, capture exact approved Goal/configuration versions, accepted measurements and verification decision hashes, check-in/verifier/decision provenance, applicable completion proof and authorized evidence references. The contract includes these provenance references explicitly. Goal.version is the existing material definition/configuration version; no independent configuration counter is invented.

Shared organization/department/team scope is typed as shared_accountability, not individual contribution. No legacy approval, verification or completion proof may be manufactured. Actual immutable persistence, publication and review-period linkage still require implementation and approval; TypeScript readonly alone does not provide database immutability. There are no publication endpoints or review/rating writes in Stage 15.

## Test infrastructure and reproduction

New suites: `test/reports.test.js`, `test/reports.integration.test.js`, `test/reports.authorization.integration.test.js`.

New integration variables: GOALS_REPORTS_TEST_URI and GOALS_REPORTS_AUTH_TEST_URI, each a distinct empty database on an authenticated replica set using a temporary fixture operator. These suites reuse the existing history fixture, so test database names must match stage14_[a-z_]+_test (for example stage14_reports_http_test). This fixture naming constraint does not change application database names.

Setup generates approval, activation, accepted/pending check-in, completion and history sources through the actual existing workflows using the authenticated restricted writer fixture. Before report testing, it reconnects the application's MongoDB connection as a dedicated user with only the built-in database read role. The operator is used only for setup, deliberate concurrent fixture mutations, restoration and cleanup.

Production report identity, Goal/field/unit authorization, projection validation and DB permissions are not mocked. Native writes to Goal and Review collections are denied. One HTTP test instruments the query boundary to commit concurrent operator fixture changes between policy and Goal reads, then verifies snapshot consistency. Other checks compare every application collection and monitor driver commands to prove report/export reads do not mutate business, history or review/rating state.

Existing regression fixture conventions remain unchanged. Use the existing explicit preload for Stage 08 fixture storage setup:
`node --require ./test/fixtures/history-test-context.js --test --test-concurrency=1`.
Older operator-account regression fixtures mock only history storage privilege checking; Stage 14 privilege suites and new Stage 15 read-only enforcement suites use real authenticated database permissions.

Stop after Backend Stage 15. No live frontend/backend integration or subsequent stage is included.

## Actual implementation verification - 2026-12-11

Final complete backend run: **867 passed, 0 failed, 0 skipped**. This includes the existing Stages 01-14 and other backend regressions, **48** new report domain/policy tests, **19** real HTTP report/export tests, and **5** real database authorization checks (Node includes their parent cases in those totals). The supplied isolated reference suite passed **23/23** separately and is not counted as application integration evidence.

New production report adapters were exercised without authorization/progress mocks against an authenticated MongoDB replica set. Sources were created through existing business workflows, then the application connection was switched to database read-only privileges. Native Goal/Review writes were denied. Tests proved permission revocation, null versus zero, independent channels, historical grouping, private field exclusion, literal filters, fresh CSV export, formula protection, snapshot consistency during concurrent fixture writes, complete 2000-row behavior, explicit volume/byte-limit rejection and unchanged application/history/review state.

All **10 changed JavaScript files** passed syntax parsing. The TypeScript declaration contract passed actual tsc --noEmit --strict --skipLibCheck checking. git diff --check passed with the repository's normal line-ending settings. The 12 changed paths match the approved plan; prior uncommitted work and frontend files were preserved.

Only isolated temporary test databases/users/roles were used. No application deployment, database migration, new reporting collection, export-audit integration, Review publication or live frontend integration was performed.

### Changed files (12)

- `docs/goals-api.md`
- `src/modules/goals/contracts/reports.d.ts`
- `src/modules/goals/controllers/reports.controller.js`
- `src/modules/goals/routes/overview.routes.js`
- `src/modules/goals/routes/reports.routes.js`
- `src/modules/goals/services/reports-domain.js`
- `src/modules/goals/services/reports.policy.js`
- `src/modules/goals/services/reports.repository.js`
- `src/modules/goals/services/reports.service.js`
- `test/reports.authorization.integration.test.js`
- `test/reports.integration.test.js`
- `test/reports.test.js`

---

# Backend Stage 14: Progress history

Stage 14 adds a Goal-owned, append-only ledger in `goalHistoryEvents`. Existing source collections remain canonical. The application has no public history write API.

## Read API

- `GET /api/goals/progress-history/options` returns all currently authorized Goal choices, including closed/archived Plans.
- `GET /api/goals/objectives/:goalId/progress-history` accepts only `category`, `from`, `to`, `limit` and `cursor`.
- Categories: definition, approval, measurement, verification, aggregation, completion, lifecycle.
- Dates use inclusive UTC `YYYY-MM-DD`; limit is 1-100, default 20.
- Response: `{ success:true, data:{ goal, events, coverage, nextCursor } }`. Coverage is complete, partial or unknown.
- Events expose opaque IDs, occurredAt/type/category, independently authorized actorName, reason, measurement, workflow, aggregation, progress, evidenceLinks, and four nullable business revisions. Restricted values remain null or empty; unavailable progress remains null.
- **Approved contract change:** numeric `beforeSequence`, `snapshotThrough`, public ledger sequence and `nextBeforeSequence` are removed. `cursor`/`nextCursor` are authenticated encrypted tokens. A cursor freezes the private sequence watermark and binds Goal, tenant, User/Employee identity, filters/limit, policy fingerprint and one-hour expiry. New ordinary events are excluded; authorization changes invalidate the cursor (409). Invalid/tampered tokens return 400.
- HTTP responses are private/no-store. Event visibility is in the database predicate before pagination. Source family and source ID are both matched. Identity, Goal/Plan/org access and field grants are recalculated under one MongoDB read snapshot per page.
- UI 14's standalone numeric-cursor prototype requires a separately approved adapter change before live integration. No frontend files or live integration are part of Stage 14.

## Transactional recording

The existing guarded Plan transaction captures canonical source records and authoritative Stage 12 progress before and after work. The writer detects committed source changes once, rather than attaching competing hooks to workflow services and their source repositories. This keeps approval submissions/decisions, check-ins, verification audits, aggregation changes and completion events from being double counted. It also records successful Goal/KR definition changes, activation, supported legacy cancellation, and existing Plan closure/archive fan-out.

Each event has trusted server actor identities, stable source kind/ID/event key, shared operation correlation, event-time payload and a separate per-Goal historySequence. Required ledger writes and counter changes commit or roll back with source mutations and Plan protection. Concurrent actor changes conflict with identity locks. The retained legacy service reloads its existing access policy inside the transaction.

Measurement history retains the submitted raw actual, original pending status, correction sequence and subsequent acceptance/rejection as separate immutable events. Rejection can change effective progress without changing the rejected raw value. Parent events contain only before/after parent progress; actor identity, counters, child measurements, evidence and source IDs are never projected from a parent recalculation event. Public history projection is allowlisted and HTTPS evidence URLs are validated without fetching.

Snapshots are computed by the authoritative engine under that transaction. Unsupported legacy graphs produce unavailable snapshots; cached current percentages are not used to invent historical values. Full source sets are examined without truncation; this adds read cost proportional to Plan source history. Existing engine limits remain explicit prerequisites for supported progress snapshots. Bookkeeping uses timestamps:false and does not change business versions or frozen Goal timestamps.

## Explicit deployment prerequisites

1. Use a transaction-capable MongoDB replica set (or supported sharded deployment); standalone MongoDB is unsupported.
2. Generate a dedicated, stable 32-byte cursor key and provide its 64 hexadecimal characters as `GOAL_HISTORY_CURSOR_KEY`. Keep it in deployment secrets. Rotation invalidates existing cursors and changes opaque display IDs.
3. An authorized operator must explicitly provision the new collection, strict validator and indexes using `require('./src/modules/goals/models/goal-history-event').provisionStorage()` on the operator connection. GET and business requests never provision storage.
4. The application database identity must have only find/insert plus metadata read actions on `goalHistoryEvents`, with **no** update, remove, drop, rename, bypass-validation, role-management or inherited administration rights on that collection. A broad readWrite database role is incompatible. Retain required existing permissions on other collections through explicit resources. This is a deployment database role change, not application/global RBAC.
5. Run `MONGODB_URI=<application-uri> node scripts/verify-goal-history-storage.js` through your deployment secret mechanism. It checks effective authenticated privileges, exact unique indexes and the strict collection validator. Operator/root connections deliberately fail this check.
6. Review and explicitly migrate every historical Goal that will receive writes, including configured ancestors and all Goals affected by Plan closure/archive. New Stage 05/legacy-created Goals initialize history metadata explicitly; schema hydration never adds defaults to older Goals. Uninitialized histories fail business writes closed.

No deployment database, users, roles, secrets or existing records were changed by implementation/testing.

## Legacy migration

`node scripts/migrate-goal-history.js <goalId>` defaults to a read-only snapshot preview. Add `--apply` only after reviewing the manifest using an explicit operator/migration connection with ledger insert permissions and without ledger destructive permissions; operator provision permissions must be separate. Supply `MONGODB_URI` via the deployment environment.

Apply holds the existing Plan serialization lock, freezes the deterministic source manifest, initializes metadata and imports that Goal's events atomically. Event keys are stable; sequence/event-key unique indexes enforce uniqueness. Repeated apply on an initialized Goal is idempotent. Existing unexpected ledger records block initialization for investigation.

Original recorded timestamps and source identities are preserved. Missing Employee identity/name, old KR definition, event-time status or before/after progress remain unavailable. Current Goal lifecycle status, current approval pointers, mutable KR updatedAt and current progress never manufacture old activation, completion, cancellation or Plan transition events. Metadata-only aggregation initialization is not imported as a configuration business change. Known legacy source events yield partial coverage; no trustworthy events yield unknown. Forward events upgrade unknown to partial, never infer complete coverage. Only new fully instrumented Goals start complete.

## Verification

New Stage 14 suites cover unit/domain behavior, actual Express/JWT/Mongoose transactions and authorization, real legacy migration, and actual authenticated MongoDB append-only permissions. Native-driver update/delete/bulk/drop denial is tested separately from Mongoose refusal hooks. Fault injection checks complete business/history/lock rollback.

Older unit suites explicitly mock the history transaction recorder. Older real database regression fixtures use operator connections and explicitly mock only the new history privilege verifier while preserving real business guards/authorization/transactions; these are not evidence of database append-only enforcement. The unchanged Stage 08 suite uses the explicit fixture preload:
`node --require ./test/fixtures/history-test-context.js --test --test-concurrency=1`.
New authenticated Stage 14 suites do not mock storage authorization. They use distinct empty *_test databases and an operator only for fixture provisioning and teardown.

Environment variables for new suites: `GOALS_HISTORY_TEST_URI`, `GOALS_HISTORY_PRIVILEGES_TEST_URI`, `GOALS_HISTORY_MIGRATION_TEST_URI`. Each must point to a separate empty `stage14_*_test` database on an authenticated replica set using a temporary fixture operator. Existing suite variables remain unchanged.

Stage 14 stops here; no Stage 15, frontend changes, external integrations or new lifecycle operations.

## Actual implementation verification - 2026-12-10

Final full backend run: **795 passed, 0 failed, 0 skipped**, including all existing regression suites and new Stage 14 suites. The supplied standalone reference suite passed **26/26** separately; those are isolated reference tests, not application integration evidence. The expanded real HTTP suite also passed **15/15** separately after adding the affected-parent ledger failure scenario. That fault rolls back the child source record, root ledger entry, recursive parent projection, counters and dependency locks together.

The full run used 13 distinct legacy regression replica-set databases and three distinct authenticated Stage 14 databases (HTTP, migration and privilege enforcement). Old operator-account fixtures explicitly mock only history privilege checking; new Stage 14 database access checks are unmocked. Native driver mutation, deletion, bulk mutation and drop attempts were denied by MongoDB. No application database migration/provisioning or deployment was performed.

All 36 changed JavaScript files passed syntax parsing; git diff --check passed. The 37 changed paths below are a subset of the approved file list. Existing uncommitted changes outside this Stage 14 baseline were preserved.

### Changed files (37)

- `docs/goals-api.md`
- `scripts/migrate-goal-history.js`
- `scripts/verify-goal-history-storage.js`
- `src/modules/goals/controllers/history.controller.js`
- `src/modules/goals/models/goal-history-event.js`
- `src/modules/goals/models/goal.js`
- `src/modules/goals/routes/history.routes.js`
- `src/modules/goals/routes/overview.routes.js`
- `src/modules/goals/services/create-objective.guard.js`
- `src/modules/goals/services/create-objective.repository.js`
- `src/modules/goals/services/goalservice.js`
- `src/modules/goals/services/history-context.js`
- `src/modules/goals/services/history-cursor.js`
- `src/modules/goals/services/history-domain.js`
- `src/modules/goals/services/history-writer.js`
- `src/modules/goals/services/history.policy.js`
- `src/modules/goals/services/history.repository.js`
- `src/modules/goals/services/history.service.js`
- `test/aggregation.integration.test.js`
- `test/approval.integration.test.js`
- `test/approval.test.js`
- `test/check-ins.integration.test.js`
- `test/check-ins.test.js`
- `test/completion.integration.test.js`
- `test/completion.test.js`
- `test/create-objective.integration.test.js`
- `test/create-objective.test.js`
- `test/fixtures/history-test-context.js`
- `test/goals.test.js`
- `test/history.integration.test.js`
- `test/history.migration.test.js`
- `test/history.privileges.integration.test.js`
- `test/history.test.js`
- `test/key-results.integration.test.js`
- `test/key-results.test.js`
- `test/verification.integration.test.js`
- `test/verification.test.js`

---

# Backend Stage 13 - Completion requests and independent confirmation

Implemented inside the existing Goal module. No frontend, shared authentication,
RBAC, organizational schema, notification, reopening or final-rating changes.

## Mounted API

Paths relative to the existing `/api/goals` router:

| Method | Path | Success |
| --- | --- | --- |
| GET | /completion-requests | 200 workspace |
| POST | /objectives/:goalId/completion-requests | 201 pending request |
| POST | /objectives/:goalId/completion-requests/:requestId/decision | 200 decision |

All routes authenticate and use private, no-store responses. Goal and request
identifiers use the repository's ObjectIds, serialized as strings; reference UUIDs
were not introduced.

Request body:

```json
{
  "expectedVersion": 3,
  "expectedApprovalRevision": 3,
  "expectedCheckInRevision": 6,
  "expectedCompletionRevision": 0,
  "reason": "All targets independently verified.",
  "confirmed": true
}
```

A decision additionally requires `decision: "confirmed"` or
`decision: "rejected"`. Rejection requires a nonblank reason. All reasons are
limited to 1000 characters. Other fields are forbidden, including client identity,
organization, progress, snapshot, lifecycle, evidence and timestamps.

Results contain requestId, goalStatus, requestStatus and completionRevision.
Pending requests leave lifecycle active. Rejection leaves the Goal active.
Confirmation alone changes active to completed. Neither 100% progress nor an
owner's request automatically completes a Goal.

The complete workspace contains authorized personally owned Goals across all four
scopes, authorized own requests, currently assigned reviews and authorized
history. It returns the proposed checks, measurements, snapshot, current revisions
and readiness capabilities. Current revisions are separate from the original
submitted snapshot version. Proven workflow records use numeric revisions;
unavailable legacy revisions are explicitly null and cannot enable requests.
Legacy lifecycle completed does not imply independent completion.

The combined workspace limit is 2000 Goals/requests; response and historical
proof sizes are also bounded. Oversized data returns an error with no partial
success. Query parameters are rejected. The existing global 20 KB request limit
is unchanged; completion commands are small and do not accept proof payloads.

Errors distinguish invalid input (400), authentication (401), unauthorized review
(403), unavailable Goal/request (404), stale/locked/unmet proof or unresolved work
(409), missing storage/transaction prerequisites or uncertain outcomes (503), and
safe unexpected failures (500). No internal graph or fingerprint is returned.

## Storage and proof

The existing Goal adds explicit optional completionRevision,
currentCompletionRequestId, confirmedCompletionId and completedAt fields. New
Goals initialize 0/null/null/null. Legacy documents receive no hydration defaults.

New module-owned append-only records are:

- GoalCompletionRequest in goalCompletionRequests.
- GoalCompletionDecision in goalCompletionDecisions.
- GoalCompletionEvent in goalCompletionEvents.

No Goal/Plan/KR model or collection was duplicated. Requests store exact
server-built proof, fingerprint, definition/workflow revisions, actual
Employee/User identities, assigned superior, labels, reason and timestamp.
Decisions/events preserve submitted definition version separately from current
decision-time version and revisions, allowing rejection of stale proof without
rewriting the request.

Unique indexes enforce (goalId, completionRevision) for requests/events and
requestId for terminal decisions. The shared Plan lock, current pointer and
conditional Goal update enforce a single pending request. Rejection allows a new
eligible request; historical requests/decisions/events remain immutable.
Completion revisions are validated against the persisted workflow history and
audit sequence.

Canonical proof binds approved hashes/configuration, root and contributor
versions/revisions, explicit child confirmations and selected raw measurements,
verification decision IDs and immutable measurement payload hashes. Child
confirmation provenance is recursively validated. Only the root's own request/
confirmation revision transitions are normalized when comparing its original
proof; contributor changes are never normalized away.

## Independent authorization and evidence

The server resolves persisted User-to-Employee identity, strict organization,
actual Goal access, reporting relationship and unit membership. It does not assume
User IDs equal Employee IDs or trust the role in a token.

Only the accountable owner may request. The eligible recorded superior is
assigned at request time. Decisions require that same assigned Employee to remain
the currently eligible superior with actual access. Employee and User
self-confirmation are prevented. There is no automatic HR fallback or replacement
reviewer.

Current Goal access and existing private measurement permissions independently
control review projection. Inaccessible contributor details and evidence are
redacted. Restricted proof disables confirmation but does not grant new evidence
access; the eligible assigned superior can still reject. Cross-branch evidence
access/delegation beyond existing policy remains a separate dependency.

## Eligibility and approved policy

Own-KR completion requires every contributing KR's raw target to be achieved:
increase actual >= target; decrease actual <= target; milestone actual = 1.
The latest non-rejected measurement by sequence must have a valid independent
acceptance and valid evidence/provenance. A rounded 100% or unverified baseline
cannot establish achievement. Rejected measurements retain history and allow
existing accepted fallback.

All pending verification records on contributing branches, including older
records, must be resolved. Pending approval/conflicting completion work blocks
eligibility; the root's currently reviewed completion request is excluded from
that conflict calculation.

Own mode evaluates own KRs. Children-only needs selected children without own KRs.
Blended needs both branches. Selected children must already be independently
completed with trustworthy recursively achieved proof. Unselected aligned
children do not contribute. Cancelled contributors retain weights and block
completion; no redistribution occurs.

Completion after the check-in window is allowed while the Goal and Plan remain
active. Closed/archived Plans are frozen. Ordinary Plan closure now rejects
pending completion requests, including dangling pending references. There is no
exceptional closure or reopening workflow in Stage 13.

## Transactions, freeze order and legacy bypass prevention

The existing guarded transaction locks the Plan writeVersion and relevant
authorization dependencies, then reloads authorization and proof. Snapshot reads
alone are not treated as serialization.

Requests do not freeze check-ins or verification. New measurements or changed
contributor proof make confirmation stale, even if a displayed percentage stays
100. An authorized superior can reject using current revisions; a new request
requires eligible current proof.

Confirmation recalculates authoritative active Goal and configured ancestor
projections in the same session BEFORE changing lifecycle to completed. Decision,
lifecycle, pointers, completion timestamp/revision and audit event commit
atomically. Existing business, approval and check-in counters retain their
meanings. The Stage 12 completed-ancestor guard remains in force.

Post-completion check-ins, verification, unauthorized definition changes and
reopening remain blocked. The legacy internal direct-completion service now
rejects unversioned records too. Its router remains unmounted; no alternate
completion endpoint was introduced.

A failed request/audit/freeze operation rolls back records, projections, lifecycle,
pointers and authorization guard writes. Unknown write outcomes return uncertainty
without application-level replay.

## Explicit provisioning and migration

Importing the module never connects to a database or provisions collections.
The application database was not migrated or provisioned during implementation.

Review a dry run against an explicit target:

```text
node scripts/migrate-goal-completion.js --uri <explicitMongoUri> --organization <organizationId>
```

After reviewing classifications, an operator can explicitly apply/provision:

```text
node scripts/migrate-goal-completion.js --uri <explicitMongoUri> --organization <organizationId> --apply --provision
```

Only compatible mutable Goals with proven absence of completion history are
initialized under the shared guard. Partial or unsupported metadata is reviewed.
Legacy completed/cancelled records and closed/archived Plans are not silently
upgraded. No completion request, acceptance, confirmation, timestamp or historical
snapshot is invented or rewritten.

The existing mail service has no durable workflow/outbox. No email or notification
was sent or implemented. Durable notifications remain a separate dependency.

## Actual validation

Actual results (2026-12-10):

- Full repository: **747 passed, 0 failed, 0 skipped**, including all **13 real
  Express/JWT/MongoDB integration suites**.
- Existing/new non-integration checks: **512 passed, 0 failed** in the earlier
  focused non-integration run; these checks are included in the full result.
- Supplied standalone completion reference: **30 passed, 0 failed**.
  Those tests use fixtures/mocked persistence and are separate from repository
  production-adapter coverage.
- JavaScript parsing: **206 files passed**.
- Git whitespace/diff validation passed.

Full regression command: `node --test --test-reporter=tap`, with separate explicit
`GOALS_*_TEST_URI` values for OVERVIEW, PLANS, CREATE_PLAN, OBJECTIVES,
CREATE_OBJECTIVE, KEY_RESULTS, ALIGNMENT, MY_GOALS, APPROVAL, CHECK_INS,
VERIFICATION, AGGREGATION and COMPLETION. Each suite used its own initially empty
*_test database on the temporary replica set; no application database was used.

Standalone reference command: `node --test backend/completion.test.js` from the
supplied Stage 13 reference package.

The recursive real integration case independently completes Individual, Team,
Department and Organization Goals in order, validating nested confirmation proof.
Failure-injection logs in test output are intentional rollback assertions.

Real integration tests use distinct initially empty *_test databases on an
isolated MongoDB replica set, actual Express endpoints/JWTs, Mongoose indexes,
repository authorization and transactions. They cover all scopes, all aggregation
modes, recursive independent child proofs, thresholds/fallback, restricted evidence,
revoked reporting authority, stale root/child proof, duplicate requests, competing
decisions, concurrent check-ins/closure, rollback, lost receipts, immutable storage,
explicit migration and legacy bypass prevention.

## Exact Stage 13 changed files

New files (12):

```text
scripts/migrate-goal-completion.js
src/modules/goals/controllers/completion.controller.js
src/modules/goals/models/completion-records.js
src/modules/goals/routes/completion.routes.js
src/modules/goals/services/completion-context.js
src/modules/goals/services/completion-engine.js
src/modules/goals/services/completion.policy.js
src/modules/goals/services/completion.repository.js
src/modules/goals/services/completion.service.js
test/completion.integration.test.js
test/completion.migration.test.js
test/completion.test.js
```

Existing files enhanced (9):

```text
docs/goals-api.md
src/modules/goals/models/goal.js
src/modules/goals/routes/overview.routes.js
src/modules/goals/services/create-objective.repository.js
src/modules/goals/services/goalservice.js
src/modules/goals/services/progress-integration.js
test/create-objective.integration.test.js
test/create-objective.test.js
test/goals.test.js
```

All baseline-hashed files outside this approved change set retain their original
bytes. Stage 12 and earlier documentation follows unchanged.

---

# Backend Stage 12 - Aggregation configuration and recursive progress

Implemented scope: existing Goal module only. Frontend, shared authentication/RBAC,
organizational schemas, Goal completion and final ratings are unchanged by Stage 12.

## Configuration and API

The existing mounted `/api/goals` router now provides:

- `GET /objectives/:goalId/aggregation`
- `PUT /objectives/:goalId/aggregation`

Both return HTTP 200 with `{ success: true, data: ... }` on success and private,
no-store responses. IDs map explicitly between MongoDB ObjectIds and API strings.

PUT accepts exactly:

```json
{
  "configuration": {
    "mode": "blended",
    "ownShareBps": 4000,
    "childShareBps": 6000,
    "children": [
      { "goalId": "<childGoalId>", "weightBps": 10000 }
    ]
  },
  "reason": "Explicit contribution",
  "confirmed": true,
  "expectedVersion": 3,
  "expectedApprovalRevision": 0,
  "expectedCheckInRevision": 0
}
```

The ID above is a placeholder for an actual ObjectId. One basis point is 0.01%;
10000 basis points is 100%. Shares and child weights are safe integers. Own mode
uses 10000/0 with no children; children-only uses 0/10000; blended requires positive
shares totaling 10000. Selected child weights independently total 10000, with no
normalization. Child identity and ordering are canonicalized for no-change checks.

New contributors must be authorized active/completed direct children in the same
organization and Plan, with strictly narrower scope and actual unit membership.
Skipped levels are supported. Individual Goals remain own-KR only. Cancelled
contributors may retain their existing weight or be removed through an eligible
new definition; their weights cannot be silently changed or redistributed.

The view returns authorized child options, exact current configuration, own and
effective progress, current revisions, capability and blockers. Hidden selected
contributors cause a closed response without their IDs/titles. Internal graph
records, private check-in notes and evidence are never included in this DTO.

Errors distinguish invalid input/no change (400), unauthenticated (401),
unauthorized (403), unavailable (404), stale/locked/incomplete context (409),
storage/transaction prerequisites or uncertain outcome (503), and unexpected
failure (500). The existing application-wide 20 KB JSON body limit remains;
larger configuration requests receive explicit HTTP 413 with no truncation/write.
Changing that global limit was outside the approved Stage 12 file scope.

## Definitions, snapshots and audit

The existing Goal schema has optional `aggregationConfig` and
`verificationIncomplete` fields, with no hydration defaults for historical data.
New Goals explicitly initialize own-KR configuration. No duplicate Goal model,
collection or store was introduced.

Configuration changes require an authorized draft, an editable Plan, exact
business/approval/check-in revisions, complete trusted context, no measurements,
and no pending/approved definition. A successful change increments business
version, resets approval/pointers, and atomically appends an immutable
`GoalAggregationChange` record to `goalAggregationChanges`. The unique index is
`{ goalId: 1, toVersion: 1 }`. No existing audit model could represent these events
without violating its required approval/verification associations.

New explicit configurations use immutable Stage 09 snapshot version 2. Hashes
cover exact mode, child IDs, weights, shares and KR definitions. Historical V1
snapshots and hashes are unchanged and remain valid only for compatible own-KR
semantics. Children-only submission/activation does not require own KRs. Existing
owner submission and independent assigned-reviewer policies remain in force.

Approved/active configuration editing stays blocked. An active material-revision
workflow and versioned measurement-continuity policy require separate approval.
Stage 12 does not cancel/recreate Goals to bypass that dependency.

## Authoritative progress and transactions

Own progress comes from full validated KR histories and independent decision
provenance. Reported measurements use the latest non-rejected sequence; verified
measurements use the latest accepted sequence, regardless of decision time. The
own arithmetic mean never reads an existing blended Goal aggregate.

Authoritative weighted calculations retain full precision. Positive unavailable
contributors propagate null. Supported unverified baselines remain explicitly
unverified/incomplete; unknown data is not treated as zero. An accepted zero is a
valid verification. A newer pending measurement sets incomplete verification even
when an earlier accepted value remains available.

Complete internal Plan graphs are bounded at 2000 Goals, 10000 KRs, 10000
measurements/decisions and bounded payload sizes; exceeding a bound fails closed.
Boundary metadata is checked before foreign payloads are loaded. Duplicate,
orphaned, same-scope, cyclic and cross-boundary relationships are rejected. Graph
validation does not reapply current creation eligibility to historical alignment.
Unsupported legacy graph/history requires review before recursive writes.

Ordinary own-KR draft reads can show independently known initial progress without
depending on unrelated legacy Plan records. Weighted reads and recursive writes
require a valid complete internal graph.

The shared guarded transaction acquires the existing Plan writeVersion lock and
reauthorizes. Check-ins, verification acceptance/rejection and activation stage
their records/KR updates, then reload staged history and update affected active
ancestors in dependency order inside that same transaction. Only configured
contribution references propagate progress; alignment alone has no effect.

Parent updates do not increment parent business/approval/check-in revisions.
checkInRevision continues to count that Goal's submissions and terminal decisions.
Plan serialization and conditional writes prevent lost updates and write skew.
Any ancestor/audit persistence failure rolls back the originating write, caches,
records and guard updates. An uncertain committed receipt is reported without
application-level write replay.

Cancelled contributors contribute zero in both channels with incomplete
verification, retaining weight and historical measurements/projections. The
existing restarted Goal lifecycle has no authorized cancellation endpoint; Stage
12 preserves that restriction. Legacy cancellation cannot bypass configured
dependencies. Integration tests exercise the cancellation calculation hook under
a real Plan lock using explicitly constructed historical fixtures, not a new
production cancellation API.

Closed/archived Plans stay frozen. Completed projections require trusted history
and matching frozen values. A mutation through a configured completed ancestor is
blocked and rolled back until a completion policy is approved. Nothing
automatically completes a Goal or calculates a final rating.

## Explicit storage provisioning and migration

Importing models/scripts never connects to a database or provisions audit storage.
The application database was not migrated or provisioned during implementation.

First review an explicit dry run:

```text
node scripts/migrate-goal-aggregation.js --uri <explicitMongoUri> --organization <organizationId>
```

After reviewing the report, an operator can explicitly provision/apply:

```text
node scripts/migrate-goal-aggregation.js --uri <explicitMongoUri> --organization <organizationId> --apply --provision
```

The migration only initializes proven, compatible own-KR metadata on mutable
Goals. It revalidates under the same Plan guard and appends an initialization audit
without changing the business definition/version or any historical hash/record.
Frozen, ambiguous, malformed or unsupported records are classified for review.
It never assigns child aggregation, invents approval/verification, or rewrites
historical measurements.

## Validation results

Actual results (2026-12-10):

- Full repository: **684 passed, 0 failed, 0 skipped**, including all 12 real
  Express/JWT/MongoDB integration suites.
- Supplied reference package: **26 passed, 0 failed** (isolated/mocked reference
  tests; these are separate from the repository result).
- JavaScript parsing: **123 files passed**.
- Git whitespace/diff validation passed.

Full regression command: `node --test --test-reporter=tap`, with distinct explicit
`GOALS_*_TEST_URI` variables for OVERVIEW, PLANS, CREATE_PLAN, OBJECTIVES,
CREATE_OBJECTIVE, KEY_RESULTS, ALIGNMENT, MY_GOALS, APPROVAL, CHECK_INS,
VERIFICATION and AGGREGATION. Each URI selected its own initially empty *_test
database on the temporary replica set. No application database was used.

The standalone reference command was `node --test backend/aggregation.test.js`
from the supplied Stage 12 reference package.

Real integration tests use separate initially empty *_test databases on an
isolated MongoDB replica set, actual Express endpoints/JWTs, repository policies,
Mongoose models, indexes and transactions. They cover authorization, exact
configuration approval, stale/duplicate writes, recursive blend/children
calculations, independent-child concurrency, check-in versus verification,
cancellation versus closure, completed freezing, atomic rollback, lost receipts,
migration preservation, graph limits and the HTTP body limit.

Intentional corruption cases in earlier Stage 09-11 integration suites now restore
their database snapshot between cases. Complete Plan validation is not weakened
to accommodate corrupt fixtures. Existing initial-draft read and history-error
contracts are preserved.

## Exact Stage 12 changed files

New files (12):

```text
scripts/migrate-goal-aggregation.js
src/modules/goals/controllers/aggregation.controller.js
src/modules/goals/models/aggregation-change.js
src/modules/goals/routes/aggregation.routes.js
src/modules/goals/services/aggregation-engine.js
src/modules/goals/services/aggregation.policy.js
src/modules/goals/services/aggregation.repository.js
src/modules/goals/services/aggregation.service.js
src/modules/goals/services/progress-integration.js
test/aggregation.integration.test.js
test/aggregation.migration.test.js
test/aggregation.test.js
```

Existing files enhanced (36):

```text
docs/goals-api.md
src/modules/goals/models/approval-records.js
src/modules/goals/models/goal.js
src/modules/goals/routes/overview.routes.js
src/modules/goals/services/alignment.repository.js
src/modules/goals/services/alignment.service.js
src/modules/goals/services/approval.policy.js
src/modules/goals/services/approval.repository.js
src/modules/goals/services/approval.service.js
src/modules/goals/services/approval.validation.js
src/modules/goals/services/check-in.policy.js
src/modules/goals/services/check-in.repository.js
src/modules/goals/services/check-in.service.js
src/modules/goals/services/create-objective.repository.js
src/modules/goals/services/goalservice.js
src/modules/goals/services/key-result.validation.js
src/modules/goals/services/key-results.policy.js
src/modules/goals/services/key-results.repository.js
src/modules/goals/services/key-results.service.js
src/modules/goals/services/measurement-context.js
src/modules/goals/services/measurement-history.js
src/modules/goals/services/my-goals.repository.js
src/modules/goals/services/my-goals.service.js
src/modules/goals/services/objectives.repository.js
src/modules/goals/services/objectives.service.js
src/modules/goals/services/overview.service.js
src/modules/goals/services/overviewqueries.js
src/modules/goals/services/readaccess.js
src/modules/goals/services/verification.policy.js
src/modules/goals/services/verification.repository.js
src/modules/goals/services/verification.service.js
test/approval.integration.test.js
test/approval.test.js
test/check-ins.integration.test.js
test/verification.integration.test.js
test/verification.test.js
```

All baseline-hashed files outside this approved change set retain their original
bytes. Earlier documentation follows unchanged.

---

# Backend Stage 11 - Independent achievement verification

Stage11 extends the existing Goal module and Stage10 manual check-ins. Earlier
stage documentation is preserved below. No frontend, global authentication,
RBAC, organization schema, delegation store, completion or aggregation
configuration is changed.

## API and policy

Routes are mounted once on the existing authenticated /api/goals router:

- GET /verification
- POST /objectives/:goalId/key-results/:krId/check-ins/:checkInId/decision

The server reloads the active User, unambiguously mapped Employee and explicit
organization. JWT role labels and client identity fields grant no authority.

Approved ordinary assignment policy: use the independent reviewer recorded in
the exact approved Goal submission and require that Employee to remain the
owner's current authorized manager. The mapping/account, actual reporting
relationship and Goal access are rechecked in the shared write transaction.
There is no automatic replacement manager or HR fallback. No new delegation
grant is implemented. Because the Stage10 writer is owner-only, an imported
record whose submitting Employee differs from its owner has no supported
delegation provenance and requires review. Owner, original submitting Employee
and submitting User are excluded independently.

GET accepts no query parameters. It returns:
{success:true,data:{self:{id,name},requests:VerificationRequest[]}}

Only currently assigned eligible reviewers receive pending decision requests.
Owners/original submitters can read their applicable records without decision
capability. Recorded verifiers may read terminal history only while actual Goal
access remains. Revoked pending access is removed; management visibility alone
does not expose private comments or evidence. Response fields use canonical
Employee IDs for owner/actor and do not expose User IDs, organization IDs,
parent information, payload hashes or database internals.

Workspace rows preserve the exact submission and include current KR progress,
safe Goal/KR context, decision reason/verifier name/time, canVerify and additive
canAccept/canReject/blocker fields. Current progress fields are KR progress;
the mutation response separately names Goal and KR values. Unsupported legacy
history is withheld. When authorized metadata identifies such records, the
workspace adds availability:"partially_unavailable" and unavailableCount rather
than silently representing them as an empty complete history.

Limits: 2000 requests, 10000 supporting KRs/history records and 8 MiB response.
History loading and shared summary reads are bounded. Sentinel/size failures
return 409 SIZE_LIMIT without partial success. Unsupported or corrupt numeric
summaries remain unavailable rather than being calculated from truncated data.
A separately agreed authorized cursor/count contract is required before raising
the prototype limits.

POST body:
{
  "decision": "accepted",
  "reason": "",
  "confirmed": true,
  "expectedVersion": 3,
  "expectedApprovalRevision": 3,
  "expectedCheckInRevision": 4,
  "expectedSequence": 2
}

decision is accepted or rejected. Confirmation must be exactly true. Rejection
requires a trimmed nonblank reason; reasons have a 1000-character limit.
Definition version and sequence must be positive safe integers, other revisions
nonnegative safe integers. Reject unknown fields, caller identity, actual,
evidence, date and calculated-progress overrides.

Success HTTP 200:
{success:true,data:{recordId,decision,checkInRevision,reportedProgress,
 verifiedProgress,krReportedProgress,krVerifiedProgress,simulated:false}}

Responses use Cache-Control: private, no-store. Safe domain errors use
{success:false,code,message}: 400 invalid input, 401 authentication, 403 decision
authorization, 404 unavailable associations, 409 stale/terminal/locked/history/
aggregation conflict. Missing storage/transaction prerequisites return safe 503.
The existing shared authentication middleware retains its own 401 envelope.
An uncertain commit result is returned as UNCERTAIN_WRITE where recognizable;
reload authorized history before deciding whether another request is needed.

## Eligibility and evidence

Require an active Goal, active Plan, exact independently approved definition and
matching activation record, no pending/unresolved Goal approval, correct Goal/
KR/check-in association, complete trustworthy history and current reviewer.

Approved review-window policy: previously eligible Stage10 submissions can be
reviewed after the submission window/grace period while the Plan and Goal remain
active. No current submission-window test is applied to verification. New manual
submissions retain Stage10 business-timezone/date/grace restrictions. Closed or
archived Plans prohibit decisions. There is no automatic closure or completion.

Stage10 measurement and new-submission evidence validation is reused unchanged.
Acceptance needs required safe HTTPS evidence under the existing count/length/
credentials rules. Missing/unsafe evidence does not prevent an authorized
explained rejection. Original evidence/comment strings remain immutable history;
URLs are never fetched, treated as proof automatically or rendered as HTML.
Future frontend consumers must display unsafe historical strings as text and
validate links before making them clickable.

## Schema, audit and atomic status transition

Reuse goals, goalPlans, keyResults and goalCheckIns. Add one purpose-specific
GoalVerificationDecision model in goalVerificationDecisions, with autoCreate and
autoIndex disabled. Required unique index: {checkInId:1}.

The insert-only audit stores Goal/KR/Plan/organization, check-in ID and sequence,
owner and original submitting Employee/User, independent verifier Employee/User
and name, decision/reason, exact Goal version, resulting checkInRevision, server
timestamp and a hash of the immutable submitted payload. Model operations refuse
updates, replacement, saves of existing audits and deletion. Database uniqueness
prevents a second terminal decision.

Every existing GoalCheckIn payload field remains immutable. Its only permitted
transition is pending -> accepted/rejected through a narrowly scoped model
method requiring an active transaction and exact association/version/sequence/
pending CAS filter. Generic updates, replacement, saves of old submissions and
bulk writes remain refused. API callers cannot authorize model query options.

Reuse Goal.verifiedProgress and add optional verificationStatus metadata
(unverified/partially_verified/verified). KR adds nullable verifiedActual,
verifiedProgress and verificationStatus (unverified/verified), without legacy
defaults. Legacy fields never acquire inferred accepted provenance on hydration.

Within the existing shared guarded transaction:
1. Authorize the exact submission and collect all proof dependencies.
2. Lock Organization, Plan, owner/verifier Users and Employees, relevant units,
   Goal/ancestors and KRs; reload and reauthorize.
3. CAS the Goal's definition, approval and check-in revisions.
4. CAS the exact pending check-in to its terminal status.
5. Recompute and update all own KR reported/verified projections and Goal means.
6. Append the immutable audit and commit all changes together.

Only checkInRevision increments. Goal version, approvalRevision and KR submission
counts do not increment on a decision. The shared revision equals the complete
submission count plus independently audited terminal decisions. Manual check-ins
use this same invariant and can continue after verification.

The guard is shared with Plan lifecycle, KR edits, approval/activation and actual
identity/reporting changes. Future delegation/verification/aggregation writers
must retain the same protocol. Snapshot reads without these writes are not an
alternative guard. Standalone MongoDB and missing unique indexes fail closed.
There is no application-level retry of an uncertain write.

## Effective progress and existing read APIs

Highest submission sequence, not decision timestamp, selects effective values:

- Reported: latest pending or accepted measurement.
- Verified: latest independently accepted measurement.
- Rejected records remain in history but contribute to neither.
- No eligible reported measurement: baseline calculation.
- No accepted measurement: verifiedActual=null, baseline progress zero marked
  Unverified; an unavailable history remains null/unavailable.

Use clamp((actual-baseline)/(target-baseline)*100,0,100) for increase/decrease.
Milestones are 0/1 with baseline 0, target 1 and unit completion. Keep raw
overachievement. Do not round intermediate calculations or impose a monotonic
maximum. A newer accepted lower measurement may reduce verified progress.

Own-KR Goal progress is the equal arithmetic mean of all own KRs. Corrections
append a new measurement; rejecting one falls back to remaining eligible history
without erasing or invalidating earlier accepted records.

Existing Check-ins, Goal Details, My Goals, Objectives, Alignment and Overview
projections expose only provenance-checked verified values. Raw legacy verified
numbers and terminal strings are insufficient. Existing Goal views retain
unavailable values until trusted projection metadata is initialized by a real
decision or the explicit migration. Verification rows themselves distinguish
known baseline progress from accepted achievement. Dashboard verified averages
exclude known Unverified baselines; sample size still describes measurable
authorized Goals, never a page-local denominator.

Non-own aggregation or configured contributing ancestors blocks writes until
Stage12. Alignment alone does not configure contribution. No child progress,
weighted aggregation, completion or final rating is computed.

## Deployment and migration

Nothing connects or migrates merely by importing the operator script.

Dry run:
node scripts/migrate-goal-verification.js --uri "<explicit-uri>" --organization "<ObjectId>"

Explicit provisioning/backfill:
node scripts/migrate-goal-verification.js --uri "<explicit-uri>" --organization "<ObjectId>" --apply --provision

There is no application database URI fallback. Provisioning creates only the
new decision audit collection/indexes. Apply mode requires its unique terminal
index. Projection backfill uses the shared guard/CAS and complete trusted
history; original submissions, status, sequence, timestamps, business/approval
versions and checkInRevision are preserved. Known pending history initializes
Unverified baseline projections without creating a decision. Unmeasured,
ambiguous, unsupported and unaudited terminal history is classified for review,
never promoted to accepted achievement or repaired by guessing.

No application database migration or deployment was performed. Existing Stage09
approval/identity storage and Stage10 sequence-index prerequisites remain.
A generic Goal notification interface is absent; immutable decision metadata is
the module audit. No email is sent and no shared notification interface invented.

## Actual validation

Verified on 2026-12-09:

- Full backend suite: 627 passed, 0 failed, 0 skipped; all eleven real database
  integration suites enabled in distinct empty *_test databases on an isolated
  MongoDB 8.2 replica set.
- Stage11 adds 47 unit/migration checks and 24 HTTP/MongoDB suite checks
  (23 scenarios and their parent suite). Existing backend regressions also pass.
- Supplied reference tests: 30 passed with mocked dependencies. All seven
  reference JavaScript files remain unchanged; these are separate from the
  actual-repository integration results.
- Real checks cover active independent identities, owner/submitter exclusions,
  revoked assignments, all scopes, exact approval/activation, post-window review,
  evidence acceptance versus rejection, immutable payload/audit, baseline/
  regression/sequence ordering, corrections, shared API projections, duplicate
  and concurrent decisions, competing check-ins, closure/reporting/account races,
  rollback after actual audit insertion, explicit migration/index prerequisites,
  oversize denial, unavailable legacy/delegation provenance, cross-organization
  association redaction and legacy bypass protection.
- Uncertain-write recovery is tested with an injected receipt-loss error after a
  real committed transaction. It verifies one audit and no application replay;
  it is not a production network-failover or load test.
- Syntax checks pass for all 33 approved JavaScript files. git diff --check passes.
- All 41 pre-existing pending files outside the approved scope are byte-for-byte
  unchanged. Earlier documentation is preserved as an identical byte suffix.
- Fixture data is removed from all eleven isolated databases. Application data,
  migrations and deployment were not changed. No commits or pushes were made.

Changed files (relative to this backend repository):

Created:
- src/modules/goals/models/verification-decision.js
- src/modules/goals/services/verification.validation.js
- src/modules/goals/services/measurement-history.js
- src/modules/goals/services/measurement-context.js
- src/modules/goals/services/verification.policy.js
- src/modules/goals/services/verification.repository.js
- src/modules/goals/services/verification.service.js
- src/modules/goals/controllers/verification.controller.js
- src/modules/goals/routes/verification.routes.js
- scripts/migrate-goal-verification.js
- test/verification.test.js
- test/verification.integration.test.js
- test/verification.migration.test.js

Updated:
- src/modules/goals/models/goal.js
- src/modules/goals/models/goalcheckin.js
- src/modules/goals/models/keyresult.js
- src/modules/goals/routes/overview.routes.js
- src/modules/goals/services/check-in.policy.js
- src/modules/goals/services/check-in.repository.js
- src/modules/goals/services/check-in.service.js
- src/modules/goals/services/key-results.policy.js
- src/modules/goals/services/key-results.repository.js
- src/modules/goals/services/key-results.service.js
- src/modules/goals/services/my-goals.repository.js
- src/modules/goals/services/my-goals.service.js
- src/modules/goals/services/objectives.repository.js
- src/modules/goals/services/objectives.service.js
- src/modules/goals/services/overviewqueries.js
- src/modules/goals/services/overview.service.js
- src/modules/goals/services/alignment.repository.js
- src/modules/goals/services/alignment.service.js
- test/check-ins.test.js
- test/check-ins.integration.test.js
- docs/goals-api.md

---

# Backend Stage 10 - Manual check-ins

Implemented in the existing Goal module. No frontend integration, delegation
store, verification decisions, completion workflow or weighted aggregation is
introduced. Earlier-stage documentation is preserved below.

## Endpoints and authorization

Routes are registered once on the existing authenticated /api/goals router:

- GET /check-ins
- POST /objectives/:goalId/key-results/:krId/check-ins

Both use the existing JWT middleware, then reload the active User, uniquely
mapped Employee and active organization. Workspace queries apply accountable
ownership, organization, authorized Plans and existing Goal visibility before
retrieving private measurements. Existing detail-access policies also control
canViewDetails and check-in capability, including inactive-unit restrictions.
Managers, HR and peers cannot submit for an owner or read that owner's private
history through this workspace. Persisted delegation is not supported by the
repository, so there is no delegate grant or client identity override.

Success envelopes are {success:true,data:...}. New submissions return 201;
workspace reads return 200. Responses use Cache-Control: private, no-store.
Domain errors use {success:false,code,message}. Authentication failures retain
the existing shared middleware's response. Unexpected database internals are
not returned. There is no evidence retrieval or notification side effect.

## Workspace contract reconciliation

GET accepts no query parameters. It returns self:{id,name} and goals.
Only personally owned Goals within applicable Goal access enter the result.

The supplied types need these approved availability/capability extensions for
legacy data, documented here without modifying frontend/common schemas:

- Goal version, approvalRevision and checkInRevision are number|null.
- Goal adds canCheckIn:boolean, blocker:string|null, historyComplete:boolean.
- KR type, baseline, target and unit are nullable for unsupported definitions.
- KR evidenceRequired is boolean|null.
- KR history is CheckInRecord[]|null. Null means unavailable/inconsistent;
  [] means known empty history. No partial history is represented as complete.
- Goal and KR verified progress, and KR verified actual, remain null while
  verification is unsupported. Stored verified fields are never overwritten.

A safe record projection contains only id, krId, sequence, actual, comment,
evidenceLinks, status, correctsId, actorName and submittedAt. Internal organization
IDs, actor User/Employee IDs, database fields and inaccessible ancestor metadata
are not exposed in history. Legacy history lacking trusted metadata is withheld.

Complete workspace limits: 2000 Goals, 10000 KRs, 10000 associated history records
and an 8 MiB serialized response. Queries use sentinel reads and bounded history
iteration. Exceeding a limit produces 409 SIZE_LIMIT without partial success.
No complete summary/count is calculated from an incomplete response.

Before increasing these limits, introduce a separately reconciled authorized
cursor contract scoped to a Goal/KR, with sequence-based cursors, exact authorized
totals and a consistent snapshot or revision. Page-local history must never be
used to authorize a correction, allocate a sequence or calculate progress.
No pagination parameters or separate history endpoint are implemented in Stage10.

## Submission input and behavior

Body:
{
  "actual": 10,
  "comment": "Completed delivery",
  "evidenceLinks": ["https://example.com/report"],
  "expectedVersion": 3,
  "expectedApprovalRevision": 3,
  "expectedCheckInRevision": 2
}

correctsId is optional. Missing comment/evidenceLinks normalize to ""/[].
Unknown fields, caller identities, client submission dates, status and progress
are rejected. actual must be a finite JSON number within +/-1e12. Revisions are
safe integers: definition version positive, other revisions nonnegative.

Comments are trimmed and limited to 2000 characters. Evidence accepts at most
five HTTPS URL strings, each at most 2048 characters, without whitespace,
backslashes or embedded credentials. Exact trimmed duplicates are removed.
evidenceRequired requires at least one link. URLs are never fetched.

A correction references the latest record for the same KR, regardless of its
status, and needs a nonblank explanation in comment. It appends a new pending
record and preserves every original measurement and history payload.

Successful data:
{record,reportedProgress,krReportedProgress,checkInRevision,simulated:false}

New records are always pending, with a server sequence/timestamp, accountable
owner Employee, submitting Employee, submitting User and exact Goal version.
There is no accept/reject endpoint and no automatic approval or completion.

## Eligibility, time and approval proof

Writes require an active Goal and active Plan, a complete valid KR definition
and history, exact independent approval of the current definition, its matching
activation event, no pending/unresolved approval attempt, and valid revisions.
The immutable submission hash is compared with the current definition and its
frozen content. Submission, decision and activation must belong to the same
Goal/organization/version, with independent submitting/reviewing identities and
the sequential workflow revisions. Activation increments approvalRevision; its
revision, rather than the prior decision's revision, matches the active Goal.

Historical approval is checked as recorded; a newly selected current manager is
not fabricated as a replacement approver.

Business date comes from server time in the existing organization.timezone.
There is no environment/client timezone fallback. Missing/invalid timezone
blocks writes. Plan dates are calendar dates represented by stored UTC date-only
values; eligibility is inclusive from startDate through endDate + graceDays.
graceDays must be an explicit safe integer in 0..365. Closed/archived Plans block
writes regardless of grace. Tests cover timezone rollover and date boundaries.

Only own_key_results aggregation is supported. Same-Plan, same-organization
ancestor association metadata is checked without returning private parent IDs or
titles. Unknown/invalid ancestry or a configured non-own ancestor aggregation
blocks writes with AGGREGATION_DEPENDENCY until Stage12 integration.

## Measurement, storage and transaction mapping

API baseline/target map to KeyResult.startValue/targetValue.
Reported actual is cached in KeyResult.currentValue; checkInCount is kept in sync.
Check-in actual/comment/KR/timestamp/User map to the existing value/note/
keyResultId/createdAt/updatedBy fields. Existing previousValue is retained.
New immutable metadata adds ownerEmployeeId, actorEmployeeId, actorName,
goalVersion, evidenceLinks, correctsId and explicit status.

The effective reported actual is the latest non-rejected submission by sequence;
with none it is baseline. Increase/decrease progress is:
clamp((actual-baseline)/(target-baseline)*100,0,100).
Milestones require baseline=0, target=1, unit=completion and actual=0 or 1.
Raw overachievement is retained. Goal reported progress is the unrounded equal
mean of all own KRs. Cached values must agree with complete contiguous history.
No aligned child progress is automatically included. Existing Goal listing and
overview projections now use unrounded measurement means; legacy display helpers
retain their prior rounding behavior.

Goal.checkInRevision is separate from version and approvalRevision. The writer
compares all three and increments only checkInRevision. New Goal creation sets it
explicitly to zero; schema hydration supplies no invented legacy revision.

The existing unique {keyResultId:1,sequence:1} index is retained; global KR IDs
make it stronger than an organization-scoped duplicate constraint. Required
approval and identity indexes must also exist before writes are enabled.
The module never provisions indexes automatically during a check-in request.

The existing shared guarded transaction locks Organization, Plan, actor User/
Employee, relevant units, Goal/ancestors and KRs in deterministic order, then
reloads and reauthorizes. It atomically performs Goal CAS, reported-value/count
updates and record insertion. Existing Plan, approval and KR writers conflict
through these same documents. Future verification/aggregation/delegation writers
must preserve this protocol. A standalone MongoDB deployment cannot provide the
promised transaction and fails closed.

There is no application-level retry of an uncertain write. A lost commit receipt
returns UNCERTAIN_WRITE where recognized; read authorized history before deciding
whether another submission is needed. Driver retry of a definitely aborted
transaction reauthorizes in a fresh attempt. No new idempotency contract is added.

## Legacy compatibility and migration

The old goalroutes router remains unmounted. Retained createCheckIn service calls
with the canonical contract delegate to the Stage10 writer. Obsolete value/note
payloads retain safe 409 rejection and cannot bypass revisions or authorization.
Retained legacy private-history reads return 409 directing callers to the
authorized workspace. Production legacy route URLs still return 404.

Migration is an explicit operator command with no application-URI fallback:

node scripts/migrate-goal-check-ins.js --uri "<explicit-uri>" --organization "<ObjectId>"

This defaults to dry-run and reports classifications. --apply initializes only
supported, unmeasured, consistent Goals with trusted identity and approval
metadata. --provision additionally checks/builds the existing sequence index and
requires --apply. Duplicate legacy sequences cause provisioning to fail rather
than deleting/reordering data. Initialization uses the shared guard and CAS;
definition/approval revisions, progress and lifecycle are preserved.

Measured, ambiguous, inconsistent or unsupported legacy records require review.
The tool never assigns historical status, invents acceptance, rewrites sequences,
changes evidence or initializes a measured Goal by guessing its history count.
The script does not connect or write when imported. No application database
migration was run during implementation. Approval storage provisioning remains
the explicit prerequisite documented for Stage09.

No generic Goal notification interface exists. Submission metadata provides the
module's audit record; notification integration remains a documented dependency.
Existing authentication, RBAC, organization schemas and mail services are intact.

## Validation and changed files

Final verification on 2026-12-09:

- Full backend run: 556 passed, 0 failed, 0 skipped; all ten real database
  integration suites enabled on separate empty *_test databases in an isolated
  MongoDB 8.2 replica set.
- Stage10-specific checks: 61 unit/migration tests plus 25 HTTP/database suite
  checks (24 scenarios and the suite parent), all passed.
- Real tests include HTTP/JWT identity/organization access, all scopes, exact
  approval/activation proof, dates/grace, evidence, corrections and rejected
  fallback, raw overachievement, immutable payloads, concurrent appends,
  database unique index, actual transaction rollback, conflicting Plan/User/
  Employee changes, first-check-in versus KR edits, scope/history sentinels,
  inactive-unit access and safe legacy rejection.
- Lost-receipt recovery uses an injected error after a real committed transaction.
  It verifies one committed append and no application retry; it is not a real
  network-fault or MongoDB failover test. Future accepted/rejected statuses are
  seeded only in isolated fixtures; no verification API is implemented.
- Supplied reference tests: 33 passed during inspection using mocked dependencies.
  The supplied Downloads package was no longer present for a final rerun.
  These reference tests are separate from the 556 actual-repository checks.
- git diff --check passes. Syntax checks pass for all 21 approved JavaScript files.
- All 38 pre-existing pending files outside the approved scope remain byte-for-byte
  unchanged; earlier documentation is preserved as an identical byte suffix.
- Test fixture data is removed. Application data, indexes and migrations were
  not changed. No commits, pushes or deployment were performed.

Changed files (all relative to this backend repository):

Created:
- src/modules/goals/controllers/check-in.controller.js
- src/modules/goals/routes/check-in.routes.js
- src/modules/goals/services/check-in.validation.js
- src/modules/goals/services/check-in.policy.js
- src/modules/goals/services/check-in.repository.js
- src/modules/goals/services/check-in.service.js
- scripts/migrate-goal-check-ins.js
- test/check-ins.test.js
- test/check-ins.integration.test.js
- test/check-ins.migration.test.js

Updated:
- src/modules/goals/models/goal.js
- src/modules/goals/models/goalcheckin.js
- src/modules/goals/routes/overview.routes.js
- src/modules/goals/services/create-objective.repository.js
- src/modules/goals/services/goalservice.js
- src/modules/goals/services/validation.js
- src/modules/goals/services/objectives.repository.js
- src/modules/goals/services/overviewqueries.js
- test/goals.test.js
- test/create-objective.test.js
- test/create-objective.integration.test.js
- docs/goals-api.md

---

# Backend Stage 09 - Independent Goal Approval and Activation

Stage 09 is implemented in the existing Goal module using Node.js, Express,
JavaScript, MongoDB and Mongoose. It adds an authenticated approval workspace,
submission, independent decisions, withdrawal/resubmission and separate activation.
Existing Stage 01-08 changes were preserved. No frontend, shared authentication,
global RBAC, organizational schema, package or unrelated-module changes were made.

## Deployment and migration status

The application database was NOT migrated or provisioned during implementation.
All actual database writes and migration exercises used isolated *_test databases.

Approval writes require a transaction-capable replica-set/sharded deployment,
the new approval collections and enforced uniqueness indexes. Required existing
identity indexes are checked as well: User.employee and Employee.user must have
unique, non-partial indexes. Sparse identity indexes are supported. Runtime code
checks these indexes and never builds or repairs shared identity indexes.
Missing prerequisites fail closed with 503.

The operator utility requires explicit --uri and --organization. It never falls
back to the application's MONGODB_URI. Default execution is read-only:

```text
node scripts/migrate-goal-approval.js --uri "<explicit MongoDB URI>" --organization "<organization ObjectId>"
```

After reviewing the dry-run and storage prerequisites, an operator can explicitly
request --apply --provision. Provisioning creates only the three new Goal approval
collections and their indexes. The utility does not repair shared identity indexes;
those require separate administrative review if unavailable.

Apply initializes four workflow fields only on supported, unmeasured
draft/not_submitted Goals with known identity, organization, Plan, KR associations
and no prior submission. It preserves business version, content, progress, approval
and lifecycle. Legacy/partial records and unexplained pending/approved states are
classified for review; snapshots/decisions/approvals are never fabricated.
Each eligible Goal is migrated in its own guarded transaction. A later error can
leave earlier eligible Goals initialized; reruns classify initialized records
without applying their initialization again.

New Stage 05 drafts explicitly initialize approvalRevision=0 and the three
submission/version pointers to null. The Goal schema has no workflow defaults,
so reading/hydrating old records does not implicitly migrate them.
Unsupported workspace business/workflow counters are null with disabled actions
and a blocker. This is the reviewed widening of the reference counter types.

## Existing implementation and compatibility

The existing application mounts overview.routes.js at /api/goals. The legacy
goalroutes.js remains unmounted. Existing Plan, Objective, creation, KR/detail,
alignment and My Goals endpoints retain their request/response contracts.

Existing template approval belongs to the review-template module and is untouched.
The Goal module previously had approval status and business version, but no
immutable submission, terminal decision or activation audit records.

Intentional change: direct legacy status=active requests now return 409, including
legacy reopening. Only the approved activation endpoint can activate an eligible
draft. Historical active-record behavior remains covered by regression tests.
Legacy aliases such as /objectives/:goalId/approve remain unavailable.

Plan activation is still a separate prerequisite through existing authorized Plan
lifecycle functionality; Stage 09 does not expose another Plan lifecycle route.
KR revisions after withdrawal/changes requested/rejection continue through Stage 06.
No new Goal title/description editing endpoint was added.

## Mounted API

All paths below are relative to /api/goals and use existing JWT authentication.

| Method and path | Purpose |
| --- | --- |
| GET /approvals | Complete own/assigned authorized workspace and history |
| POST /objectives/:goalId/approval/submissions | Submit the current definition |
| POST /objectives/:goalId/approval/submissions/:submissionId/decision | Approve, request_changes or reject |
| POST /objectives/:goalId/approval/submissions/:submissionId/withdraw | Withdraw the pending attempt |
| POST /objectives/:goalId/activate | Activate the exact approved current version |

The GET accepts no query keys. Mutations require numeric safe integer
expectedVersion > 0 and expectedApprovalRevision >= 0.
A decision also requires decision=approve/request_changes/reject and confirmed=true.
Reason must be text up to 1,000 characters and is mandatory/nonblank for changes
requested or rejection. Submission ID is a URL parameter, never a JSON body field.
Actor, owner, approver, organization, snapshot, status and timestamp overrides are
rejected.

Successful mutations return HTTP 200:
`{success:true,data:{simulated:false}}` only after the transaction resolves.
The backend adds no application-level uncertain-write replay or idempotency API.
Re-fetch workspace/Goal state before retrying an uncertain result.

Workspace success is `{success:true,data:{self,myGoals,submissions}}`.
Only personally owned Goal rows and current authorized own/assigned submission
records are returned. Role alone does not provide an organization-wide inbox.
The reference complete combined limit is 2,000 rows; sentinel reads reject larger
workspaces with 409 SIZE_LIMIT rather than return a truncated dataset.

Goal rows expose current version/revision, Plan/status/approval, action capabilities,
safe current submission reference and a blocker. Unsupported legacy counters are
null; foreign/dangling pointers are not exposed. Submission rows include resolved
historical attempts and use the current Goal workflow revision. Pending actions
are enabled only for the current eligible owner/assigned reviewer.

Snapshots expose only the common contract's definition fields. Internal Goal/Plan/
parent/KR identifiers, content hashes, internal organization fields, user-account
IDs, Employee private fields, check-in payloads and evidence links are excluded.
Historical parent alignment labels are reauthorized for each viewer; inaccessible
labels become "Parent unavailable" without modifying the stored snapshot.

Domain errors use {success:false,code,message}, with 400 input/confirmation/reason
errors, 401 unauthenticated, 403 forbidden, 404 uniform unavailable,
409 stale/locked/not-ready/measurement/history/approver/approval/size errors,
and 503 unavailable storage/transaction prerequisites. Unexpected errors use the
existing sanitized middleware. Existing JWT rejection envelopes are preserved.
Responses use Cache-Control: private, no-store.

## Authorization and readiness

Canonical actor resolution remains JWT User ID -> active persisted User ->
User.employee -> explicitly same-organization Employee. User IDs and Employee IDs
are not interchangeable. Existing Stage 08 unique/reciprocal identity checks are
reused, including fail-closed null/foreign/ambiguous mappings.

The reviewed ordinary approver policy uses the owner's recorded Employee.managerId
across all four scopes. The reviewer must have a unique active same-organization
identity and current applicable Goal access. Department/team relationships constrain
membership and visibility. The reviewer must differ from owner and submitter.
Eligibility is rechecked at decision time under the guard.

There is no approved HR-alternative record store or selection policy. No automatic
HR/unit-leader fallback or client-selected approver is provided. Missing, inactive,
self or inaccessible managers block submission with NO_APPROVER. A stale assigned
pending reviewer loses decision capability; the authorized submitting owner may
withdraw and later submit a new attempt under the current relationship.

Owner-only submission validates supported workflow metadata, eligible owner,
draft Goal, draft/active Plan, current alignment, complete definitions, at least
one valid own KR, no existing pending attempt and known absence of measurement
history. Metadata/relationship corruption cannot be silently filtered away.
Cached check-in counts alone never establish absence of history.

Approval is independent of activation. Activation requires owner or existing
authorized Goal-management authority, an active Plan, draft Goal, matching
approved submission/terminal decision and exact current business version,
matching canonical material definition, valid alignment/measurements and no
pending submission/history. Other eligible managers can use the same endpoint.
No management exemption, child-only/blended activation, automatic check-in,
verification, completion or progress/aggregation calculation was added.

## Schema mapping and immutable history

Existing Goal.version remains the content/business version. Four optional fields
were added: approvalRevision, currentSubmissionId, approvedSubmissionId and
approvedVersion. Stage 06 definition writes increment business version;
submit/decision/withdraw/activate increment workflow revision only.

One model module registers three new domain-specific models/collections:

| Model / collection | Contents and constraint |
| --- | --- |
| GoalApprovalSubmission / goalApprovalSubmissions | Server-built frozen definition, content hash, submitted version/revision and actor/assignment audit |
| GoalApprovalDecision / goalApprovalDecisions | Append-only terminal approved/changes_requested/rejected/withdrawn event; unique submissionId |
| GoalActivationEvent / goalActivationEvents | Activation actor/time, version/revision and approved submission; unique goalId+version |

Records use actual ObjectId references with explicit Employee/User field names.
For example ownerEmployeeId maps to API ownerId; approverEmployeeId maps to
approverId. User-account IDs remain separate internal audit fields.

Repository inserts are the only application mutation path for history. Model
guards reject existing-document saves, updates, replacements, deletes and bulk
writes. Mongoose immutable flags are not the sole protection. Database uniqueness
is checked and tested against actual MongoDB; privileged native database access
remains outside application-level immutability.

Withdrawal records a terminal event and returns the Goal to not_submitted.
Every resubmission has a new ID, including an unchanged-content retry after
withdrawal. Old snapshots/events are never overwritten. Pending and approved
material edits remain locked. No approved-material-revision workflow is enabled.

## Atomic transactions and concurrency

Trusted loadAuthorizedContext, loadAuthorizedWorkspace, withAuthorizedWrite and
recordActivation adapters use real repository models and policies.

The existing guarded writer locks its positive dependencies, including the shared
GoalPlan.writeVersion, then reloads/revalidates before committing. Identities,
organization, relevant units, parent chain, Goal and KRs participate in conflict
protection. Legacy Plan/Goal/history writers acquire the same Plan lock. Future
first-check-in writers must use this protocol; they are not enabled here.

A Goal compare-and-set checks exact business version, workflow revision,
draft lifecycle, approval state and submission pointers. State and applicable
snapshot/terminal event/activation audit commit together. A missing audit/record
insert rolls back Goal state and dependency guard writes. Unique terminal indexes
backstop competing decisions. Snapshot isolation by itself is not treated as a
write-skew guard.

Canonical snapshot hashes include material identifiers and definitions, excluding
mutable display labels/internal guard versions. Approval/activation reject changed
definitions even if an unversioned writer failed to advance Goal.version.
Workspace reads use the existing read-only snapshot context and perform no lock
counter or document updates.

## Actual verification on 2026-12-08

| Check | Actual result |
| --- | --- |
| Supplied reference suite during read-only inspection | 28/28 passed; dependency mocks |
| Existing Goal module baseline before changes | 213/213 passed |
| New approval unit suite | 26/26 passed |
| New migration safety unit suite | 4/4 passed |
| New real HTTP/JWT/Mongoose/MongoDB suite | 30/30 passed: 29 scenarios plus parent test |
| Final complete backend suite, all nine DB suites enabled | 471/471 passed; 0 failures, 0 skips |
| Whitespace check | git diff --check passed |

The supplied Downloads reference path was unavailable for a late standalone
rerun; its 28/28 result above is from the initial inspection. The adapted
implementation's final unit, database and full-regression results are separate.

Real tests used an isolated MongoDB 8.2.3 replica set on localhost:27190 and a
distinct empty *_test database per integration suite. They verified all four
scopes, active/draft/closed Plans, exact snapshot persistence, independent/current
reviewers, no HR fallback, pending/approved edit locks, withdrawal/resubmission,
snapshot redaction, real unique constraints and model immutability, separate
activation/audit, stale content/revisions, simultaneous decisions,
withdraw/decision and submit/KR-edit races, real Plan/account/reporting conflicts,
guarded first-history conflicts, atomic rollback, migration dry-run/apply,
identity/history index readiness and read-only GET behavior.

Migration/apply and index-drop scenarios operated only on the isolated fixture
database. All nine test databases were checked for zero remaining fixture
documents afterward; the test server and exact newly created temporary directory
were removed. The existing application MongoDB process was left running.

Commands:

```text
node --test --test-concurrency=1 --test-reporter=spec test/approval.test.js test/approval.migration.test.js
node --test --test-timeout=180000 --test-reporter=spec test/approval.integration.test.js
node --test --test-concurrency=1 --test-timeout=180000 --test-reporter=spec
```

Enable all actual database suites with distinct empty replica-set *_test targets:
GOALS_APPROVAL_TEST_URI, GOALS_MY_GOALS_TEST_URI, GOALS_OVERVIEW_TEST_URI,
GOALS_PLANS_TEST_URI, GOALS_CREATE_PLAN_TEST_URI, GOALS_OBJECTIVES_TEST_URI,
GOALS_CREATE_OBJECTIVE_TEST_URI, GOALS_KEY_RESULTS_TEST_URI and
GOALS_ALIGNMENT_TEST_URI. Missing variables cause those suites to skip;
the reported final run supplied all nine variables.

## Exact Stage 09 files - 22 approved targets

Created (11):

- src/modules/goals/models/approval-records.js
- src/modules/goals/services/approval.validation.js
- src/modules/goals/services/approval.policy.js
- src/modules/goals/services/approval.repository.js
- src/modules/goals/services/approval.service.js
- src/modules/goals/controllers/approval.controller.js
- src/modules/goals/routes/approval.routes.js
- scripts/migrate-goal-approval.js
- test/approval.test.js
- test/approval.integration.test.js
- test/approval.migration.test.js

Updated (11):

- src/modules/goals/models/goal.js
- src/modules/goals/services/create-objective.repository.js
- src/modules/goals/services/key-results.repository.js
- src/modules/goals/services/key-results.policy.js
- src/modules/goals/services/key-result.validation.js
- src/modules/goals/services/goalservice.js
- src/modules/goals/routes/overview.routes.js
- test/goals.test.js
- test/create-objective.integration.test.js
- test/key-results.integration.test.js
- docs/goals-api.md

Existing pending changes outside these targets were verified unchanged.
No commits or pushes were made for Stage 09. Work stops after Backend Stage 09.

---

Earlier stage documentation is preserved below.

# Backend Stage 08 - My Goals personal retrieval

Stage 08 adds one authenticated read view to the existing Goal module:
`GET /api/goals/my-goals`. It uses the existing Goal, GoalPlan, KeyResult,
GoalCheckIn, Employee, User and organizational models. No collections, indexes,
packages, frontend files, global authentication or global RBAC were changed.

## Existing API compatibility

The inspected application mounts `overview.routes.js` at `/api/goals`.
Stage 01-07 Plan, Objective, creation, detail/KR and alignment routes remain intact.
The legacy `goalroutes.js` stays unmounted. Its general `listGoals` implementation
includes management visibility and accepts selected owner filters, so it does not
satisfy personal ownership semantics. No existing personal endpoint was found.

The frontend's older HR workspace still calls legacy `/goals` and `/goal-plans`
through `services/goals.service.ts`. These are currently unmounted in this
backend. The employee Goals root is a placeholder and newer employee Objective/
proposal screens use prototype adapters. Stage 08 does not change these
consumers, restore legacy mutations or introduce live frontend integration.

## Personal contract

Query values are HTTP strings. Only these keys are accepted:

| Query | Rules |
| --- | --- |
| search | Literal title text, maximum 160 characters; omitted means no search |
| planId | Authorized ObjectId, omitted or empty; missing/inaccessible share 404 |
| status | all/draft/active/completed/cancelled; default all |
| page | 1-10000; default 1 |
| limit | 1-50; default 6 |

Unknown, repeated, object-valued and malformed filters return 400 INVALID_QUERY.
Client ownerId, employeeId, organizationId, role, scope and approval filters are
rejected. Rows sort by binary title then ID. No 2,000-Goal reference cap is used:
production counts, literal search, filters and pagination execute in MongoDB.
The real database test confirms correct paging/counts for 2,105 owned Goals.

Success is `{success:true,data:{self,goals,plans,summary,pagination,access}}`.

- self: safe authenticated Employee `{id,name}`, independent of the User ID.
- plans: all authorized Plan options `{id,title}`, including empty and historical
  Plans; independent of current filters and personally owned Goal count.
- summary: `{total,active,pendingApproval,completed}` for the full authorized
  personal population before Plan/search/lifecycle filters or pagination.
  pendingApproval counts supported own pending Goals, not approval inbox items.
  Any unknown owned approval makes this statistic null; confirmed absence is 0.
- pagination: requested page/limit and filtered total. Out-of-range pages are empty.
- access: proposeGoal requires a true Stage 05 individual proposal capability,
  valid current membership and at least one eligible draft/active Plan.

Each personal row includes ObjectiveRow fields plus ownerId, planStatus,
parent, alignment, aggregationMode and keyResults. Only safe explicit fields
are projected. No internal organization IDs, raw parent IDs, standalone reasons,
Employee contacts, KR evidence links/comments, history payload or write
capabilities are returned.

KR summaries contain id/title/type/baseline/target/unit/evidenceRequired,
reportedActual/verifiedActual and reportedProgress/verifiedProgress. They omit
canEdit and hasCheckIns. `[]` means no permitted associated KRs; `null` means
the definitions or relationship/history metadata cannot support a complete
summary. Invalid definitions are never silently filtered into a partial list.
Foreign/wrong-Plan KR records are excluded by the authorized relationship query.

Reported measurement uses the existing Stage 06 projection, extracted into
`projectMeasurements` within key-results.policy.js and reused by Goal Details.
A baseline is not an actual. Supported new drafts with confirmed no measurement
retain reported 0; unsupported legacy measurements remain unavailable. No new
progress calculation, persisted recalculation or parent aggregation is added.
Goal/KR verified values remain null, including when stray legacy verification
fields exist.

Parent context is bulk-loaded separately with current Goal visibility, safe
owner joins, organization, Plan and direct candidate IDs applied before retrieval.
Only same-Plan/same-organization strictly broader parents are exposed.
Organization roots and justified standalone Goals are distinct; hidden, missing,
self, cross-Plan or invalid-scope links return parent null/alignment unavailable.
No full-Plan ancestry read, ancestor expansion or creation-eligibility check is
used. Historical valid links survive closure, completion/cancellation and
current parent-owner membership changes.

canViewDetails uses the existing Stage 06 visibility policy. Some owned rows
remain list-visible while existing detail rules deny inactive-unit access;
these rows return false. No shared access policy was broadened.

## Identity, ownership and read consistency

The server resolves JWT User ID to an active persisted User, canonical
User.employee, explicit same-organization Employee and active singleton company.
Missing/null/foreign organization mappings fail closed. Reciprocal Employee.user,
when present, must agree. A uniquely mapped canonical User.employee remains
compatible when the reciprocal field is absent. Competing accounts or reciprocal
Employee links fail with 403, including legacy databases lacking unique indexes.

The four trusted adapters are loadPersonalContext, ownedAccessFilter,
mapAuthorizedGoals and withReadContext. Goal matching always intersects:
authenticated Employee ownerEmployeeId, organizationId, authorized Plan IDs and
existing Goal visibility. These restrictions precede both retrieval and counts.
Management relationships, delegation and createdBy IDs never establish ownership.

The mapper verifies persisted owner/organization/Plan before enrichment, then
checks one-to-one IDs, order and ownership again afterward. It never rewrites an
owner to conceal inconsistent source data. All scopes are supported without
assuming personal ownership is limited to individual Goals.

The Stage 07 read-only snapshot helper is reused. Identity, permissions, Plans,
counts, page rows, units, KR summaries and parent context share one session;
database operations on that session are sequential. GET changes no document,
timestamp, business version or lock counter. MongoDB replica-set/sharded
transaction support is required. An unavailable snapshot context returns
503 READ_CONTEXT_UNAVAILABLE without a weaker read fallback.

Domain errors use `{success:false,code,message}`: 400 INVALID_QUERY,
401 UNAUTHENTICATED, 403 FORBIDDEN, 404 PLAN_UNAVAILABLE,
409 DATA_INCOMPLETE and 500 INVALID_GOAL_DATA as applicable. Unexpected errors use
the existing sanitized middleware. Existing JWT rejection envelopes are preserved.
Personal responses use `Cache-Control: private, no-store`.

## Existing Stage 05 proposal integration

Reuse `GET /api/goals/objectives/creation-options?mode=propose` and
`POST /api/goals/objectives`. Payload uses mode propose and scope individual,
omits ownerId and unit/identity/workflow overrides, and supplies an eligible Plan
plus authorized parent or standalone reason. The existing guarded writer derives
the Employee owner and revalidates eligibility at write time.

Successful creation remains draft/not_submitted/own_key_results, reported 0,
verified null, with no automatically created KR. The next My Goals read includes
the saved draft for its accountable owner. Managers do not gain personal
ownership of it. No second proposal endpoint, submission, approval, activation,
check-in, completion, verification or aggregation configuration was added.

## Actual verification on 2026-12-07

| Check | Actual result |
| --- | --- |
| Supplied Stage 08 reference suite | 22/22 passed; mocked dependencies |
| New personal unit suite | 35/35 passed; isolated adapters/helpers |
| New personal real HTTP/JWT/Mongoose/MongoDB suite | 22/22 passed: 21 scenarios plus parent test |
| Existing Stage 06 unit suite after projection extraction | 39/39 passed |
| Complete backend suite, all eight DB integration suites enabled | 411/411 passed; 0 failures, 0 skips |
| Whitespace validation | git diff --check passed |

Database tests used a new isolated MongoDB 8.2.3 replica set on localhost:27188,
with a distinct empty *_test database for each suite. They exercised all scopes,
distinct User/Employee IDs, subordinate/delegation exclusion, foreign/null
organizations, ambiguous identities, policy restrictions, parent/KR privacy,
pagination-independent summaries, zero/null semantics, 2,105 Goals, concurrent
snapshot consistency, Stage 05 proposal creation/retrieval and unchanged database
documents/versions/locks. User/Employee collections in the new personal test
database deliberately omit unique indexes to seed legacy ambiguity; application
indexes are never changed. All eight databases contained zero remaining fixture
documents after the run.

Commands:

```text
node --test --test-reporter=spec test/my-goals.test.js
node --test --test-timeout=90000 --test-reporter=spec test/my-goals.integration.test.js
node --test --test-concurrency=1 --test-timeout=90000 --test-reporter=spec
```

Enable real integration tests with distinct empty replica-set *_test databases:
GOALS_MY_GOALS_TEST_URI, GOALS_OVERVIEW_TEST_URI, GOALS_PLANS_TEST_URI,
GOALS_CREATE_PLAN_TEST_URI, GOALS_OBJECTIVES_TEST_URI,
GOALS_CREATE_OBJECTIVE_TEST_URI, GOALS_KEY_RESULTS_TEST_URI and
GOALS_ALIGNMENT_TEST_URI. Missing variables cause those suites to skip;
the reported complete run supplied all eight variables.

## Exact Stage 08 files

Created:

- src/modules/goals/services/my-goals.service.js
- src/modules/goals/services/my-goals.repository.js
- src/modules/goals/controllers/my-goals.controller.js
- src/modules/goals/routes/my-goals.routes.js
- test/my-goals.test.js
- test/my-goals.integration.test.js

Updated:

- src/modules/goals/routes/overview.routes.js - mount one personal read route.
- src/modules/goals/services/key-results.policy.js - reuse the existing projection.
- docs/goals-api.md - contract, compatibility and actual results.

Exactly nine approved files were changed. Existing Stage 01-07 work was preserved.
No commits or pushes were made for Stage 08. Work stops after Backend Stage 08.

---

Earlier stage documentation is preserved below.

# Backend Stage 07 - Goal Alignment Tree

`GET /api/goals/alignment?planId=<ObjectId>` uses the existing JWT middleware.
Only optional `planId` is accepted. The server reloads the active User, explicit
same-organization Employee and active company. Role labels in the JWT never grant
visibility. Legacy null-organization Employees cannot supply this read context.

The endpoint selects the first authorized Plan in binary name/ID order when
`planId` is omitted. All authorized Plans, including closed/archived Plans, are
returned as `{id,title,status}`. Missing and inaccessible requested Plans share
404 `PLAN_UNAVAILABLE`. With no authorized Plans, data is
`{planId:null,plans:[],goals:[]}`. An empty selected Plan returns its ID and no rows.

Success is `{success:true,data:{planId,plans,goals}}`. Each Goal has:
`id,title,description,planId,planTitle,scope,ownerName,status,approval,
reportedProgress,verifiedProgress,canViewDetails,aggregationMode,parentId,alignment`.
There are no internal organization IDs, raw inaccessible parent IDs/titles,
standalone reasons, Employee contacts or hidden descendant counts.

Identity, organizational policy, Plan selection, same-organization safe owner
joins and the Goal-specific visibility predicate run sequentially in one
read-only MongoDB snapshot transaction. A replica set or sharded deployment is
required; unsupported snapshot contexts return 503 `READ_CONTEXT_UNAVAILABLE`,
without a weaker fallback. This GET changes no lock counters, versions or data.

One complete authorized Plan dataset is loaded. The sentinel limit is 2,001:
up to 2,000 Goals succeed, larger datasets return 409 `HIERARCHY_LIMIT` rather
than truncate. No arbitrary parent fetch, ancestor expansion, pagination or
current creation-eligibility check is used. Query filtering occurs before rows
are loaded; the owner join excludes missing/null-org/foreign-org owners before
the cap.

Rows form a recursive forest in deterministic binary title/ID depth-first order.
Only actual visible direct links with a strictly broader parent scope survive:
organization < department < team < individual. Skipped levels and multiple roots
are supported; maximum depth is four. Historical links survive Goal
completion/cancellation, Plan closure and current membership changes.

| Alignment | Meaning |
| --- | --- |
| root | Organization Goal without a parent |
| aligned | Visible valid direct parent; only this state includes parentId |
| standalone | Lower scope with stored nonblank justification |
| unavailable | Actual parent absent from the authorized dataset |
| invalid | Self/same/narrower-scope link, organization parent, or missing standalone reason |

Non-aligned parent IDs are null. Invalid edges are detached for display, never
persistently repaired. Duplicate IDs, malformed rows and cross-Plan/organization
adapter records fail with 500 `INVALID_HIERARCHY`. Incomplete or mismatched read
adapter results fail with 409 `INCOMPLETE_HIERARCHY`.

Reported progress uses only an explicit finite stored `reportedProgress` in
0..100, otherwise null. Legacy `progress` and KR measurements are not renamed or
calculated here. Verified progress remains null until verification is supported.
Stored recognized aggregation mode is read-only; no child rollup is calculated.
Approval uses the existing restarted provenance normalization, including
positive business versions after KR edits.

Domain errors use `{success:false,code,message}`; malformed query is 400
`INVALID_QUERY`, denied identity/context is 401/403. Existing JWT middleware
retains its established authentication response. Responses use
`Cache-Control: private, no-store`. Unexpected failures use the existing global
error handler. No new mutations or frontend integration are included.

Validation: `node --test test/alignment.test.js` exercises isolated policy/graph
units. `GOALS_ALIGNMENT_TEST_URI` enables `test/alignment.integration.test.js`
against a distinct empty replica-set database ending in `_test`. It performs
real HTTP/JWT/Mongoose authorization, snapshot and read-only checks; it never
falls back to the application's MongoDB URI.

### Stage 07 verification completed on 2026-12-07

| Check | Actual result |
| --- | --- |
| Alignment unit suite (isolated/mocked adapters and graph projection) | 31/31 passed |
| Alignment real HTTP/JWT/Mongoose/MongoDB suite | 17/17 passed: 16 scenarios plus parent test |
| Complete backend suite, all seven database integration suites enabled | 354/354 passed; 0 failures, 0 skips |
| Whitespace validation | git diff --check passed |

The real database suite used an isolated MongoDB 8.2.3 replica set on localhost,
with a separate empty *_test database per integration suite. It covered
permissions, forged token roles, strict Employee mapping, null/foreign
organizations, owner privacy, historic relationships, malformed stored IDs,
the 2,000/2,001 boundary, concurrent snapshot consistency and unchanged database
documents/versions/lock counters. Test fixtures were removed afterward.
Unavailable snapshot/session behavior also has isolated unit coverage.
The supplied reference suite passed 18/18 during the earlier read-only
inspection; those supplied tests use mocked dependencies.

Reproduction: set GOALS_ALIGNMENT_TEST_URI plus GOALS_OVERVIEW_TEST_URI,
GOALS_PLANS_TEST_URI, GOALS_CREATE_PLAN_TEST_URI, GOALS_OBJECTIVES_TEST_URI,
GOALS_CREATE_OBJECTIVE_TEST_URI and GOALS_KEY_RESULTS_TEST_URI to distinct empty
replica-set *_test databases, then run:
`node --test --test-concurrency=1 --test-timeout=90000 --test-reporter=spec`.

Stage 07 changed exactly these ten files:

- src/modules/goals/services/alignment.service.js (new)
- src/modules/goals/services/alignment.repository.js (new)
- src/modules/goals/controllers/alignment.controller.js (new)
- src/modules/goals/routes/alignment.routes.js (new)
- test/alignment.test.js (new)
- test/alignment.integration.test.js (new)
- src/modules/goals/services/access.js (optional session support)
- src/modules/goals/services/readaccess.js (optional session support, sequential transaction reads)
- src/modules/goals/routes/overview.routes.js (existing router registration)
- docs/goals-api.md (this contract and actual results)

Existing uncommitted Stage 06 work was preserved. Frontend files, shared schemas,
global authentication/RBAC and unrelated modules were not changed. No commits
or pushes were made for Stage 07. Work stops at Backend Stage 07.

---

The earlier stage documentation is retained below.

# Backend Stage 06 — Goal Details and Key Result definitions

Stage 06 is implemented on the existing restarted Goal router. This section
supersedes older availability notes below: authorized Objective Details and KR
definition writes are now available. The legacy CRUD router remains unmounted.
No frontend files, global authentication/RBAC, organizational schemas or unrelated
modules were changed.

## Endpoints and request contract

All routes use the existing JWT authentication middleware:

| Method | Path | Success |
| --- | --- | --- |
| GET | /api/goals/objectives/:goalId | 200 |
| POST | /api/goals/objectives/:goalId/key-results | 201 |
| PATCH | /api/goals/objectives/:goalId/key-results/:krId | 200 |

Static /objectives/creation-options is registered before the parameter route.
POST and PATCH require the complete definition; PATCH replaces definition fields
only. Unknown fields, actuals, progress, identities and workflow overrides are
rejected.

```json
{
  "title": "Reduce authentication defects",
  "type": "decrease",
  "baseline": 20,
  "target": 5,
  "unit": "defects",
  "evidenceRequired": false,
  "expectedVersion": 1
}
```

Title: 1–160 trimmed JavaScript string units. Unit: 1–40. Baseline and target:
finite JSON numbers within +/-1e12. Increase requires target > baseline; decrease
requires target < baseline. Milestone requires baseline 0, target 1 and unit
"completion". evidenceRequired must be an explicit boolean; false means evidence
is optional. expectedVersion must be a positive safe integer.

Success is {success:true,data:GoalDetail}, extending the Stage 04 ObjectiveRow
with ownerId, planStatus, version, aggregationMode, authorized parent/alignment,
standaloneReason, keyResults and access.addKR. Key definitions include baseline,
target, evidenceRequired, nullable actuals/progress, hasCheckIns and canEdit.
The response is an explicit projection, never a Mongoose document. It excludes
tenant IDs, creator/account IDs, internal revisions, private Employee fields,
history contents and inaccessible parent IDs/titles. Responses are private/no-store.

Domain errors use {success:false,code,message}: 400 INVALID_KEY_RESULT,
404 GOAL_UNAVAILABLE/KR_UNAVAILABLE, 403 FORBIDDEN, and 409 STALE_VERSION or
MEASUREMENT_LOCKED. Existing authentication/identity errors retain the existing
middleware envelope. Unsupported transaction topology returns 503 through that
middleware. Unexpected failures retain sanitized 500 responses. A network/500
outcome does not establish that nothing was written; no idempotency or automatic
application-level write retry was added.

## Authorization and eligibility

The trusted detail loader reuses Stage 05's current database User-to-Employee
mapping and strict active singleton-company context. Null/foreign organization
identities and inconsistent mappings fail closed. JWT roles and frontend
capabilities never grant access.

Visibility and assignment management reuse Goal-owned relationship policy.
HR/admin can manage eligible company Goals. Actual authorized department heads,
team leads/managers and direct-report managers retain scope-specific authority;
non-organization accountable owners can manage their own eligible definitions.
Organization definition changes retain HR/admin authority. Role labels alone do
not grant unrelated management access. Active owner/account and valid membership
are required for writes. Wrong Goal/KR/Plan/tenant associations cannot mutate.

Writes require all of:

- A recognized restarted Goal with a supported positive business version,
  aggregationMode own_key_results, valid alignment/ancestry and owner membership.
- Goal lifecycle draft, Plan lifecycle draft or active.
- Approval not_submitted, changes_requested or rejected.
- A current expectedVersion and mutation authority.
- Complete known history, supported definitions and no historical check-in on
  any KR in the Goal.

Pending/approved, active/completed/cancelled, closed/archived, inconsistent,
legacy-unavailable and maximum-version records are read-only. Complete history
is grouped from Goal/KR references without filtering rejected/corrected records
or paging visible entries. Cached checkInCount is not authoritative. Orphaned or
mismatched history, missing counters, and unexplained current values lock writes.
A history-query failure cannot proceed to a write.

## Storage and migration

Reuse the existing Goal, GoalPlan, KeyResult and GoalCheckIn models/collections.

- API baseline/target map explicitly to KeyResult.startValue/targetValue.
- Add optional KeyResult.evidenceRequired WITHOUT a historical schema default.
  New writes always persist the supplied boolean.
- Expand the existing Goal.approval enum to recognize all five contract states,
  without adding any approval action.
- Add the nonunique GoalCheckIn index {organizationId:1,goalId:1}. Existing
  {keyResultId:1,sequence:1} remains unchanged.
- Preserve legacy 200-character storage limits; new definition requests use 160.
- No backfill, migration, new collection or historical rewrite runs.

Missing legacy evidence policy remains null/unavailable, not false. Legacy or
invalid definitions remain read-only. New KRs store the existing required
currentValue at baseline and checkInCount 0 for storage compatibility; that is not
an actual achievement. Their DTO reports reportedActual null, verifiedActual null,
reportedProgress 0 and verifiedProgress null. Adding/editing a definition creates
no check-in and does not approve, activate, complete or aggregate the Goal.
Existing historical measurement display is read-only; no new official check-in
or verification calculation is written.

## Atomicity and competing writers

The repository requires trusted loadAuthorizedDetail and withAuthorizedWrite
adapters. The existing Stage 05 transaction guard now accepts a module-owned
authorization proof, preserving its creation behavior.

The guard reads the proof, performs real internal revision increments in stable
order, reloads/rechecks it, then persists. It touches Organization, Plan
(writeVersion), actor/owner Users and Employees, supporting Department/Team
relationships, Goal/ancestors and existing KRs. Other guarded documents use __v;
business timestamps are suppressed for lock writes. Snapshot reads and no-op
updates are not used as substitutes for conflict protection.

Goal business-version CAS and the KR insert/update occur in the SAME active real
MongoDB transaction. Goal.version advances exactly once on success; internal
lock revisions are not business versions. Definition writes and guard revisions
roll back on failure. Success is returned only after the transaction commits.
Driver retries of definitely aborted transactions re-run authorization; there is
no application replay after an uncertain HTTP result.

Legacy KR create/edit service entry points delegate to this single implementation.
They require the canonical complete definition/evidence/version payload; old
partial/startValue payloads are rejected rather than implicitly upgraded.
Legacy lifecycle/material Goal edits and check-ins cannot operate on restarted
Goals. Existing legacy-only workflows remain unmounted and retain their existing
Plan lock. Plan closure races serialize through the same writeVersion document.

Goal owner/Plan/alignment associations remain immutable. Future submission,
approval, ownership-revision and first-check-in writers must participate in the
same guard and business-version protocol. Their workflows were not implemented.
Tests use a clearly identified test-only first-check-in writer to prove the
existing-KR race against actual MongoDB transactions; this is not a production
check-in endpoint.

Production writes require a transaction-capable replica set or sharded deployment.
Guard scope introduces company/Plan contention. The inherited company snapshot
and complete history metadata reads may need bounded indexed loading for large
organizations; no claim of production load testing is made.

## Read compatibility

Stage 04 lists and Stage 05 creation receipts now advertise authorized Details.
The Stage 01 overview retains its existing detail-link availability policy.
The shared approval projection recognizes supported restarted metadata across
positive safe business-version increments; version 2 after adding a KR no longer
loses not_submitted. Stray legacy approval fields still project null. No verified
progress is inferred from legacy reported values.

## Actual verification — 2026-12-07

| Check | Actual result |
| --- | --- |
| Supplied Stage 06 reference suite | 31/31 passed; mocked dependencies only |
| New Stage 06 unit suite | 39/39 passed |
| New Stage 06 actual HTTP/JWT/Mongoose/replica-set suite | 16/16 passed (15 cases plus parent test) |
| Entire backend suite with all six Goal integration databases enabled | 306/306 passed; 0 failures, 0 skips |
| Strengthened existing-KR first-history and membership-conflict cases | Stage 06 real DB suite passed again, 16/16 |
| JavaScript loading/syntax and Git whitespace checks | Passed |

The full run used Node 24.16.0, Mongoose 9.9.2 and a separate MongoDB 8.2.3
replica set named stage06 on 127.0.0.1:27186, with a new temporary data directory.
It did not use application MONGODB_URI or the running application database.

Each integration suite requires an explicit separate empty database ending
_test, refuses nonempty databases and removes its fixtures. Example:

```powershell
$env:GOALS_KEY_RESULTS_TEST_URI = 'mongodb://127.0.0.1:27186/goals_key_results_test?replicaSet=stage06'
node --test test/key-results.test.js
node --test --test-timeout=90000 test/key-results.integration.test.js
```

For the full run, also set GOALS_CREATE_OBJECTIVE_TEST_URI,
GOALS_OBJECTIVES_TEST_URI, GOALS_PLANS_TEST_URI, GOALS_OVERVIEW_TEST_URI and
GOALS_CREATE_PLAN_TEST_URI to distinct empty _test databases on that isolated
replica set. Then run:

```text
node --test --test-concurrency=1 --test-timeout=90000 --test-reporter=spec
```

Coverage includes authorization/cross-company isolation, all scopes/types,
safe projection, exact field validation, lifecycle/approval/history locks, wrong
KR associations, version conflicts, concurrent same-version writes, Plan closure
in both serialization orders, owner account/membership revocation, concurrent
first history on an existing KR, actual rollback after insert failure, legacy
bypass protection and Stages 01–05/unrelated-module regression.

Stage 06 files created:

```text
src/modules/goals/services/key-result.validation.js
src/modules/goals/services/key-results.policy.js
src/modules/goals/services/key-results.repository.js
src/modules/goals/services/key-results.service.js
src/modules/goals/controllers/key-results.controller.js
src/modules/goals/routes/key-results.routes.js
test/key-results.test.js
test/key-results.integration.test.js
```

Existing files modified:

```text
src/modules/goals/models/goal.js
src/modules/goals/models/keyresult.js
src/modules/goals/models/goalcheckin.js
src/modules/goals/services/create-objective.policy.js
src/modules/goals/services/create-objective.guard.js
src/modules/goals/services/create-objective.service.js
src/modules/goals/services/readaccess.js
src/modules/goals/services/objectives.repository.js
src/modules/goals/services/goalservice.js
src/modules/goals/routes/overview.routes.js
test/goals.test.js
test/create-objective.test.js
test/create-objective.integration.test.js
test/objectives.integration.test.js
docs/goals-api.md
```

No frontend integration, approval workflow, new check-in workflow, verification,
completion, child/weighted aggregation, Jira/Asana or Stage 07 work was added.

---

# Goals and OKRs API

## Stage 05 — Current draft Goal creation API

Stage 05 adds `GET /api/goals/objectives/creation-options` and
`POST /api/goals/objectives` to the existing restarted router. Existing overview,
Plan creation/list/detail and Objective listing remain mounted. The Stage 01–04
sections below describe their original availability; this section supersedes
their statements that Goal creation, proposals and department scope are unavailable.
The retained foundation CRUD router remains unmounted.

### Creation options

```text
GET /api/goals/objectives/creation-options?mode=assign&planId=PLAN_ID&scope=department&departmentId=DEPARTMENT_ID&ownerId=EMPLOYEE_ID
```

Only `mode`, `planId`, `scope`, `departmentId`, `teamId`, `ownerId` are accepted.
`mode` is required (`assign` or `propose`). Other values can be omitted or empty
while selecting. Nonempty IDs must be 24-character hexadecimal ObjectId strings;
IDs are canonicalized to lowercase. Values must be strings; repeated, object-shaped,
unknown and malformed parameters return 400. Scope is organization/department/team/individual.

HTTP 200 returns `{success:true,data:Options}`:

```json
{
  "plans": [{"id":"PLAN_ID","label":"Delivery"}],
  "scopes": [{"id":"department","label":"Department"}],
  "departments": [{"id":"DEPARTMENT_ID","label":"Engineering"}],
  "teams": [],
  "owners": [{"id":"EMPLOYEE_ID","label":"Accountable Employee"}],
  "parents": [{"id":"GOAL_ID","label":"Company objective","scope":"organization"}],
  "self": {"id":"ACTOR_EMPLOYEE_ID","label":"Authenticated Employee"},
  "access": {"assign":true,"propose":true}
}
```

Plan options are independently restricted to eligible company draft/active Plans.
Scope/unit/owner/parent choices depend on the selected Plan and applicable unit.
Parents additionally depend on the selected owner. No chosen or eligible Plan
produces empty downstream choices. Inaccessible and missing selections do not
disclose existence or titles. Options contain names and identifiers, never private
Employee/contact fields. Proposals use authenticated Employee identity even if an
owner selection is supplied in the advisory query. A mode without capability returns 403.
All options are advisory; POST reloads and revalidates eligibility.

### Create a draft

```json
{
  "mode": "assign",
  "planId": "PLAN_ID",
  "scope": "department",
  "title": "Deliver engineering requirements",
  "description": "Complete the agreed milestones.",
  "departmentId": "DEPARTMENT_ID",
  "ownerId": "EMPLOYEE_ID",
  "parentId": "GOAL_ID"
}
```

Only the fields above plus `teamId` and `standaloneReason` are accepted:

| Field | Validation |
| --- | --- |
| `mode` | Required `assign` or `propose` |
| `planId` | Required ObjectId; same company; draft or active Plan |
| `scope` | Required organization/department/team/individual |
| `title` | Required string; trimmed; 1–160 JavaScript string units |
| `description` | Optional string; trimmed; at most 2000; omitted becomes empty |
| `ownerId` | Required Employee ObjectId for assignment; must be omitted for proposals |
| `departmentId` | Required only for department scope; forbidden on other scopes |
| `teamId` | Required only for team scope; forbidden on other scopes |
| `parentId` | Optional single Goal ObjectId; incompatible with standalone reason |
| `standaloneReason` | Optional trimmed string; at most 1000; nonblank when standalone |

Organization Goals require neither parent nor reason and reject either when set.
Lower scopes require exactly one parent or standalone reason. Null identifiers are
invalid; omit optional fields. `propose` requires individual scope, derives the owner
from the authenticated User→Employee link, and rejects the presence of `ownerId`,
including null/empty overrides. Client organization, creator, role, lifecycle,
approval, progress, version, internal lock and alternate relationship fields are rejected.

HTTP 201 returns `{success:true,data:CreatedObjective}`. Its data is the same
13-field Stage 04 ObjectiveRow plus `ownerId`, `departmentId`, `teamId`, `parentId`,
`standaloneReason`, `aggregationMode` and business `version`. Owner and unit IDs
are server-resolved; team/individual department membership and individual team
membership are stored from actual relationships. Initial values are:

```json
{
  "status":"draft", "approval":"not_submitted",
  "aggregationMode":"own_key_results", "reportedProgress":0,
  "verifiedProgress":null, "version":1, "canViewDetails":false
}
```

Plan title and safe owner name come from the same authorized creation context.
No Goal details endpoint is enabled, so detail capability remains false. No Key
Results, submission, approval or activation is performed. Plan dates and check-in
grace do not independently open or close Goal creation.

### Authorization, cascading and read compatibility

Every request reloads the current active database User and its distinct linked
Employee. Require the active singleton company and an explicit matching Employee
organization, including HR/admin. Missing/null/foreign organization identities and
inconsistent reciprocal links fail closed; no legacy singleton fallback is used.
An active owner means a matching linked User with `status:active`; Employee has
no independent employment-active field. No global auth/RBAC changes are made.

| Assignment | Permission and owner eligibility |
| --- | --- |
| Organization | Company HR/admin; any eligible active company Employee |
| Department | HR/admin or department manager who actually heads that active department; owner belongs to or heads it |
| Team | HR/admin or manager/lead who actually leads the active team, or department manager who heads its active department; owner belongs to or leads the team |
| Individual | HR/admin or manager/lead with an actual direct-report, headed-department or led/managed-team relationship |
| Proposal | Active company Employee proposing only for themselves; valid membership |

Management role names alone grant no unrelated assignment authority. Arbitrary
RoleDefinition permissions are not an enforced account grant mechanism here.
Inactive, foreign, missing or inconsistent units cannot establish eligibility.

Allowed edges are organization→department/team/individual, department→team/individual,
and team→individual. Department→team checks actual `Team.departmentId`; individual
alignment checks the owner's actual department/team with consistent membership.
Parents require authorized visibility, the same Plan/company, draft/active status
and a structurally valid full ancestor chain. Cycles, missing ancestors, cross-boundary
ancestors, invalid unit relationships, same-scope and individual parents are rejected.
Corrupt legacy lower roots lacking a standalone reason cannot become new parents;
their records are not rewritten. Completed/cancelled parents cannot receive new alignment.

Plan, level, accountable owner, unit and parent references remain immutable.
Alignment never changes aggregation: reported progress still uses only own KRs.
Verification and decision counts retain unavailable/null semantics.

New department Goals are readable by administrators, the accountable owner and
actual members/head of the department. The shared restarted read adapter applies
that policy before UI 01 overview, UI 02 Plan counts and UI 04 rows/counts. Goal and
proposal capabilities use server-resolved authority on overview and Objective lists.
Stage 05 initial approval metadata projects as `not_submitted` and matches that
filter; legacy/unavailable approval remains null. Stray legacy approval fields and
verified progress never establish an approval or verification workflow.

### Storage, migration and concurrency

There is one existing `Goal` model/`goals` collection. API scope/owner/parent map
explicitly to `level`/`ownerEmployeeId`/`parentGoalId`; creator User maps to
`createdBy`. Add department level, immutable department/creator Employee/creation
mode fields, standalone reason and initial approval/aggregation/progress/version
metadata. New metadata has no schema defaults, so hydration does not assign legacy
policies or versions. The retained model title maximum remains 200 for compatibility.
No backfill or data migration runs. Shared organizational/Employee schemas are unchanged.
The added nonunique index is `{organizationId:1,departmentId:1,planId:1}`; review its
build with deployment sizing (existing Mongoose auto-index configuration still applies).

Creation requires a replica set or transaction-capable sharded MongoDB deployment.
The guarded writer loads a policy proof, performs real internal-version increments
on every dependency, reloads and repeats the proof, then inserts in the same session.
Locks include the company, Plan, actor/owner accounts and Employees, required units,
reporting relationships and all existing parent ancestors. The Plan uses existing
`writeVersion`; other dependencies use existing Mongoose `__v`. Business timestamps
are suppressed on guard writes. Internal revisions are not business versions and
are not exposed. No-op writes and snapshot reads alone are not substituted for locks.

Guards conflict with actual changes to those documents even when other modules
do not use the Goal guard. If the change commits first, the transaction retries
with fresh eligibility and rejects stale choices; if creation locks first, the
conflicting change waits until creation commits. All transaction operations are
sequential. Guard revisions and Goal insertion roll back together on failure.
Company/Plan writes serialize creation and introduce contention; keep transactions
short. Context reads currently load company metadata and the selected Plan's Goals;
very large organizations may require a bounded indexed candidate-query implementation.

Errors preserve `{success:false,message}` and existing middleware: 400 malformed
input, 401 missing/invalid authentication or inactive actor account, 403 ineligible
identity/assignment/alignment, 409 closed Plan/terminal parent or unresolved write
conflict, 503 unsupported transaction deployment, otherwise safe 500. Creation and
options use `Cache-Control: private, no-store`. There is no idempotency guarantee;
do not automatically retry POST after an uncertain outcome. Reconcile the authorized
list before another submission.

### Verification

```powershell
node --test test/create-objective.test.js
$env:GOALS_CREATE_OBJECTIVE_TEST_URI = 'mongodb://127.0.0.1:27185/goals_create_objective_test?replicaSet=stage05'
node --test test/create-objective.integration.test.js
node --test --test-concurrency=1 --test-timeout=90000
```

The first suite uses injected snapshots/models and is not database proof. The
integration suite uses real JWT middleware, HTTP, Mongoose persistence and MongoDB
transactions. It requires an explicit empty dedicated database ending `_test`,
separate from all other integration suites, and refuses standalone topology.
It never falls back to application `MONGODB_URI` and removes its fixtures afterward.
Without the explicit URI it reports a skip. Concurrency tests commit external
changes between eligibility reads and guard writes, testing real conflicts for Plan
closure, parent cancellation, owner disablement, membership/reporting/headship
revocation and ancestor corruption. Reverse-order overlap verifies waiting, and
post-insert failure verifies actual rollback of both Goal and guard revisions.

No frontend, approval engine, KR workflow, check-in, verification, configurable
aggregation, external integration or Stage 06 work is included.

### Stage 05 implementation verification — 2026-12-04

The complete suite passed **251 tests, 0 failures, 0 skips** with all five Goal
integration URIs configured to separate empty databases on an isolated local
MongoDB 8.2.3 replica set. Command:
`node --test --test-reporter=tap --test-concurrency=1 --test-timeout=90000`.
Runtime was Node.js 24.16.0. This includes actual HTTP/JWT/database persistence,
concurrent transaction conflicts, rollback and Stages 01–04 regression coverage;
injected unit tests are additional coverage, not a substitute for those checks.
The temporary server used a dedicated port/directory; application database data
was not used. Production deployment topology and data sizing remain deployment checks.

Actual Stage 05 files added:

```text
src/modules/goals/services/create-objective.validation.js
src/modules/goals/services/create-objective.policy.js
src/modules/goals/services/create-objective.guard.js
src/modules/goals/services/create-objective.repository.js
src/modules/goals/services/create-objective.service.js
src/modules/goals/controllers/create-objective.controller.js
src/modules/goals/routes/create-objective.routes.js
test/create-objective.test.js
test/create-objective.integration.test.js
```

Existing Stage 01–04/foundation files updated for Stage 05:

```text
src/modules/goals/models/goal.js
src/modules/goals/services/readaccess.js
src/modules/goals/services/objectives.repository.js
src/modules/goals/services/objectives.service.js
src/modules/goals/services/overviewqueries.js
src/modules/goals/routes/overview.routes.js
docs/goals-api.md
test/objectives.integration.test.js
test/overview.integration.test.js
test/plans.integration.test.js
test/goals.test.js
```

The pre-existing legacy HTTP test now explicitly mounts the retained CRUD router
in an isolated Express test harness; production still exposes only the restarted
router. Pre-existing edits to `src/app.js`, `goalplan.js` and the rest of the
uncommitted Stage 01–04 work were preserved.

## Stage 01 availability

The restarted Goal read APIs are `GET /api/goals/overview?planId=<ObjectId>`,
`GET /api/goals/plans`, and `GET /api/goals/plans/:planId`. Omit overview's
`planId` for all authorized Plans. Stage 03 also mounts `POST /api/goals/plans`
for authorized draft creation; Stage 04 adds `GET /api/goals/objectives`.
The legacy CRUD endpoints documented below
remain unmounted; their implementation is retained as foundation for later stages.

Overview requires the existing Bearer JWT, an active database account, and a
linked Employee whose non-null `organizationId` matches the configured company.
Database role and actual reporting/unit relationships determine visibility,
using existing Goal access rules with restarted read API restrictions: null-org and
foreign-org employees cannot grant relationship access or supply owner details.
Goals with missing/null-org/foreign-org owners, foreign/null organization links,
or unavailable Plans are excluded. No migration or shared authorization change
is performed. HR/admin still need an explicitly linked company Employee for
overview, even though legacy Goal services allow unlinked administrators.

The response is `{ success: true, data: OverviewData }`:

| Field | Meaning |
| --- | --- |
| `selectedPlanId` | Canonical lowercase ObjectId string, or `null` |
| `plans` | Complete authorized company Plan list; multiple active Plans allowed |
| `goals` | At most six authorized Goals, newest creation date then ID first |
| `summary.visibleObjectives` | Complete authorized Goal count in selected Plan context |
| `summary.myActiveGoals` | Active Goals owned by the authenticated Employee in that context |
| `summary.averageVerifiedProgress` | `null` until authoritative verification is supported |
| `summary.verifiedSampleSize` | `0` while verified values are unavailable |
| `summary.pendingDecisions` | `{ approvals: null, verification: null, completion: null }` |
| `access` | `createPlan` reflects the Stage 03 capability; other create/propose and decision-page capabilities remain `false` |

Plan rows contain `id`, `title` (from `name`), `startDate` and `endDate`
(`YYYY-MM-DD`, UTC), `status`, and `canViewDetails: true` now that Stage 02 Plan
details are available. Plan selection filters
Goals and summary counts, but retains the complete authorized Plan selector list.
Goal rows contain `id`, `planId`, `title`, `ownerName`, `scope` (from `level`),
`status`, `approval: null`, `reportedProgress`, `verifiedProgress: null`, and
`canViewDetails: false`. Goal detail capabilities remain false while Goal detail
routes are unmounted. Department Goals are not yet supported by the retained schema.

Reported progress reuses the existing mean of own KR percentages, including its
zero for a Goal with no KRs. KRs must match both Goal organization and Plan.
Reported values never become verified values. The proposed verified display mean
uses all available authoritative values in the complete selected population,
including legitimate zeroes and all lifecycle statuses; the sample size exposes
that denominator. No available verified values means a null mean and zero sample
size. This display statistic does not implement hierarchical aggregation.
Unknown decision counts are null, never invented zeroes.

All authorization and counts are server-derived. Request roles, employee IDs,
capabilities, preview limits and counts are ignored. Evidence, check-in notes,
descriptions, owner IDs and personal employee fields are excluded from the DTO.
Responses use `Cache-Control: private, no-store`. Errors use existing middleware:
400 malformed/repeated Plan selection, 401 missing/invalid login or unavailable
account, 403 missing/foreign/null-org Employee, 404 unavailable Plan, and 409
company setup missing. Unexpected failures retain the existing safe error mapper.

Run projection and mocked controller/route tests with:

```powershell
node --test test/overview.test.js
```

Run real HTTP/Mongoose tests only against an **empty dedicated test database**:

```powershell
$env:GOALS_OVERVIEW_TEST_URI = 'mongodb://127.0.0.1:27183/goals_overview_test'
node --test test/overview.integration.test.js
npm.cmd test
```

The integration suite never falls back to `MONGODB_URI`, requires a database name
ending in `_test`, refuses non-empty databases, and removes its own fixture
documents afterward. Without the explicit test URI it reports a skip. Standalone
MongoDB is sufficient for these read-only tests; production legacy writes still
require transactions. The restart baseline has one failing legacy Goal HTTP test
because the CRUD router is unmounted. Stage 01 deliberately preserves that state.

## Stage 02 — Goal Plans read APIs

Both Plan endpoints use the existing `/api/goals` router and Bearer JWT
authentication. The server reloads the account role/status and User→Employee
link. Every actor, including HR/admin, needs an Employee with an explicit matching
company organization. Missing/null/foreign organization membership is rejected
with 403; disabled/missing accounts and activation-purpose tokens are rejected
with 401. Company setup must exist (409 otherwise). Client role, organization,
employee, capability and count fields do not establish scope.

Existing Plan policy permits company members to read all company Plans, including
draft/closed/archived Plans and Plans with no Goals visible to that actor. Actual
reporting/team relationships restrict Objective counts, not Plan visibility.
The shared strict read policy is confined to the Goal module; legacy access,
authentication and shared organizational schemas are unchanged.

### List

`GET /api/goals/plans?search=banking&status=active&page=1&limit=6`

| Query | Rules |
| --- | --- |
| `search` | Optional literal case-insensitive substring of stored `name` or `description`; max 120 characters; surrounding whitespace trimmed |
| `status` | `all` (default), `draft`, `active`, `closed`, `archived` |
| `page` | Positive integer, default 1, maximum 100000 |
| `limit` | Positive integer, default 6, maximum 100 |

Repeated query values and invalid filters/pagination return 400. Regular expression
characters in search are escaped. Results sort by stored Plan name then `_id`,
using MongoDB's deterministic simple/binary collation. Lifecycle is read from
storage and never inferred from today's date. Multiple active/overlapping Plans
are retained.

The response is `{ success: true, data: PlanList }`:

```json
{
  "success": true,
  "data": {
    "plans": [{
      "id": "0123456789abcdef01234567",
      "title": "Banking",
      "description": "Delivery plan",
      "startDate": "2027-01-01",
      "endDate": "2027-06-30",
      "status": "active",
      "visibleObjectives": 8,
      "canViewDetails": true
    }],
    "summary": { "total": 6, "draft": 1, "active": 3, "closed": 1, "archived": 1 },
    "pagination": { "page": 1, "limit": 6, "total": 1 },
    "access": { "createPlan": false }
  }
}
```

Summary counts cover the complete authorized Plan population before search,
status filtering and pagination. `pagination.total` counts all filtered matches
before pagination. An out-of-range page returns empty rows without changing those
counts. Empty populations return zero counts.

`visibleObjectives` counts all authorized Goals for each returned Plan, including
every lifecycle status. Counts use company scope, existing Goal visibility, and
an owner lookup excluding missing/null-org/foreign-org Employees. They do not use
overview's preview or raw company-wide Goal totals. A supported query with no
visible Goals returns zero; failure is not silently converted into zero or null.
Filtering, pagination and summary counts execute in MongoDB, and a single grouped
Goal query serves the returned page without per-Plan count queries.

### Detail

`GET /api/goals/plans/:planId` returns `{ success: true, data: PlanDetail }`.
The DTO contains the same row fields plus:

```json
{ "approvalRequired": null, "graceDays": null, "version": null }
```

Legacy Plans without these fields continue to return null. Since Stage 03,
explicitly stored policy and business-version values are returned for new Plans.
Neither Mongoose `__v` nor the transactional `writeVersion` lock is exposed as a
business version. No legacy approval exemption or zero-day grace period is
invented. Dates map stored UTC
dates to `YYYY-MM-DD`, and IDs are canonical lowercase ObjectId strings.

Malformed IDs return 400. Missing, foreign-organization and null-organization
Plans all return the same 404 envelope. Both reads use
`Cache-Control: private, no-store` and existing error middleware. The DTO excludes
organization/creator IDs, internal locks, timestamps and private Goal details.

`access.createPlan` now reflects the Stage 03 server capability described below.
Overview sets Plan `canViewDetails` to true; Goal detail permissions and other
workflow capabilities remain false. Plan editing and lifecycle mutation routes
remain unmounted. There is no live frontend integration.

### API and test commands

With the backend running and a token from the existing login flow:

```powershell
curl.exe -H "Authorization: Bearer YOUR_TOKEN" "http://localhost:5001/api/goals/plans?search=banking&status=active&page=1&limit=6"
curl.exe -H "Authorization: Bearer YOUR_TOKEN" "http://localhost:5001/api/goals/plans/PLAN_OBJECT_ID"
```

Use your configured server port if different. Run adapted reference/unit tests:

```powershell
node --test test/plans.test.js test/overview.test.js
```

For real integration checks, start an isolated local MongoDB instance and specify
two separate empty databases ending in `_test`:

```powershell
$env:GOALS_PLANS_TEST_URI = 'mongodb://127.0.0.1:27183/goals_plans_test'
$env:GOALS_OVERVIEW_TEST_URI = 'mongodb://127.0.0.1:27183/goals_overview_test'
node --test test/plans.integration.test.js test/overview.integration.test.js
npm.cmd test
```

The Plan suite never falls back to application `MONGODB_URI`, refuses non-empty
databases and removes its own fixture documents. Missing opt-in URIs produce
explicit skips, not a claim of real database verification. Standalone MongoDB
suffices for these read APIs; no database package, migration or schema change is
required. The pre-existing legacy CRUD HTTP test still fails because its router
remains intentionally unmounted.

## Stage 03 — Create a draft Goal Plan

`POST /api/goals/plans` uses the existing router, model and Plan service/repository.
It is the only mounted creation endpoint; the legacy `/api/goal-plans` router
remains unmounted. Only these six JSON fields are accepted:

```json
{
  "title": "Banking Application Delivery",
  "description": "Deliver the banking application.",
  "startDate": "2027-01-01",
  "endDate": "2027-06-30",
  "approvalRequired": true,
  "graceDays": 5
}
```

| Field | Approved validation |
| --- | --- |
| `title` | Required string; trim; 1–120 characters after trimming; maps to stored `name` |
| `description` | Optional string; trim; max 2000 characters; omitted becomes empty string |
| `startDate`, `endDate` | Required real calendar dates in `YYYY-MM-DD`, years 0001–9999; end must be on/after start |
| `approvalRequired` | Boolean `true` only; omitted defaults to true for the new Plan |
| `graceDays` | Integer 0–365; omitted defaults to zero for the new Plan |

Equal dates, overlapping periods and duplicate titles are permitted. Text limits
use JavaScript string length. Dates are explicitly converted to UTC midnight.
Wrong types, nulls, impossible dates, approval bypasses, and unknown fields return
400 before persistence. Clients cannot set IDs, organization, creator, role,
status, version, progress or internal write locks. The new API's 120-character
title limit leaves the existing model's 200-character capacity intact for legacy
compatibility.

### Creation permission and response

Each request resolves the current database User, linked Employee and configured
singleton company through the existing Goal policy. A module-owned capability
requires an active account, a valid User ID, a matching User→Employee link,
explicit matching Employee organization, and the existing HR/admin Plan
administration permission. JWT/request role labels alone never grant permission.
Unlinked, null-org or foreign-org administrators are denied. Management roles,
team leads and department heads have no enforced Plan creation grant yet and are
denied; no global RBAC or RoleDefinition enforcement is introduced here.

The same capability drives `access.createPlan` in overview and Plan list, and is
checked again inside persistence. Existing authentication errors remain 401;
missing capability or unsafe Employee scope returns 403; missing company setup
returns the existing 409. Errors use the existing `{success:false,message:...}`
convention and middleware. No new error-code protocol is introduced.

One insert into `goalPlans` sets server-derived `organizationId` and `createdBy`
(a User reference), `status: "draft"`, `approvalRequired: true`, supplied/default
grace days, and initial **business `version: 1`**. No secondary business records
are created. The stored approval requirement is a policy for later Goal workflows;
this stage does not implement the approval workflow itself. Grace days do not
activate, extend or reopen any lifecycle operation.

After successful persistence, HTTP 201 returns the same PlanDetail shape as Stage
02, including `visibleObjectives: 0`, `canViewDetails: true`, policy fields and
business version. The response is projected from the inserted document without a
post-write database query. The created ID works in authorized list, detail and
overview reads immediately. Database internals, creator/organization IDs,
timestamps, `__v` and `writeVersion` are excluded. Responses are private/no-store.

The existing schema now has optional `approvalRequired`, `graceDays` and `version`
fields, **without schema defaults**. No migration runs and no old document is
updated or silently assigned policies during reads/hydration. Missing legacy
values remain null in PlanDetail. Existing policy/version fields on new Plans
are independent of Mongoose's version key and the transactional write lock.

### Submission and retry policy

This endpoint does not provide server-side idempotency or exactly-once creation.
Repeated identical requests may create distinct Plans. Automatic retries must
remain disabled. A timeout, connection failure, unexpected response or HTTP 500
can occur after persistence; it must not be treated as proof that no Plan exists.
Check the authorized list and reconcile the result before submitting again.
Titles and periods are not unique identifiers for that reconciliation.

Before automatic retries can be supported, implement durable idempotency scoped
to organization, actor and request key, with a payload fingerprint, unique key
constraint, and atomic persistence of the Plan and replayable result. Reusing a
key with a different payload must be rejected, and retention/concurrent-request
behavior must be defined. That infrastructure is outside this stage.

### Create and test commands

With the backend running on your configured port:

```powershell
$headers = @{ Authorization = 'Bearer YOUR_TOKEN' }
$body = @{
  title = 'Banking Application Delivery'
  description = 'Deliver the banking application.'
  startDate = '2027-01-01'
  endDate = '2027-06-30'
  approvalRequired = $true
  graceDays = 5
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://localhost:5001/api/goals/plans' -Headers $headers -ContentType 'application/json' -Body $body
```

Use the returned `data.id` with `GET /api/goals/plans/:planId`. Run adapted unit
tests and real integration tests against three separate empty `_test` databases:

```powershell
node --test test/create-plan.test.js
$env:GOALS_CREATE_PLAN_TEST_URI = 'mongodb://127.0.0.1:27183/goals_create_plan_test'
$env:GOALS_PLANS_TEST_URI = 'mongodb://127.0.0.1:27183/goals_plans_test'
$env:GOALS_OVERVIEW_TEST_URI = 'mongodb://127.0.0.1:27183/goals_overview_test'
node --test test/create-plan.integration.test.js test/plans.integration.test.js test/overview.integration.test.js
npm.cmd test
```

The creation integration suite never uses the application database URI, refuses
non-empty test databases, and removes its fixture and created Plan documents.
Without its explicit test URI, the suite reports a skip. Standalone MongoDB is
sufficient for the single-document creation operation. No activation, editing,
closure, archiving, frontend changes or live frontend integration are included.

Stage 03 changes the GoalPlan model, `create-plan.validation.js`, the existing
Plan service/repository/controller/routes, `readaccess.js`, overview route wiring
and creation capability, the two prior integration suites, this API document, and
adds `test/create-plan.test.js` and `test/create-plan.integration.test.js`.

## Stage 04 — Objectives listing (read only)

`GET /api/goals/objectives` is registered on the existing Goal router. It reuses
the existing Goal model, strict restarted access resolver, authorized Goal query
stages and reported-progress helpers. The incompatible legacy `/api/goals` list
router remains unmounted. This stage adds no schema, collection, index, migration,
Objective mutation or detail endpoint.

### Query and response

```text
GET /api/goals/objectives?search=engineering&planId=all&scope=individual&status=active&approval=unavailable&page=1&limit=5
```

| Parameter | Accepted values |
| --- | --- |
| `search` | Literal case-insensitive title or authorized owner display-name substring; max 120 characters before trimming |
| `planId` | `all` (default), or a valid ObjectId; canonicalized to lowercase |
| `scope` | `all` (default), `organization`, `department`, `team`, `individual` |
| `status` | `all` (default), `draft`, `active`, `completed`, `cancelled` |
| `approval` | `all` (default), `not_submitted`, `pending`, `approved`, `changes_requested`, `rejected`, `unavailable` |
| `page` | Integer 1–100000; default 1 |
| `limit` | Integer 1–100; default 5 |

Only these keys are accepted. Unknown keys (including client identity/organization
or role), repeated values, arrays, object-valued filters, malformed IDs and
invalid enums/pagination return 400. Search characters such as `.*` and `[Q]`
are escaped rather than executed as regular expressions. Descriptions and Plan
titles are not search fields. Sorting uses Objective title then `_id`, with
MongoDB simple/binary collation for deterministic pagination.

HTTP 200 returns `{success:true,data:ObjectiveList}`:

```json
{
  "success": true,
  "data": {
    "objectives": [{
      "id": "0123456789abcdef01234567",
      "title": "Build API",
      "description": "Authorized objective summary",
      "planId": "1123456789abcdef01234567",
      "planTitle": "Banking",
      "scope": "individual",
      "ownerName": "Kavitha Owner",
      "status": "active",
      "approval": null,
      "reportedProgress": 50,
      "verifiedProgress": null,
      "canViewDetails": false
    }],
    "plans": [{ "id": "1123456789abcdef01234567", "title": "Banking" }],
    "summary": { "total": 14, "active": 8, "draft": 2, "completed": 2, "cancelled": 2 },
    "pagination": { "page": 1, "limit": 5, "total": 1 },
    "access": { "createGoal": false, "proposeGoal": false }
  }
}
```

The example illustrates the shape, not preloaded application data. Each Objective
contains exactly these 13 fields. The response maps `level` to `scope`, Plan
`name` to `planTitle`, and an authorized Employee's first/last names to
`ownerName`. It includes the authorized Goal description but excludes owner IDs,
personal/contact fields, Plan descriptions, evidence, KR details, creator and
organization IDs, internal versions and raw Mongoose documents.

Summary counts cover the complete authorized Goal population before **all**
filters, including Plan selection and search. `pagination.total` counts filtered
matches before slicing. An out-of-range page returns empty rows with unchanged
totals. The independent Plan options list includes every authorized company Plan,
including Plans with zero visible Objectives; it does not shrink with filters.

### Access and unavailable features

Every request authenticates and reloads the active database User and linked
Employee using the approved Goal adapter. Explicit matching company membership
is required, including for HR/admin. Existing direct-report, department-head and
team-lead relationships determine Goal visibility; role labels alone do not grant
access to unrelated units. Foreign, missing and null-org actors fail closed.
Shared legacy organization helpers remain unchanged.

Authorization precedes search, counts and paging. Goals with inaccessible,
missing, null-org or foreign-org Plans or owners are excluded from the entire
population. Plan options use the separate approved Plan policy. A valid but
inaccessible/nonexistent Plan filter returns a successful empty filtered page,
with the complete authorized summary and Plan options unchanged; it does not
confirm whether that Plan exists. This is deliberately different from Plan detail
and overview's selected-Plan errors.

Department is accepted as a canonical DTO/filter value, but the current Goal
schema supports organization/team/individual only. Normal current-schema data
therefore produces no department rows. No departmental creation, cascading or new
departmental visibility grant is added; those remain Stage 05 dependencies.

`approval` always returns null until independent Goal approval is implemented.
Stage 03's Plan `approvalRequired` flag does not establish a Goal approval state.
Recognized concrete approval filters currently match nothing;
`approval=unavailable` matches null, including active and completed Goals.
Unknown approval enum values return 400.

`reportedProgress` reuses the existing mean of a Goal's own KR percentages,
including the existing zero convention for no KRs. KRs must match organization,
Goal and Plan. No additional rounding, progress engine or parent aggregation is
introduced. Non-finite/unavailable progress projects to null; legitimate zero
stays zero. Raw legacy `progress`, approval and verified fields are not used as
proof of approval or verification. `verifiedProgress` remains null for every row.

Objective creation, proposals and details remain unmounted, so `createGoal`,
`proposeGoal` and `canViewDetails` are false. Read access is not a mutation grant.
Approval, check-ins, verification, aggregation and completion workflows remain
future stages. There is no frontend edit or live integration.

Responses use private/no-store caching and existing middleware/envelopes.
Authentication failures are 401; denied Employee scope is 403; missing company
setup retains the existing 409; unexpected failures use the safe error mapper.
Database filtering, summaries, filtered counts and pagination use an authorized
aggregation. One bounded KR query serves the page without per-Objective queries.
Summary, total and rows share the aggregation execution; Plan options and KR
values follow separate existing database reads. No cross-collection transactional
snapshot is promised.

### API and test commands

With the backend running on your configured port and an existing login token:

```powershell
curl.exe -H "Authorization: Bearer YOUR_TOKEN" "http://localhost:5001/api/goals/objectives?scope=individual&status=active&approval=unavailable&page=1&limit=5"
node --test test/objectives.test.js
```

For real HTTP/Mongoose tests, run an isolated local MongoDB instance and set four
separate empty `_test` databases:

```powershell
$env:GOALS_OBJECTIVES_TEST_URI = 'mongodb://127.0.0.1:27183/goals_objectives_test'
$env:GOALS_CREATE_PLAN_TEST_URI = 'mongodb://127.0.0.1:27183/goals_create_plan_test'
$env:GOALS_PLANS_TEST_URI = 'mongodb://127.0.0.1:27183/goals_plans_test'
$env:GOALS_OVERVIEW_TEST_URI = 'mongodb://127.0.0.1:27183/goals_overview_test'
node --test test/objectives.integration.test.js
npm.cmd test
```

The Objective suite never falls back to application `MONGODB_URI`, refuses
non-empty databases and cleans up its own fixtures. Without the explicit URI it
reports a skip. Tests cover actual JWT/DB roles, Employee mapping, null/foreign
organizations, reporting/unit visibility, literal and combined filters,
pagination-independent counts, inaccessible Plan IDs, safe DTOs, progress
semantics, cross-stage consistency and unchanged stored documents. The known
legacy CRUD HTTP test still fails because that router remains unmounted.

Stage 04 adds `objectives.routes.js`, `objectives.controller.js`,
`objectives.service.js`, `objectives.repository.js`, `test/objectives.test.js` and
`test/objectives.integration.test.js`; it updates the existing Goal router in
`overview.routes.js` and this API document. No other source files are changed by
this stage.

## Retained foundation reference (unmounted APIs)

An objective is called a **goal** in this API. A goal plan groups organization,
team, and individual goals for a dated period. Each goal contains measurable key
results. Check-ins record changes to those measurements.

## Setup

- Start the backend with `npm.cmd run dev`. The default API base is
  `http://localhost:5000/api`.
- MongoDB must support transactions: use MongoDB Atlas or a local replica set.
  A standalone MongoDB server can serve reads but cannot perform the transactional
  goal writes. This is the same requirement as reporting-hierarchy assignments.
- Set up the company with the existing organization API first. Teams, reporting
  relationships, and employee accounts use the existing organization/auth modules.
- Get a login token from `POST /api/auth/login`. Every endpoint below requires
  `Authorization: Bearer <token>` and JSON bodies use `Content-Type: application/json`.
- The server rechecks the current account status and role in MongoDB. Disabled
  accounts and activation tokens cannot use this module.

No additional environment variables or npm dependencies are needed. Collections
are `goalPlans`, `goals`, `keyResults`, and `goalCheckIns`; Mongoose manages them.
No existing employee records are migrated. As elsewhere in this single-company
backend, legacy employees with a null organization link belong to the company.

## Permissions

| Account | Read | Create/update |
| --- | --- | --- |
| HR/admin | All plans and goals in the company | Plans and all goals |
| Department manager | Organization goals, own team goals, goals in headed departments/led teams, and own/direct-report individual goals | Team goals in headed departments/led teams, and own/managed individual goals |
| Tech lead | Organization goals, own/led team goals, and own/managed individual goals | Led team goals and own/managed individual goals |
| Employee | Plans, organization goals, own team's goals, and own individual goals | Own individual goals and their key results/check-ins |

Managers and tech leads get access from actual `Department.headEmployeeId`,
`Team.teamLeadEmployeeId`, and `Employee.managerId` relationships. A role alone
does not grant access to unrelated teams. Department-head permissions require the
department-manager role. Team-lead permissions require tech-lead or
department-manager role. Inactive teams/departments do not grant management access.
Direct-report access is one reporting level, not recursive.

Non-HR/admin accounts must have a linked employee profile. Every goal owner must
be an existing employee in the company with an active linked user account.
Organization goals require HR/admin to manage them, even when someone else owns
the goal. Team goals require a team manager to manage them. Individual owners can
manage their own individual goals.

## Endpoints

Paths below are relative to `/api`.

| Method | Path | Result |
| --- | --- | --- |
| POST | `/goal-plans` | Create a draft plan (HR/admin) |
| GET | `/goal-plans` | List plans |
| GET | `/goal-plans/:id` | Read a plan |
| PATCH | `/goal-plans/:id` | Edit a plan or change status (HR/admin) |
| POST | `/goals` | Create a draft goal |
| GET | `/goals` | List visible goals, key results, and calculated progress |
| GET | `/goals/:id` | Read a visible goal and its key results |
| PATCH | `/goals/:id` | Edit title/description or change status |
| GET | `/goals/:id/children` | List visible direct children |
| POST | `/goals/:id/key-results` | Add a key result |
| PATCH | `/key-results/:id` | Edit a key result definition |
| POST | `/key-results/:id/check-ins` | Record a progress measurement |
| GET | `/key-results/:id/check-ins` | List progress history, newest sequence first |

Creates return `201`; reads and updates return `200`. Every success contains
`success: true`. Single resources are under `plan`, `goal`, or `keyResult`.
Lists use `plans`, `goals`, or `checkIns`, with:

```json
{ "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
```

All lists accept `page` and `limit` (default 1/20, maximum limit 100).
Plan lists accept `status`. Goal lists accept `planId`, `level`, `status`,
`ownerEmployeeId`, `teamId`, and `parentGoalId`. Filters narrow the caller's
visibility; they never expand it. Children lists accept the same filters and
pagination, with the parent fixed by the path. Goal details and list items include
their own `keyResults`, calculated `progress`, and `isOverdue`.

## Walkthrough

Use the IDs returned by each response in the next request. IDs below in angle
brackets are placeholders. `ownerEmployeeId` is an employee ID, not a user ID.

### 1. Create a goal plan as HR/admin

`POST /api/goal-plans`

```json
{
  "name": "Q1 2027",
  "description": "First-quarter goals",
  "startDate": "2027-01-01",
  "endDate": "2027-03-31"
}
```

Dates must be valid `YYYY-MM-DD` calendar dates; end must not precede start.
Name is required (1–200 characters); description is optional (up to 2000).
Plans start as draft. Activate with:

`PATCH /api/goal-plans/<planId>`

```json
{ "status": "active" }
```

Plan lifecycle is `draft -> active -> closed -> archived`. Date changes are
allowed only in draft. Closed plans preserve history and can only be archived;
archived plans cannot change. Closing a plan freezes its goals and check-ins; it
does not mark unfinished goals as completed. Closing does not require every goal
to be finished. An HR/admin may edit a plan's name/description before closure.

### 2. Create an objective

`POST /api/goals`

```json
{
  "planId": "<planId>",
  "title": "Improve my ticket handling",
  "description": "Resolve customer issues efficiently",
  "level": "individual",
  "ownerEmployeeId": "<employeeId>",
  "parentGoalId": "<teamGoalId>"
}
```

Required: `planId`, `title` (1–200 characters), `level`, `ownerEmployeeId`.
Optional: description (up to 2000), `parentGoalId`, `teamId`.
Omit `parentGoalId` or use null for an independent goal.

- `organization` goals have no team and are created by HR/admin.
- `team` goals require an active `teamId`; the owner must belong to or lead it.
- `individual` goals derive their team from the owner employee. A supplied team
  must match that employee's team; teamless employees can have individual goals.
- Cascading allows organization -> team, organization -> individual, and team ->
  individual in that same team. Parent and child must use the same plan.
- Completed/cancelled parents cannot receive new child goals.
- Plan, owner, level, team, and parent links cannot be edited after creation.
  This keeps historical ownership and prevents circular relationships. Cancel an
  incorrectly assigned goal and create a replacement.

Goal dates inherit the plan dates. An unfinished goal becomes `isOverdue: true`
after the plan end date, interpreted as inclusive through the end of that UTC
calendar day. Date boundaries do not automatically activate or close a plan;
HR/admin controls its lifecycle.

### 3. Add measurable key results

`POST /api/goals/<goalId>/key-results`

```json
{
  "title": "Resolve 100 customer tickets",
  "type": "increase",
  "unit": "tickets",
  "startValue": 0,
  "targetValue": 100
}
```

Supported measurements:

| Type | Example | Validation |
| --- | --- | --- |
| `increase` | Tickets from 0 to 100 | Target must exceed start |
| `decrease` | Response hours from 48 to 24 | Target must be below start |
| `milestone` | Complete a training course | Start 0, target 1; filled automatically |

Title and type are required. Numeric metrics also require start and target.
Unit is optional, up to 40 characters. Measurements must be finite JSON numbers
between -1e12 and 1e12; numeric strings are rejected. Current value initially
equals the starting value.

Use `PATCH /api/key-results/<id>` with title, unit, type, startValue, or targetValue.
Before the first check-in, a definition change resets the current value to the
starting value. After the first check-in, type/start/target are locked to preserve
the meaning of past measurements; title/unit can still change. Milestone
definitions must use start 0 and target 1, including when changing metric type.
Never send `currentValue`, `progress`, or `checkInCount` to this endpoint.

### 4. Activate the goal

`PATCH /api/goals/<goalId>`

```json
{ "status": "active" }
```

The goal's plan must already be active. Goals can be prepared in a draft plan,
but check-ins require both plan and goal to be active.

### 5. Record progress

`POST /api/key-results/<keyResultId>/check-ins`

```json
{ "value": 50, "note": "Resolved 50 tickets so far" }
```

`value` is the new absolute measurement, not an increment. Notes are optional
(up to 2000 characters). Milestones accept only `0` or `1`. Numeric values may
exceed targets or regress for corrections; displayed progress stays within 0–100%.

Response shape:

```json
{
  "success": true,
  "checkIn": {
    "keyResultId": "<keyResultId>",
    "previousValue": 0,
    "value": 50,
    "note": "Resolved 50 tickets so far",
    "sequence": 1,
    "updatedBy": "<logged-in-userId>"
  },
  "keyResult": {
    "currentValue": 50,
    "progress": 50,
    "checkInCount": 1
  },
  "goalProgress": 50
}
```

Actual documents also include IDs, relationship fields, definitions, and timestamps.
The backend sets author, previous value, sequence, and time. Check-ins are
append-only through this API: corrections are new check-ins, not history edits.
Current measurement and history commit together in a transaction. All mutations
within a plan take a shared plan lock so closure and completion cannot race with
an in-flight check-in. Concurrent check-ins are sequenced in commit order.

### 6. Complete or cancel a goal

Goal lifecycle is `draft -> active -> completed`, with cancellation from draft
or active. To complete, send `{"status":"completed"}` to the goal PATCH endpoint.
Every key result must actually reach its target and at least one must exist.
Completing is explicit, not automatic when measurements reach 100%.

Completed/cancelled goals cannot receive edits, additional key results, or
check-ins. HR/admin or an authorized manager other than the owner can reopen one
with a separate `{"status":"active"}` request while the plan is active.
An owner cannot reopen their own completed/cancelled goal unless HR/admin.
Cancellation and plan archival preserve history; there are no delete endpoints.

## Progress calculation

For numeric metrics:

```text
((currentValue - startValue) / (targetValue - startValue)) * 100
```

The formula handles both increasing and decreasing targets. For 48 -> 24 hours,
36 hours is 50%. Displayed values are clamped to 0–100 and rounded to two decimal
places. Milestones are 0% or 100%. A goal's progress is the equally weighted mean
of its own key results; without results it is 0%. Completion checks actual target
achievement, so rounding a near-target value to 100% does not complete a goal.

Parent links express alignment. Child goal percentages do not feed into a
parent's percentage. This avoids counting work twice and lets each organization
objective have its own measurable business outcomes.

## Frontend request example

```js
const response = await fetch('http://localhost:5000/api/goals?planId=' + planId, {
  headers: { Authorization: `Bearer ${token}` },
});
const data = await response.json();
if (!response.ok) throw new Error(data.message || 'Unable to load goals');
// Render data.goals and data.pagination.
```

Use your current login token on each request. For POST/PATCH, add
`'Content-Type': 'application/json'` and `body: JSON.stringify(values)`.
Match the backend `FRONTEND_URL` to your frontend origin for CORS.

## Errors and verification

| Status | Meaning |
| --- | --- |
| 400 | Invalid fields, IDs, dates, targets, filters, or relationships |
| 401 | Missing/invalid token, activation token, disabled/missing account |
| 403 | Account lacks management access or needs a linked employee profile |
| 404 | Resource missing or goal outside the caller's visibility |
| 409 | Organization not set up, locked lifecycle state, or premature completion |
| 500 | Database/server failure; inspect backend logs |

Errors use the existing `message` response field. Unknown body fields are rejected,
including client-supplied organization IDs, author IDs, or calculated percentages.

Run `npm.cmd test`. Goal tests exercise the real services and local HTTP routes
with mocked database queries/transactions, including access, validation,
calculation, cascading, lifecycle, and check-in sequencing. They do not connect
to or modify the configured MongoDB database. Transaction rollback/concurrent
write behavior should also be verified against a dedicated replica-set test
database before deployment.

This version does not add approvals, weighted key results, automatic parent
rollups, reminders, attachments, or performance-review-cycle links. Goal plans
remain separate from review cycles; those can be linked when reviews are built.
