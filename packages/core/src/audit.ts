import type { Pool } from 'pg';
import { query } from './db.js';
import type { RiskLevel } from './risk.js';

export type DecisionStatus = 'approved' | 'pending_approval' | 'rejected';

export interface DecisionInput {
  actor: string;
  action: string;
  rationale: string;
  riskLevel: RiskLevel;
  projectPath: string;
  constitutionRulesApplied?: string[];
  status?: DecisionStatus;
  relatedDecisionId?: number;
  /** Structured detail stored in the `approvals` JSONB column (standing-approval scope). */
  approvals?: unknown[];
}

/** Rows only a human may write, through the TTY-gated CLI; record_decision refuses them. */
export const HUMAN_ONLY_ACTIONS = ['approve_decision', 'standing_approval', 'revoke_standing_approval'] as const;
export const STANDING_COVERAGE_ACTION_PREFIX = 'approval_by_standing';

export interface DecisionRow {
  id: number;
  actor: string;
  action: string;
  rationale: string;
  constitution_rules_applied: string[];
  risk_level: RiskLevel;
  status: DecisionStatus;
  approvals: unknown;
  related_decision_id: number | null;
  project_path: string;
  created_at: string;
}

/** Append-only: harness_app has SELECT + INSERT only on `decisions` (enforced at the role level, not here). */
export async function recordDecision(pool: Pool, input: DecisionInput): Promise<{ id: number }> {
  const rows = await query<{ id: number }>(
    pool,
    `INSERT INTO decisions
       (actor, action, rationale, constitution_rules_applied, risk_level, status, project_path, related_decision_id, approvals)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      input.actor,
      input.action,
      input.rationale,
      input.constitutionRulesApplied ?? [],
      input.riskLevel,
      input.status ?? 'approved',
      input.projectPath,
      input.relatedDecisionId ?? null,
      JSON.stringify(input.approvals ?? []),
    ],
  );
  return rows[0];
}

export async function getDecisionById(pool: Pool, id: number): Promise<DecisionRow | null> {
  const rows = await query<DecisionRow>(pool, 'SELECT * FROM decisions WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export async function auditReport(pool: Pool, projectPath: string): Promise<DecisionRow[]> {
  return query<DecisionRow>(
    pool,
    'SELECT * FROM decisions WHERE project_path = $1 ORDER BY created_at DESC',
    [projectPath],
  );
}

/**
 * True if a human approved `decisionId` through `harness approve` (§3.5): an `approve_decision` row by a
 * `human:` actor that references it. The decision's own status, or any agent-written row pointing at it,
 * proves nothing: record_decision lets an agent write either, and refuses only the human-only rows.
 */
export async function isDecisionApproved(pool: Pool, decisionId: number): Promise<boolean> {
  const rows = await query<{ ok: number }>(
    pool,
    `SELECT 1 AS ok FROM decisions
     WHERE related_decision_id = $1 AND action = 'approve_decision' AND status = 'approved' AND actor LIKE 'human:%'
     LIMIT 1`,
    [decisionId],
  );
  return rows.length > 0;
}
