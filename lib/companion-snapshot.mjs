import { progress, isFindings, consultationHint, revisionReport } from './progress.mjs';
const priority = { consultation: 0, failed: 1, attention: 1, results: 2 };
const activeRun = (r) => ['queued', 'running'].includes(r.status);
const subjects = [
  [/日報/, '日報'],
  [/引き継ぎ/, '引き継ぎ'],
  [/メモリ/, 'メモリ'],
  [/レビュー/, 'レビュー'],
  [/ログイン|認証/, '認証'],
  [/決済|支払/, '決済'],
  [/デスクトップ/, 'デスクトップ'],
  [/通知/, '通知'],
  [/検索/, '検索'],
  [/表示|画面|UI/, '画面'],
  [/テスト/, 'テスト'],
  [/設定/, '設定'],
  [/データベース|DB/, 'DB'],
  [/API/, 'API'],
];
const actions = {
  builder: '実装',
  planner: '仕様整理',
  qa: '検証',
  researcher: '調査',
  architect: '設計',
  designer: 'デザイン',
  commander: '方針確認',
  reviewer: 'レビュー',
  reviewer2: 'レビュー',
};
function safeLabel(value, fallback) {
  return typeof value === 'string' &&
    /^[\p{L}\p{N} _・ー·（）()-]{1,40}$/u.test(value) &&
    !/secret|token|password|sk-|ghp_|xox[bap]-|AKIA|秘密|[a-z0-9_]{26}/i.test(value)
    ? value
    : fallback;
}

export function requestLabel(run) {
  const input = run.rootInstruction || run.instruction || '';
  const day = /対象日?[：:\s]*(?:\d{4}[-/])?(0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])(?!\d)/.exec(
    input,
  );
  const topic = subjects.find(([re]) => re.test(input))?.[1];
  return (
    (topic === '日報' && day ? Number(day[1]) + '/' + Number(day[2]) + ' ' : '') +
    (topic || (run.kind === 'question' ? '質問' : '依頼'))
  );
}

export function workItems(run) {
  const tasks = (run.tasks || []).filter((t) => ['working', 'running'].includes(t.status));
  return (tasks.length ? tasks : [{ roleId: run.stage || 'commander' }]).map((t) => {
    const projectLabel = safeLabel(run.project?.label, '個別案件');
    const subject =
      subjects.find(([re]) =>
        re.test(t.instruction || run.rootInstruction || run.instruction || ''),
      )?.[1] || '';
    const action = run.kind === 'question' ? '回答' : actions[t.roleId] || '作業';
    return {
      runId: run.id,
      requestLabel: requestLabel(run),
      progress: progress(run),
      projectId: run.project?.id ?? null,
      projectLabel,
      roleId: t.roleId,
      status: run.status,
      stage: run.stage,
      updatedAt: run.updatedAt,
      workLabel: run.status === 'queued' ? '開始待ち' : subject + action + '中',
    };
  });
}

// Keep project paths, prompts, results and unrelated history out of desktop polling.
export function companionSnapshot(
  { runs, roles, storageError },
  exploring = false,
  automation,
  proposals = 0,
) {
  const identity = ({ id, name, title }) => ({
    id,
    name: safeLabel(name, '担当'),
    title: safeLabel(title, ''),
  });
  const active =
    runs.find((r) => r.status === 'running') ?? runs.find((r) => r.status === 'queued');
  const current =
    active ??
    runs.reduce(
      (latest, r) =>
        !latest || Date.parse(r.createdAt) > Date.parse(latest.createdAt) ? r : latest,
      null,
    );
  const snapshot = { roles: roles.map(identity), runs: [], exploring };
  const continued = new Set();
  const cancellations = new Map();
  for (const { continueFromRunId: parent, status } of runs) {
    if (!parent) continue;
    if (status === 'cancelled') cancellations.set(parent, (cancellations.get(parent) || 0) + 1);
    else continued.add(parent);
  }
  snapshot.notices = runs
    .flatMap((r) => {
      if (r.status === 'cancelled' || continued.has(r.id)) return [];
      const revision = revisionReport(r);
      const kind =
        isFindings(r) || (revision && !revision.repair)
          ? 'results'
          : !revision && ['awaiting_user', 'failed', 'exhausted'].includes(r.escalation?.status)
            ? 'consultation'
            : r.status === 'needs_attention'
              ? 'attention'
              : r.status === 'failed'
                ? 'failed'
                : r.status === 'completed' && r.acceptance?.status !== 'accepted'
                  ? 'results'
                  : null;
      if (!kind) return [];
      const notice = {
        id: r.id,
        projectLabel: safeLabel(r.project?.label, '個別案件'),
        requestLabel: requestLabel(r),
        progress: progress(r),
        kind,
        at: Date.parse(r.updatedAt || r.createdAt) || 0,
      };
      if (kind === 'consultation' || isFindings(r) || revision) {
        const person = (r.roles || []).find(
          (role) => role.id === (r.escalation?.sourceRole || 'commander'),
        );
        notice.from = safeLabel(
          person?.name,
          r.escalation?.sourceRole && r.escalation.sourceRole !== 'commander' ? '担当' : 'モカ',
        );
        notice.hint = consultationHint(r);
      }
      // A continuation can start and be cancelled between desktop polls.
      if (kind === 'consultation') notice.generation = cancellations.get(r.id) || 0;
      return [notice];
    })
    .sort(
      (a, b) =>
        priority[a.kind] - priority[b.kind] ||
        Number(b.progress === 'あなたへの質問') - Number(a.progress === 'あなたへの質問') ||
        b.at - a.at,
    );
  const count = (kind) => snapshot.notices.filter((n) => n.kind === kind).length;
  snapshot.counts = {
    ...(storageError ? { storagePending: true } : {}),
    active: runs.filter(activeRun).length,
    waiting: count('consultation'),
    results: count('results'),
    proposals,
  };
  const consultations = snapshot.notices.filter((n) => n.kind === 'consultation');
  const reception = consultations.filter((n) => n.progress === '受付への確認依頼').length;
  const personal = consultations.filter((n) => n.progress === 'あなたへの質問').length;
  if (reception || personal) snapshot.counts.questions = { reception, personal };
  snapshot.items = runs.filter(activeRun).flatMap(workItems);
  const confirmations = [];
  for (const row of automation?.rows.values() || []) {
    if (row.stage !== 'confirmation' || !row.confirmation || !row.dot) continue;
    const p = automation.profiles.get(row.projectId);
    if (
      p?.config.dot &&
      row.dot.report.ts === p.latestDotTs &&
      row.workspace === p.workspace &&
      row.registeredPath === p.registeredPath &&
      automation.active(row.projectId, p)
    )
      confirmations.push(row.projectId);
  }
  snapshot.confirmations = confirmations.length;
  snapshot.confirmProject = confirmations[0] ?? null;
  const parallel = runs.filter((r) => ['running', 'queued'].includes(r.status));
  const visible = parallel.length ? parallel : current ? [current] : [];
  for (const current of visible) {
    const { id, createdAt, status, stage } = current;
    snapshot.runs.push({
      id,
      createdAt,
      status,
      stage,
      roles: (current.roles || []).map(identity),
      agents: Object.fromEntries(
        Object.entries(current.agents || {}).map(([key, agent]) => [
          key,
          { assigned: Boolean(agent.assignment) },
        ]),
      ),
      tasks: (current.tasks || []).map(({ roleId, status }) => ({ roleId, status })),
    });
  }
  return snapshot;
}
