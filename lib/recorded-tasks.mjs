// The history links on proposals must also show facts recorded only in a
// summary or finding. Avoid repeating text that already appears in the report.
export function reportNotes(result) {
  const summary = result?.summary;
  const content = result?.content || summary || '';
  const issues = Array.isArray(result?.issues) ? result.issues : [];
  return [...new Set([summary, ...issues])].filter(
    (s) => typeof s === 'string' && s.trim() && !content.includes(s),
  );
}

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
