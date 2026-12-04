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
