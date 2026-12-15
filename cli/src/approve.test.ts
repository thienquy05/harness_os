import { describe, expect, it, vi } from 'vitest';

const mockPoolEnd = vi.fn();
vi.mock('@harness-os/core', () => ({
  createPool: vi.fn(() => ({ end: mockPoolEnd })),
  getDecisionById: vi.fn(),
  recordDecision: vi.fn(),
  STANDING_APPROVAL_MAX_DAYS: 90,
  recordStandingApproval: vi.fn(async () => ({ id: 41 })),
  revokeStandingApproval: vi.fn(async () => ({ id: 42 })),
}));
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({ question: vi.fn(async () => 'y'), close: vi.fn() })),
}));

describe('approve main', () => {
  it('refuses to run when stdin is not an interactive TTY', async () => {
    const { main } = await import('./approve.js');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await main(['5'], false);
    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('interactive TTY'));
    errorSpy.mockRestore();
  });

  it('exits 2 with a usage message when no decision id is given', async () => {
    const { main } = await import('./approve.js');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await main([], true);
    expect(code).toBe(2);
    errorSpy.mockRestore();
  });

  it('rejects approving a decision that is not pending_approval', async () => {
    const core = await import('@harness-os/core');
    vi.mocked(core.getDecisionById).mockResolvedValue({
      id: 5,
      status: 'approved',
      rationale: 'r',
      risk_level: 'critical',
      project_path: '/p',
      actor: 'x',
      action: 'y',
      constitution_rules_applied: [],
      approvals: [],
      related_decision_id: null,
      created_at: '',
    });
    const { main } = await import('./approve.js');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await main(['5'], true);
    expect(code).toBe(1);
    errorSpy.mockRestore();
  });

  it('approves a pending decision after TTY confirmation', async () => {
    const core = await import('@harness-os/core');
    vi.mocked(core.getDecisionById).mockResolvedValue({
      id: 5,
      status: 'pending_approval',
      rationale: 'financial logic',
      risk_level: 'critical',
      project_path: '/p',
      actor: 'x',
      action: 'y',
      constitution_rules_applied: [],
      approvals: [],
      related_decision_id: null,
      created_at: '',
    });
    vi.mocked(core.recordDecision).mockResolvedValue({ id: 6 });
    const { main } = await import('./approve.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(['5'], true);
    expect(code).toBe(0);
    expect(core.recordDecision).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'approve_decision', relatedDecisionId: 5, status: 'approved' }),
    );
    logSpy.mockRestore();
  });
});

describe('approve --standing / --revoke-standing', () => {
  const standing = ['--standing', '--project-path', '/p', '--workflows', 'hotfix,security-change', '--max-risk', 'high', '--days', '14'];

  it('records a standing approval with the parsed scope and an expiry that many days out', async () => {
    const core = await import('@harness-os/core');
    vi.mocked(core.recordStandingApproval).mockClear();
    const { main } = await import('./approve.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main(standing, true)).toBe(0);
    const input = vi.mocked(core.recordStandingApproval).mock.calls[0][1];
    expect(input).toMatchObject({ projectPath: '/p', workflows: ['hotfix', 'security-change'], maxRisk: 'high' });
    const days = (Date.parse(input.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThan(14.1);
    logSpy.mockRestore();
  });

  it('refuses non-interactively', async () => {
    const { main } = await import('./approve.js');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main(standing, false)).toBe(1);
    errorSpy.mockRestore();
  });

  it.each([
    ['critical risk', ['--standing', '--project-path', '/p', '--workflows', 'hotfix', '--max-risk', 'critical', '--days', '14']],
    ['no --days', ['--standing', '--project-path', '/p', '--workflows', 'hotfix', '--max-risk', 'high']],
    ['no --project-path', ['--standing', '--workflows', 'hotfix', '--max-risk', 'high', '--days', '14']],
    ['too many days', ['--standing', '--project-path', '/p', '--workflows', 'hotfix', '--max-risk', 'high', '--days', '91']],
  ])('exits 2 without recording on %s', async (_name, argv) => {
    const core = await import('@harness-os/core');
    vi.mocked(core.recordStandingApproval).mockClear();
    const { main } = await import('./approve.js');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main(argv, true)).toBe(2);
    expect(core.recordStandingApproval).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('revokes a standing approval by id, and only a standing approval', async () => {
    const core = await import('@harness-os/core');
    const { main } = await import('./approve.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(core.getDecisionById).mockResolvedValue({ id: 41, action: 'standing_approval', actor: 'human:o', status: 'approved', rationale: 'r', risk_level: 'high', project_path: '/p' } as never);
    expect(await main(['--revoke-standing', '41'], true)).toBe(0);
    expect(core.revokeStandingApproval).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ standingId: 41 }));
    vi.mocked(core.getDecisionById).mockResolvedValue({ id: 7, action: 'write', actor: 'claude-code', status: 'approved', rationale: 'r', risk_level: 'low', project_path: '/p' } as never);
    expect(await main(['--revoke-standing', '7'], true)).toBe(1);
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
