export type Scope = 'organization' | 'department' | 'team' | 'individual';
export type Status = 'draft' | 'active' | 'completed' | 'cancelled';
export type Choice = { id: string; title: string };
export type Query = { planId: string; scope: Scope | 'all'; status: Status | 'all'; departmentId: string; teamId: string; search: string };
export type ProgressStat = { average: number | null; available: number; eligible: number };
export type Summary = { total: number; draft: number; active: number; completed: number; cancelled: number; completionRate: number | null; reported: ProgressStat; verified: ProgressStat; verificationIncomplete: number; verificationUnknown: number };
export type Row = { id: string; title: string; planId: string; planTitle: string; scope: Scope; status: Status; ownerName: string | null; department: Choice | null; team: Choice | null; reportedProgress: number | null; verifiedProgress: number | null; verificationIncomplete: boolean | null; canViewDetails: boolean; canViewHistory: boolean };
export type Group = { id: string | null; title: string; summary: Summary };
export type Report = { asOf: string; query: Query; options: { plans: Choice[]; departments: Choice[]; teams: Choice[] }; summary: Summary; scopes: Group[]; departments: Group[]; teams: Group[]; rows: Row[]; canExport: boolean };
export interface ReportAdapter { get(query: Query, signal: AbortSignal): Promise<Report>; exportCsv(query: Query, signal: AbortSignal): Promise<Blob> }
type Immutable<T> = T extends readonly (infer U)[] ? readonly Immutable<U>[] : T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T;
// Internal future boundary only: not a report DTO, stored snapshot, publisher,
// consumer implementation, rating calculation, or permission to write Reviews.
// Runtime immutability and authorized employee/period publication require
// a separately approved integration; TypeScript readonly alone is insufficient.
export type VerifiedAchievementSnapshot = Immutable<{
 snapshotId: string; publishedAt: string; organizationId: string; planId: string; goalId: string; accountableEmployeeId: string;
 period: { start: string; end: string }; goalVersion: number; aggregationConfigurationVersion: number;
 outcome: Status; verifiedProgress: number | null; verificationIncomplete: boolean;
 measurements: { krId: string; title: string; type: 'increase' | 'decrease' | 'milestone'; baseline: number; target: number; acceptedActual: number | null; unit: string; checkInId: string | null; verifierId: string | null; decidedAt: string | null; authorizedEvidenceRefs: string[] }[];
 configuration: { mode: 'own_key_results' | 'children_only' | 'blended'; ownShareBps: number; childShareBps: number; children: { goalId: string; weightBps: number }[] };
 // Goal.version is the real definition/configuration version. There is no
 // independent configuration counter. These refs must prove the approved version.
 provenance: { approvedVersion: number; approvalSubmissionId: string; approvalDecisionId: string; activationEventId: string;
  aggregationChangeId: string | null; completionRequestId: string | null; completionDecisionId: string | null;
  verificationDecisions: { checkInId: string; decisionId: string; verifierEmployeeId: string; verifierUserId: string; payloadHash: string; decidedAt: string }[] };
} & ({ scope: 'individual'; contributionContext: 'individual_goal' } | { scope: Exclude<Scope, 'individual'>; contributionContext: 'shared_accountability' })>;
