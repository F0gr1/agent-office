// Old workspace-only requests have no project record. Match directory boundaries
// and prefer the deepest registration so a parent never absorbs another project.
export function projectForRun(run, projects) {
  const registered = run.project?.id && projects.find((p) => p.id === run.project.id);
  if (registered) return registered;
  const dir = run.workspace || run.project?.path;
  if (!dir) return;
  let best;
  for (const p of projects) {
    if (!p.path || (dir !== p.path && !dir.startsWith(p.path + '/'))) continue;
    if (!best || p.path.length > best.path.length) best = p;
  }
  return best;
}

export function projectTitle(project) {
  const label = project?.label || '個別案件';
  const folder = project?.path?.split('/').at(-1);
  if (folder === 'Bridge' && label === 'タワレコ') return 'Bridge（タワレコ）';
  if (/^pia$/i.test(label)) return 'PIA';
  if (label === 'ミラクリップ') return 'Mira Clip（ミラクリップ）';
  return label;
}

const prLabels = {
  waiting: '待機中',
  starting: '起動中',
  preparing: '準備中',
  running: 'レビュー中',
  review_pending: 'レビュー待ち',
  cancelling: '取消中',
  needs_attention: '要確認',
};
const short = (value) =>
  String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 118);

export function liveTasks(state, projects, stopping = new Set()) {
  const rows = [];
  const name = (id, run) => (run?.roles || state.roles).find((r) => r.id === id)?.name || id;
  for (const run of state.runs) {
    if (!['running', 'queued'].includes(run.status)) continue;
    const project = projectForRun(run, projects);
    const tasks = (run.tasks || []).filter((t) =>
      ['working', 'running', 'queued'].includes(t.status),
    );
    for (const t of tasks.length ? tasks : [{}]) {
      const queued = run.status === 'queued' || t.status === 'queued';
      const working = !!t.roleId && !queued && !stopping.has(run.id);
      rows.push({
        projectId: project?.id || '',
        label: projectTitle(project || run.project),
        runId: run.id,
        taskId: t.id,
        roleId: t.roleId,
        owner: queued || !t.roleId ? '' : name(t.roleId, run),
        working,
        status: stopping.has(run.id)
          ? '停止要求中'
          : queued
            ? '開始待ち'
            : working
              ? '実行中'
              : '準備中',
        title:
          short(run.userAdditions?.at(-1) || run.rootInstruction || run.instruction) ||
          '名称未設定の依頼',
        detail: short(t.instruction || t.promptInstruction),
        destination: run.machine?.destination,
        startedAt: t.startedAt || run.createdAt,
      });
    }
  }
  for (const item of state.reviewQueue?.items || []) {
    if (!Object.hasOwn(prLabels, item.status)) continue;
    const project = projects.find(
      (p) => p.id === item.projectId || (!item.projectId && p.reviewRepo === item.repo),
    );
    const working = item.status === 'running' && !!item.role;
    rows.push({
      projectId: project?.id || '',
      label: projectTitle(project),
      reviewId: item.id,
      roleId: working ? item.role : undefined,
      owner: working && item.role ? name(item.role) : '',
      working,
      title: item.repo + ' #' + item.pr,
      detail: short(item.reason),
      status: prLabels[item.status],
      destination: working ? item.destination : null,
    });
  }
  return rows.sort((a, b) => Number(b.working) - Number(a.working));
}
