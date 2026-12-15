#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import {
  createPool,
  getDecisionById,
  recordDecision,
  recordStandingApproval,
  revokeStandingApproval,
  STANDING_APPROVAL_MAX_DAYS,
  type StandingScope,
} from '@harness-os/core';

const USAGE =
  'Usage: harness approve <decision_id>\n' +
  '       harness approve --standing --project-path <path> --workflows <security-change,hotfix> --max-risk <low|medium|high> --days <1-' +
  STANDING_APPROVAL_MAX_DAYS +
  '>\n' +
  '       harness approve --revoke-standing <standing_decision_id>';

const flag = (argv: string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return answer.trim().toLowerCase() === 'y';
}

const approver = () => process.env.USER ?? process.env.USERNAME ?? 'unknown-human';

/** The standing-approval scope from argv, or a usage error. */
function parseStanding(argv: string[]): { projectPath: string; scope: StandingScope } | string {
  const projectPath = flag(argv, '--project-path');
  const workflows = (flag(argv, '--workflows') ?? '').split(',').map((w) => w.trim()).filter(Boolean);
  const maxRisk = flag(argv, '--max-risk');
  const days = Number(flag(argv, '--days'));
  if (!projectPath) return '--project-path is required.';
  if (workflows.length === 0) return '--workflows is required.';
  if (maxRisk !== 'low' && maxRisk !== 'medium' && maxRisk !== 'high') {
    return '--max-risk must be low, medium or high (critical always needs a per-run approval).';
  }
  if (!Number.isInteger(days) || days < 1 || days > STANDING_APPROVAL_MAX_DAYS) {
    return `--days must be a whole number from 1 to ${STANDING_APPROVAL_MAX_DAYS}.`;
  }
  return { projectPath, scope: { workflows, maxRisk, expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() } };
}

/**
 * `harness approve` — architecturally unreachable by Claude Code's Bash tool: refuses to run unless stdin
 * is an interactive TTY (§2.1, §3.5a). A tool-invoked shell command is never attached to a human's TTY,
 * so this check is a hard boundary, not just a prompt. The same holds for granting and revoking standing
 * approvals, which pre-approve matching runs for a limited time.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  isTTY: boolean = Boolean(process.stdin.isTTY),
): Promise<number> {
  const standing = argv.includes('--standing');
  const revokeId = argv.includes('--revoke-standing') ? Number(flag(argv, '--revoke-standing')) : undefined;
  const decisionId = Number(argv[0]);
  const parsed = standing ? parseStanding(argv) : null;
  if (typeof parsed === 'string' || (revokeId !== undefined && !Number.isInteger(revokeId)) || (!standing && revokeId === undefined && !Number.isInteger(decisionId))) {
    console.error(typeof parsed === 'string' ? `${parsed}\n${USAGE}` : USAGE);
    return 2;
  }
  if (!isTTY) {
    console.error('harness approve requires an interactive TTY — refusing to run non-interactively (§2.1, §3.5a).');
    return 1;
  }

  const pool = createPool();
  try {
    if (parsed) {
      const { projectPath, scope } = parsed;
      const ok = await confirm(
        `Grant a standing approval for ${scope.workflows.join(', ')} runs in ${projectPath}, up to ${scope.maxRisk} risk, ` +
          `until ${scope.expiresAt}? Covered runs skip per-run approval. [y/N] `,
      );
      if (!ok) {
        console.log('Not granted.');
        return 1;
      }
      const { id } = await recordStandingApproval(pool, { projectPath, approver: approver(), ...scope });
      console.log(`Standing approval ${id} granted. Revoke with: harness approve --revoke-standing ${id}`);
      return 0;
    }

    if (revokeId !== undefined) {
      const original = await getDecisionById(pool, revokeId);
      if (!original || original.action !== 'standing_approval' || !original.actor.startsWith('human:')) {
        console.error(`Decision ${revokeId} is not a standing approval.`);
        return 1;
      }
      if (!(await confirm(`Revoke standing approval ${revokeId} — "${original.rationale}"? [y/N] `))) {
        console.log('Not revoked.');
        return 1;
      }
      await revokeStandingApproval(pool, { standingId: revokeId, approver: approver() });
      console.log(`Standing approval ${revokeId} revoked.`);
      return 0;
    }

    const original = await getDecisionById(pool, decisionId);
    if (!original) {
      console.error(`No decision with id ${decisionId} found.`);
      return 1;
    }
    if (original.status !== 'pending_approval') {
      console.error(`Decision ${decisionId} is not pending_approval (status=${original.status}).`);
      return 1;
    }
    if (!(await confirm(`Approve decision ${decisionId} — "${original.rationale}" (risk=${original.risk_level})? [y/N] `))) {
      console.log('Not approved.');
      return 1;
    }
    await recordDecision(pool, {
      actor: `human:${approver()}`,
      action: 'approve_decision',
      rationale: 'Approved via harness approve (TTY-confirmed).',
      riskLevel: original.risk_level,
      projectPath: original.project_path,
      relatedDecisionId: original.id,
      status: 'approved',
    });
    console.log(`Decision ${decisionId} approved.`);
    return 0;
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => process.exit(code));
}
