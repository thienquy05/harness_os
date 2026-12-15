import type { Pool } from 'pg';
import { recordDecision } from './audit.js';
import { query } from './db.js';
import type { RiskLevel } from './risk.js';

/**
 * Standing approvals: the owner pre-approves, once and from a real TTY (`harness approve --standing`), the
 * approval stage of matching workflow runs in one project for a limited time. A covered run skips its
 * per-run `pending_approval` round trip; the approval it used is logged (`approval_by_standing:run:<id>`).
 * Critical risk is never covered, and only rows written by a human count (record_decision refuses them).
 */
export const STANDING_APPROVAL_WORKFLOWS = ['security-change', 'hotfix'] as const;
export const STANDING_APPROVAL_MAX_DAYS = 90;
const RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };

export interface StandingScope {
  workflows: string[];
  maxRisk: Exclude<RiskLevel, 'critical'>;
  expiresAt: string;
}

export interface StandingApprovalInput extends StandingScope {
  projectPath: string;
  approver: string;
}

export function validateStandingScope(scope: StandingScope, now = Date.now()): void {
  const known: readonly string[] = STANDING_APPROVAL_WORKFLOWS;
  if (scope.workflows.length === 0 || !scope.workflows.every((w) => known.includes(w))) {
    throw new Error(`A standing approval covers workflows ${known.join(', ')} only, and at least one.`);
  }
  if (!['low', 'medium', 'high'].includes(scope.maxRisk)) {
    throw new Error('A standing approval covers risk up to high; critical always needs a per-run approval.');
  }
  const expires = Date.parse(scope.expiresAt);
  if (!(expires > now) || expires - now > STANDING_APPROVAL_MAX_DAYS * 86_400_000) {
    throw new Error(`A standing approval must expire in the future and within ${STANDING_APPROVAL_MAX_DAYS} days.`);
  }
}

export async function recordStandingApproval(pool: Pool, input: StandingApprovalInput): Promise<{ id: number }> {
  const scope: StandingScope = { workflows: input.workflows, maxRisk: input.maxRisk, expiresAt: input.expiresAt };
  validateStandingScope(scope);
  return recordDecision(pool, {
    actor: `human:${input.approver}`,
    action: 'standing_approval',
    rationale: `Standing approval for ${scope.workflows.join(', ')} up to ${scope.maxRisk} risk until ${scope.expiresAt} (TTY-confirmed).`,
    riskLevel: scope.maxRisk,
    projectPath: input.projectPath,
    approvals: [scope],
  });
}

export async function revokeStandingApproval(
  pool: Pool,
  input: { standingId: number; approver: string; projectPath?: string },
): Promise<{ id: number }> {
  const rows = await query<{ project_path: string }>(
    pool,
    `SELECT project_path FROM decisions WHERE id = $1 AND action = 'standing_approval'`,
    [input.standingId],
  );
  if (rows.length === 0) throw new Error(`Decision ${input.standingId} is not a standing approval.`);
  return recordDecision(pool, {
    actor: `human:${input.approver}`,
    action: 'revoke_standing_approval',
    rationale: `Revoked standing approval ${input.standingId} (TTY-confirmed).`,
    riskLevel: 'low',
    projectPath: rows[0].project_path,
    relatedDecisionId: input.standingId,
  });
}

/** The newest live, human-granted standing approval covering this workflow at this risk, or null. */
export async function findStandingApproval(
  pool: Pool,
  input: { projectPath: string; workflowName: string; riskLevel: RiskLevel; at?: number },
): Promise<number | null> {
  if (input.riskLevel === 'critical') return null;
  const rows = await query<{ id: number; approvals: unknown }>(
    pool,
    `SELECT d.id, d.approvals FROM decisions d
     WHERE d.action = 'standing_approval' AND d.status = 'approved' AND d.actor LIKE 'human:%'
       AND d.project_path = $1
       AND NOT EXISTS (SELECT 1 FROM decisions r WHERE r.action = 'revoke_standing_approval'
                       AND r.actor LIKE 'human:%' AND r.related_decision_id = d.id)
     ORDER BY d.id DESC`,
    [input.projectPath],
  );
  const at = input.at ?? Date.now();
  for (const row of rows) {
    const scope = (Array.isArray(row.approvals) ? row.approvals[0] : null) as Partial<StandingScope> | null;
    if (
      scope?.workflows?.includes(input.workflowName) &&
      scope.maxRisk && scope.maxRisk in RANK && RANK[input.riskLevel] <= RANK[scope.maxRisk] &&
      typeof scope.expiresAt === 'string' && Date.parse(scope.expiresAt) > at
    ) {
      return row.id;
    }
  }
  return null;
}
