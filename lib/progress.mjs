import { MAX_IMPLEMENTATION_ROUNDS } from './escalation.mjs';

export function implementationProgress(run) {
  if (
    !run?.round ||
    !(run.agents?.builder?.attempt || run.tasks?.some((t) => t.roleId === 'builder'))
  )
    return '';
  return (
    `実装・修正 ${run.round}回` +
    (run.status === 'running' ? ` / 上限${MAX_IMPLEMENTATION_ROUNDS}回` : '')
  );
}

function latestResults(run) {
  const latest = new Map();
  for (const task of run.tasks || [])
    if (task.round === run.round) latest.set(task.roleId, task.result);
  return latest;
}

// Use only the last attempt per role in this round. Previous findings may be resolved.
export function revisionReport(run) {
  if (run?.status !== 'needs_attention' || run.kind === 'question' || !run.round) return null;
  const e = run.escalation;
  // In manual mode the last retry instruction is marked failed at the round limit.
  const lastRetry =
    e?.status === 'failed' &&
    e.result?.verdict === 'pass' &&
    run.round >= MAX_IMPLEMENTATION_ROUNDS;
  if (
    e &&
    e.status !== 'resolved' &&
    !lastRetry &&
    !(e.phase === 'final' && e.result?.verdict === 'revise')
  )
    return null;
  if (e?.result?.consultation?.question?.trim()) return null;
  const latest = latestResults(run);
  const issues = [];
  for (const result of latest.values()) {
    if (result?.verdict !== 'revise') continue;
    if (result.consultation?.question?.trim()) return null;
    issues.push(...(result.issues?.length ? result.issues : [result.summary]));
  }
  const remaining = [...new Set(issues.filter(Boolean))];
  if (!remaining.length) return null;
  const repair = latest.has('builder');
  return {
    repair,
    title: repair ? '自動修正が停止' : 'レビュー指摘あり',
    summary: repair
      ? `実装・修正が${run.round}回で停止しました。残っている指摘は${remaining.length}件です。`
      : 'レビューで次の指摘がありました。',
    issues: remaining,
  };
}

// Shown in the private detail only. An internal retry plan is not a question.
export function stopDetails(run) {
  const incident = run.escalation;
  if (retryStarted(run, incident)) return run.error || '';
  const cause = incident?.result?.verdict === 'pass' ? incident.sourceEvidence : incident?.result;
  const issues = cause?.issues?.length ? cause.issues : incident?.sourceEvidence?.issues || [];
  return [...new Set([run.error, incident?.reason, ...issues].filter(Boolean))].join('\n');
}

// Only fixed labels leave the detail view. This is the last recorded request,
// not a live connection to the receiving Codex session.
export function progress(run) {
  const e = run.escalation;
  if (run.status === 'cancelled') return '中止';
  if (run.status === 'queued') return '開始待ち';
  if (run.status === 'running') {
    if (e?.status === 'consulting') return '指揮官が相談を確認中';
    if (e?.status === 'retrying') return '担当が再確認中';
    if (run.stage === 'commander')
      return run.kind === 'question' ? '指揮官が回答中' : '指揮官が判断中';
    return '担当が作業中';
  }
  const report = revisionReport(run);
  if (report) return report.title;
  if (e?.status === 'awaiting_user') {
    const question = e.result?.consultation?.question?.trim();
    const recipient = e.result?.consultation?.recipient;
    if (isFindings(run)) return '指摘・未確認点';
    if (
      (!question && !recipient && /受付(?:側)?での確認が必要/.test(e.result?.issues?.join(' '))) ||
      recipient === 'reception' ||
      (recipient !== 'user' && /^受付(?:側|環境)?(?:で|にて|の|から|が)/.test(question))
    )
      return '受付への確認依頼';
    return question || legacyChecks(run).length ? 'あなたへの質問' : '作業停止・質問なし';
  }
  if (['failed', 'exhausted'].includes(e?.status)) return '指揮官の相談が停止';
  if (run.status === 'completed') return run.kind === 'question' ? '質問への回答' : '成果';
  return '作業停止';
}

// A read-only review can report findings without asking the user to decide.
export function isFindings(run) {
  const e = run?.escalation;
  return (
    run?.kind === 'question' &&
    run.status === 'needs_attention' &&
    e?.status === 'awaiting_user' &&
    e.result?.verdict === 'revise' &&
    !e.result.consultation?.question?.trim() &&
    Boolean(e.result.issues?.length)
  );
}

// The transparent overlay must never receive the free-form question or excerpts.
export function consultationHint(run) {
  const q = run.escalation?.result?.consultation?.question?.trim();
  const checks = legacyChecks(run);
  if (checks.length) return checks.map((c) => c.topic).join('・') + 'を確認';
  const report = revisionReport(run);
  if (report) return report.title + ' · 返信不要';
  if (!q)
    return isFindings(run) ? '指摘をまとめました。返信は不要です' : '止まった理由と次の手順を見る';
  const hints = [
    [/配色|色合い|カラー/, '画面の配色について'],
    [/Notion/i, 'Notionのページ・操作について'],
    [/Slack/i, 'Slackの投稿・連携について'],
    [/Chrome|ブラウザ/, 'ブラウザの利用について'],
    [/権限|許可|アクセス/, 'アクセス権限について'],
    [/削除|消去/, '削除する範囲について'],
    [/公開|配備|リリース/, '公開する範囲・タイミングについて'],
    [/送信|送付/, '送信先・内容について'],
    [/対象|範囲/, '作業の対象について'],
    [/仕様|方針|どちら/, '進め方の選択について'],
  ];
  if (/Notion/i.test(q) && /開け|閲覧/.test(q)) return 'Notionのページを開けるか確認';
  return hints.find(([re]) => re.test(q))?.[1] || '質問と提案を見る';
}

