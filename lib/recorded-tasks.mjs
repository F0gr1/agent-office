export function resultEntries(run) {
  if (Array.isArray(run?.tasks) && run.tasks.length) return run.tasks.filter(Boolean);
  if (!run?.agents) return [];
  return Object.entries(run.agents)
    .filter(([, value]) => value && (value.result || value.output))
    .map(([roleId, value], index) => ({
      id: `legacy-${roleId}-${index}`,
      roleId,
      instruction: value.assignment || '',
      status: value.status,
      startedAt: value.startedAt,
      finishedAt: value.finishedAt,
      result: { ...value.result, content: value.result?.content || value.output },
      error: value.error,
      model: value.model,
      effort: value.effort,
      provider: value.provider,
    }));
}
