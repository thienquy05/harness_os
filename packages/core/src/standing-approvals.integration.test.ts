import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client, type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordDecision } from './audit.js';
import { createPool } from './db.js';
import { assessAndRecordRisk } from './risk.js';
import { recordStandingApproval, revokeStandingApproval } from './standing-approvals.js';
import { runWorkflow, workflowStatus } from './workflows.js';

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

// Real Postgres: who can approve an approval stage. Only a human `approve_decision` row (written by the
// TTY-gated `harness approve`) or a live, in-scope standing approval the owner granted the same way.
describe('approval stage against a real Postgres instance', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let n = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('harness_os')
      .withUsername('harness_admin')
      .withPassword('harness_admin')
      .start();
    const adminClient = new Client({ connectionString: container.getConnectionUri() });
    await adminClient.connect();
    const initDir = join(import.meta.dirname, '..', '..', '..', 'db', 'init');
    for (const file of (await readdir(initDir)).filter((f) => f.endsWith('.sql')).sort()) {
      await adminClient.query(await readFile(join(initDir, file), 'utf-8'));
    }
    await adminClient.end();
    pool = createPool({ connectionString: container.getConnectionUri() });
  }, 60_000);

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  // A hotfix run sitting at its approval stage, after a risk assessment of the given description.
  async function atApproval(description: string, projectPath = `/fake/approval-${++n}`) {
    const { runId } = await runWorkflow(pool, { workflowName: 'hotfix', projectPath });
    await assessAndRecordRisk(pool, { projectPath, requestDescription: description });
    expect((await workflowStatus(pool, { runId })).stage).toBe('approval');
    return { runId, projectPath };
  }

  async function pendingFor(runId: number, projectPath: string) {
    const { id } = await recordDecision(pool, {
      actor: 'claude-code', action: `workflow:hotfix:approval:run:${runId}`, rationale: 'needs sign-off',
      riskLevel: 'high', status: 'pending_approval', projectPath,
    });
    await workflowStatus(pool, { runId, decisionId: id });
    return id;
  }

  const grant = (projectPath: string, over: Partial<Parameters<typeof recordStandingApproval>[1]> = {}) =>
    recordStandingApproval(pool, { projectPath, approver: 'owner', workflows: ['hotfix'], maxRisk: 'high', expiresAt: inDays(7), ...over });

  it('does not count an agent row that links to the pending decision as its approval', async () => {
    const { runId, projectPath } = await atApproval('fix the auth retry loop');
    const pending = await pendingFor(runId, projectPath);
    await recordDecision(pool, {
      actor: 'claude-code', action: 'workflow:hotfix:implement', rationale: 'refs the pending one',
      riskLevel: 'high', status: 'approved', relatedDecisionId: pending, projectPath,
    });
    expect((await workflowStatus(pool, { runId })).stage).toBe('approval');
  });

  it('does not accept an agent decision recorded as approved in place of a pending one', async () => {
    const { runId, projectPath } = await atApproval('fix the auth retry loop');
    const { id } = await recordDecision(pool, {
      actor: 'claude-code', action: `workflow:hotfix:approval:run:${runId}`, rationale: 'self-approved', riskLevel: 'high', projectPath,
    });
    expect((await workflowStatus(pool, { runId, decisionId: id })).stage).toBe('approval');
  });

  it('advances on a human approve_decision row for the pending decision', async () => {
    const { runId, projectPath } = await atApproval('fix the auth retry loop');
    const pending = await pendingFor(runId, projectPath);
    await recordDecision(pool, {
      actor: 'human:owner', action: 'approve_decision', rationale: 'ok', riskLevel: 'high',
      status: 'approved', relatedDecisionId: pending, projectPath,
    });
    expect((await workflowStatus(pool, { runId })).stage).toBe('implement');
  });

  it('advances a high-risk run under a standing approval, with no pending decision, and logs what covered it', async () => {
    const { runId, projectPath } = await atApproval('fix the auth retry loop');
    const { id: standingId } = await grant(projectPath);
    expect((await workflowStatus(pool, { runId })).stage).toBe('implement');
    const logged = await pool.query('SELECT related_decision_id FROM decisions WHERE action = $1', [`approval_by_standing:run:${runId}`]);
    expect(logged.rows).toEqual([{ related_decision_id: standingId }]);
  });

  it('never lets a standing approval cover a critical change', async () => {
    const { runId, projectPath } = await atApproval('refund a payment');
    await grant(projectPath);
    expect((await workflowStatus(pool, { runId })).stage).toBe('approval');
  });

  it('ignores standing approvals that are expired, revoked, for another workflow or project, or not from a human', async () => {
    const expired = await atApproval('fix the auth retry loop');
    await recordDecision(pool, {
      actor: 'human:owner', action: 'standing_approval', rationale: 'old', riskLevel: 'high', projectPath: expired.projectPath,
      approvals: [{ workflows: ['hotfix'], maxRisk: 'high', expiresAt: inDays(-1) }],
    });
    expect((await workflowStatus(pool, { runId: expired.runId })).stage).toBe('approval');

    const revoked = await atApproval('fix the auth retry loop');
    const { id } = await grant(revoked.projectPath);
    await revokeStandingApproval(pool, { standingId: id, approver: 'owner' });
    expect((await workflowStatus(pool, { runId: revoked.runId })).stage).toBe('approval');

    const otherWorkflow = await atApproval('fix the auth retry loop');
    await grant(otherWorkflow.projectPath, { workflows: ['security-change'] });
    expect((await workflowStatus(pool, { runId: otherWorkflow.runId })).stage).toBe('approval');

    const otherProject = await atApproval('fix the auth retry loop');
    await grant('/fake/some-other-project');
    expect((await workflowStatus(pool, { runId: otherProject.runId })).stage).toBe('approval');

    const forged = await atApproval('fix the auth retry loop');
    await recordDecision(pool, {
      actor: 'claude-code', action: 'standing_approval', rationale: 'forged', riskLevel: 'high', projectPath: forged.projectPath,
      approvals: [{ workflows: ['hotfix'], maxRisk: 'high', expiresAt: inDays(7) }],
    });
    expect((await workflowStatus(pool, { runId: forged.runId })).stage).toBe('approval');
  });

  it('judges coverage by the highest risk assessed since the run started, not the latest', async () => {
    const { runId, projectPath } = await atApproval('refund a payment');
    await assessAndRecordRisk(pool, { projectPath, requestDescription: 'fix a typo in a comment' });
    await grant(projectPath);
    expect((await workflowStatus(pool, { runId })).stage).toBe('approval');
  });

  it("does not accept a human approval of another run's or project's decision", async () => {
    const first = await atApproval('fix the auth retry loop');
    const approvedElsewhere = await pendingFor(first.runId, first.projectPath);
    await recordDecision(pool, {
      actor: 'human:owner', action: 'approve_decision', rationale: 'ok', riskLevel: 'high',
      status: 'approved', relatedDecisionId: approvedElsewhere, projectPath: first.projectPath,
    });
    const sameProject = await atApproval('fix the auth retry loop', first.projectPath);
    expect((await workflowStatus(pool, { runId: sameProject.runId, decisionId: approvedElsewhere })).stage).toBe('approval');
    const otherProject = await atApproval('fix the auth retry loop');
    expect((await workflowStatus(pool, { runId: otherProject.runId, decisionId: approvedElsewhere })).stage).toBe('approval');
  });

  it("does not let an overlapping run in the same project reuse another run's approved request", async () => {
    const projectPath = '/fake/overlap';
    const a = await atApproval('fix the auth retry loop', projectPath);
    const b = await atApproval('fix the auth retry loop', projectPath);
    const requestA = await pendingFor(a.runId, projectPath);
    await recordDecision(pool, {
      actor: 'human:owner', action: 'approve_decision', rationale: 'ok', riskLevel: 'high',
      status: 'approved', relatedDecisionId: requestA, projectPath,
    });
    expect((await workflowStatus(pool, { runId: b.runId, decisionId: requestA })).stage).toBe('approval');
    expect((await workflowStatus(pool, { runId: a.runId })).stage).toBe('implement');
  });

  it("binds a request to the run its action names: claim order and re-claims don't move it", async () => {
    const projectPath = '/fake/binding';
    const a = await atApproval('fix the auth retry loop', projectPath);
    const b = await atApproval('fix the auth retry loop', projectPath);
    const { id: requestA } = await recordDecision(pool, {
      actor: 'claude-code', action: `workflow:hotfix:approval:run:${a.runId}`, rationale: 'A needs sign-off',
      riskLevel: 'high', status: 'pending_approval', projectPath,
    });
    await recordDecision(pool, {
      actor: 'human:owner', action: 'approve_decision', rationale: 'ok', riskLevel: 'high',
      status: 'approved', relatedDecisionId: requestA, projectPath,
    });
    // B reports A's request first, then A re-points its own claim elsewhere: B still never passes.
    expect((await workflowStatus(pool, { runId: b.runId, decisionId: requestA })).stage).toBe('approval');
    expect((await workflowStatus(pool, { runId: a.runId, decisionId: requestA })).stage).toBe('implement');
    expect((await workflowStatus(pool, { runId: b.runId, decisionId: requestA })).stage).toBe('approval');
  });

  it('refuses to grant a scope it must never grant', async () => {
    const p = '/fake/scope';
    await expect(grant(p, { maxRisk: 'critical' as never })).rejects.toThrow(/risk/);
    await expect(grant(p, { workflows: ['new-feature'] })).rejects.toThrow(/workflow/);
    await expect(grant(p, { workflows: [] })).rejects.toThrow(/workflow/);
    await expect(grant(p, { expiresAt: inDays(-1) })).rejects.toThrow(/expir/);
    await expect(grant(p, { expiresAt: inDays(91) })).rejects.toThrow(/expir/);
  });
});