// Translate only recognizable legacy blockers. Keep the original issues as evidence.
export function legacyChecks(run) {
  const e = run?.escalation;
  if (e?.status !== 'awaiting_user' || e.result?.consultation || e.result?.verdict !== 'blocked')
    return [];
  const issues = e.result.issues?.join(' ') || '';
  const checks = [];
  if (/同名(?:ページの?)?重複/.test(issues))
    checks.push({
      topic: '同名ページの重複',
      question: '同じ親ページの下に同名のページが複数ありませんか？',
    });
  if (/手動追記.{0,20}保全/.test(issues))
    checks.push({ topic: '追記の保持', question: '保存前の手動追記は残っていますか？' });
  if (/子ページ.{0,10}保全/.test(issues))
    checks.push({ topic: '子ページの保持', question: '元の子ページは残っていますか？' });
  return checks;
}
export function questionText(run) {
  return (
    run?.escalation?.result?.consultation?.question ||
    legacyChecks(run)
      .map((c, i) => i + 1 + '. ' + c.question)
      .join('\n')
  );
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const verificationLabels = { verified: '確認済み', failed: '失敗', unverified: '未確認' };

function recordedEvidence(result) {
  const lines = (result?.checks || []).map(text).filter(Boolean);
  for (const item of result?.verification || []) {
    const detail = [text(item?.subject), text(item?.evidence)].filter(Boolean).join('：');
    if (detail) lines.push(`【${verificationLabels[item.status] || '未確認'}】${detail}`);
  }
  return lines;
}

// Recovery changes retrying to awaiting_user. Task order distinguishes it from a permission stop.
function retryStarted(run, incident) {
  if (incident?.result?.verdict !== 'pass') return false;
  if (incident.status === 'failed' || incident.outcome) return true;
  const tasks = run.tasks || [];
  // The first commander task after consultation is the plan. A later one can be final review.
  const plan = incident.createdAt
    ? tasks.findIndex((task) => task.roleId === 'commander' && task.startedAt >= incident.createdAt)
    : tasks.findLastIndex(
        (task) =>
          task.roleId === 'commander' &&
          JSON.stringify(task.result) === JSON.stringify(incident.result),
      );
  if (plan < 0) return false;
  // Manual repair persists the new round before the builder starts, even for QA findings.
  if (run.round > tasks[plan].round) return true;
  return tasks.slice(plan + 1).some((task) => task.roleId === incident.sourceRole);
}

// Private detail only. Answer availability belongs to deskTarget, which also sees child runs.
export function decisionContext(run) {
  const context = {
    request: text(run?.rootInstruction) || text(run?.instruction),
    subject: text(run?.project?.label),
    decision: '',
    conclusion: '',
    reason: '',
    evidence: [],
    next: '',
  };
  if (!['needs_attention', 'failed', 'completed'].includes(run?.status)) return context;

  const latest = latestResults(run);
  // Commander tasks also contain dispatch and retry plans. Only use the final answer or incident.
  const final =
    run.status === 'completed'
      ? run.tasks?.length
        ? latest.get('commander')
        : run.agents?.commander?.result
      : null;
  // A resolved question must not suppress a later review report.
  const current = run.escalation?.status === 'resolved' ? { ...run, escalation: null } : run;
  const report = revisionReport(current);
  if (!report || latest.get('commander')?.verdict !== 'revise') latest.delete('commander');
  const incident =
    run.status !== 'completed' &&
    !report &&
    ['awaiting_user', 'failed', 'exhausted'].includes(run.escalation?.status) &&
    !retryStarted(run, run.escalation)
      ? run.escalation
      : null;
  const result = incident?.result?.verdict === 'pass' ? null : incident?.result;
  const source = incident?.sourceEvidence;
  const waiting = incident?.status === 'awaiting_user' && result;
  const question = waiting ? text(questionText(run)) : '';
  // Manual repair puts a commander instruction in the synthetic revise incident's issues.
  const sourceIssues =
    source?.verdict === 'revise'
      ? [...latest.values()].flatMap((r) => (r?.verdict === 'revise' ? r.issues || [] : []))
      : source?.issues;
  const issues = (report?.issues || (result?.issues?.length ? result.issues : sourceIssues) || [])
    .map(text)
    .filter(Boolean);

  const label = progress(current);
  if (report || isFindings(run)) {
    context.decision = label + '（返信不要）';
  } else if (waiting && (question || label === '受付への確認依頼')) {
    const recipient = label === '受付への確認依頼' ? label : 'あなたへの質問';
    context.decision = [recipient, question || issues.join('\n')].filter(Boolean).join('：');
    if (question) context.next = text(result.consultation?.recommendation);
  }
  context.conclusion = text(report?.summary) || text(result?.summary) || text(final?.summary);
  if (run.status !== 'completed') {
    context.reason =
      (question && text(result.consultation?.rationale)) ||
      issues.join('\n') ||
      text(incident?.reason) ||
      text(run.error);
  }
  const finalReview =
    report && current.escalation?.phase === 'final' ? current.escalation.result : null;
  context.evidence = [
    ...new Set([
      ...issues,
      ...recordedEvidence(final || result || finalReview),
      ...recordedEvidence(source),
      ...[...latest.values()].flatMap(recordedEvidence),
    ]),
  ];
  return context;
}
