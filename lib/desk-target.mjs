// Shared by Office and the desktop API. A cancelled answer reopens the question
// with a different revision, so an old confirmation cannot answer it again.
export function deskTarget(run, runs) {
  const children = runs.filter((r) => r.continueFromRunId === run.id);
  const pending =
    run.status !== 'cancelled' &&
    ['awaiting_user', 'failed', 'exhausted'].includes(run.escalation?.status);
  return {
    runId: run.id,
    projectId: run.project?.id ?? null,
    revision: JSON.stringify([
      run.updatedAt,
      run.status,
      run.kind,
      run.escalation?.updatedAt,
      children.map((r) => r.id + ':' + r.status).sort(),
    ]),
    consultationId: pending
      ? run.escalation.id || run.id + ':' + (run.escalations?.length || 0)
      : null,
    answered: pending && children.some((r) => r.status !== 'cancelled'),
  };
}

export function matchesTarget(expected, actual) {
  return Object.keys(expected).every((k) => expected[k] === actual?.[k]);
}
