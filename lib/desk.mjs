import { reportNotes, resultEntries } from './recorded-tasks.mjs';
import { readdir, readFile as readArchive, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { deskTarget, matchesTarget } from './desk-target.mjs';
import { progress, isFindings, questionText, revisionReport, stopDetails } from './progress.mjs';
import { workItems, requestLabel } from './companion-snapshot.mjs';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function reject(message = '対象が更新されました。再読み込みして確認してください。', status = 409) {
  throw Object.assign(Error(message), { status });
}

export function proposals(expedition, runs) {
  const { locations, candidates } = expedition.data;
  return candidates
    .filter(
      (c) =>
        c.status === 'accepted' &&
        c.present !== false &&
        !c.runId &&
        locations.some((l) => l.id === c.locationId) &&
        !runs.some((r) => r.candidateId === c.id),
    )
    .map((c) => ({
      id: c.id,
      title: c.title,
      reason: c.reason,
      deferred: !!c.deferred,
      revision: digest([c.id, c.title, c.sourceLine, c.locationId, c.reason, c.deferred]),
    }));
}

function activeWork(run) {
  if (!['queued', 'running'].includes(run.status)) return [];
  return workItems(run).map(
    (w) =>
      (run.roles?.find((role) => role.id === w.roleId)?.name || w.roleId) + ' · ' + w.workLabel,
  );
}

// Full-text history searches are only performed by the authenticated history view.
export async function deskRecords(office, input) {
  const query = String(input.query || '')
    .slice(0, 160)
    .trim()
    .toLowerCase();
  const rows = [],
    seen = new Set();
  function collect(run, archived) {
    if (seen.has(run.id)) return;
    seen.add(run.id);
    const kind = run.kind || 'ordinary';
    if (input.category && kind !== input.category) return;
    const label = run.project?.label || '個別案件';
    const original = run.rootInstruction || run.instruction || '';
    const latest = run.userAdditions?.at(-1);
    const values = [
      label,
      run.id,
      original,
      ...(run.userAdditions || []),
      run.escalation?.result?.consultation?.question,
    ];
    if (query)
      for (const task of resultEntries(run))
        values.push(
          task.promptInstruction || task.instruction,
          task.result?.consultation?.question,
        );
    if (query && !values.some((v) => typeof v === 'string' && v.toLowerCase().includes(query)))
      return;
    rows.push({
      id: run.id,
      kind,
      label,
      archived,
      createdAt: run.createdAt,
      title: (latest || original).replace(/\s+/g, ' ').slice(0, 96),
    });
  }
  for (const r of office.runs) collect(r, false);
  const unreadable = await visitArchive(office.dataDir, (run) => collect(run, true));
  return {
    runs: rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    unreadable,
  };
}

export async function visitArchive(dataDir, collect, since) {
  let unreadable = 0;
  const folder = join(dataDir, 'archive');
  const files = await readdir(folder, { withFileTypes: true }).catch((e) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/i.test(file.name))
      continue;
    try {
      const path = join(folder, file.name);
      if (since && (await stat(path)).mtimeMs < since) continue;
      const run = JSON.parse(await readArchive(path, 'utf8'));
      if (run.id + '.json' !== file.name) {
        unreadable++;
        continue;
      }
      collect(run);
    } catch {
      unreadable++;
    }
  }
  return unreadable;
}
export function deskList(office, expedition) {
  const runs = office.runs
    .map((r) => {
      const target = deskTarget(r, office.runs);
      const waiting =
        !!target.consultationId && !target.answered && !isFindings(r) && !revisionReport(r);
      const roles = [
        ...new Set([
          ...(r.tasks || []).map((t) => t.roleId),
          ...Object.keys(r.agents || {}).filter((id) => r.agents[id].assignment),
        ]),
      ];

      return {
        id: r.id,
        requestLabel: requestLabel(r),
        progress: target.answered ? '回答済み' : progress(r),
        label: r.project?.label || '個別案件',
        createdAt: r.createdAt,
        status: r.status,
        waiting,
        roles,
        work: activeWork(r),
      };
    })
    .sort(
      (a, b) =>
        Number(b.progress === 'あなたへの質問') - Number(a.progress === 'あなたへの質問') ||
        Number(b.waiting) - Number(a.waiting) ||
        Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
  return { runs, proposals: proposals(expedition, office.runs) };
}

export function checkProposal(office, expedition, target) {
  const proposal = proposals(expedition, office.runs).find((p) => p.id === target?.id);
  if (!proposal || proposal.revision !== target.revision || expedition.controller) reject();
  return proposal;
}

export function deferProposal(office, expedition, target) {
  const p = checkProposal(office, expedition, target);
  const data = expedition.data;
  expedition.persist({
    ...data,
    candidates: data.candidates.map((c) => (c.id === p.id ? { ...c, deferred: !p.deferred } : c)),
  });
  return { deferred: !p.deferred };
}

function artifactFiles(run) {
  return [
    ...new Set(
      (run.tasks || [])
        .filter((t) => t.roleId === 'builder')
        .flatMap((t) => t.result?.artifacts || []),
    ),
  ]
    .slice(0, 30)
    .map((file) => ({ id: digest([run.id, file]), label: basename(file), file }));
}

// Only display bounded, explicit text/image exports inline. Never launch a file.
function readFile(run, file, read) {
  if (
    !/\.(md|txt|csv|json|png|jpe?g|webp)$/i.test(file) ||
    file.split(/[\\/]/).some((part) => !part || part.startsWith('.')) ||
    /[\x00-\x1f]|secret|credential|password|token|package-lock/i.test(file)
  )
    return;
  let fd;
  try {
    const path = join(run.workspace, file);
    if (realpathSync(path) !== path || (run.project && run.workspace !== run.project.path)) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 2 * 1024 * 1024 ||
      realpathSync(path) !== path
    )
      return;
    if (!read) return true;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== stat.size) return;
    const ext = file.split('.').pop().toLowerCase();
    const mime = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp' }[ext];
    return mime
      ? { image: 'data:image/' + mime + ';base64,' + bytes.toString('base64') }
      : { text: bytes.toString('utf8') };
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function preview(run, host) {
  const p = run.environment?.preview;
  let current;
  try {
    current = host?.servers.get(realpathSync.native(run.workspace));
  } catch {
    return;
  }
  if (
    p?.status === 'ready' &&
    current?.server.listening &&
    current.url === p.url &&
    /^http:\/\/127\.0\.0\.1:\d+\/$/.test(p.url)
  )
    return p.url;
}

export function deskArtifact(run, host, id) {
  const url = preview(run, host);
  if (id === 'preview' && url) return { url };
  const entry = artifactFiles(run).find((a) => a.id === id);
  return (
    (entry && readFile(run, entry.file, true)) ||
    reject('成果物が見つからないか、安全に表示できません。', 404)
  );
}

export function deskDetail(run, office, host) {
  const target = deskTarget(run, office.runs);
  const tasks = resultEntries(run).map((t) => ({
    instruction: t.promptInstruction || t.instruction,
    question: t.result?.consultation?.question,
    role: t.roleId,
    name: run.roles?.find((r) => r.id === t.roleId)?.name || t.roleId,
    attempt: t.attempt,
    startedAt: t.startedAt,
    status: t.status,
    summary: t.result?.summary || t.error,
    content: t.result?.content,
    notes: reportNotes(t.result),
    verification: t.result?.verification || [],
    checks: t.result?.checks || [],
  }));
  const incident = run.escalation;
  const question = incident?.result?.consultation;
  const revision = !target.answered ? revisionReport(run) : null;
  const artifacts = artifactFiles(run).map(({ id, label, file }) => ({
    id,
    label,
    available: !!readFile(run, file, false),
  }));
  if (preview(run, host))
    artifacts.unshift({ id: 'preview', label: '現在の案件プレビュー（最新版）', available: true });
  return {
    target,
    progress: target.answered ? '回答済み' : progress(run),
    kind: run.kind || 'ordinary',
    work: activeWork(run),
    status: run.status,
    label: run.project?.label || '個別案件',
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    recordedQuestion: run.escalation?.result?.consultation?.question,
    recordedError: run.error,
    original: run.rootInstruction || run.instruction,
    additions: run.userAdditions || [],
    parent: run.continueFromRunId,
    reference: run.questionContext?.id,
    tasks,
    artifacts,
    final: run.status === 'completed' ? run.agents?.commander?.result?.content : null,
    blocked: run.archived
      ? '保管済みの履歴は閲覧専用です。'
      : office.busy(run) || office.state().blockedContinuationIds.includes(run.id)
        ? '作業中です。終了後に更新してください。'
        : '',
    revision,
    stopReason:
      !revision && !target.consultationId && ['failed', 'needs_attention'].includes(run.status)
        ? run.error
        : null,
    findings: isFindings(run) && !target.answered ? incident.result.issues : null,
    sender: run.roles?.find((r) => r.id === (incident?.sourceRole || 'commander'))?.name || 'モカ',
    consultation:
      target.consultationId && !target.answered && !isFindings(run) && !revision
        ? {
            explicit: Boolean(questionText(run)),
            question: questionText(run) || stopDetails(run) || incident.result?.summary,
            recommendation: question?.recommendation || '',
            rationale: questionText(run)
              ? question?.rationale || incident.result?.issues?.join('\n') || incident.reason
              : '',
            detail: incident.result?.content || run.error,
          }
        : null,
    history: (run.escalations || []).map((e) => ({
      at: e.createdAt,
      role: e.sourceRole,
      attempt: e.attempt,
      reason: e.reason,
      decision: e.result?.content,
      summary: e.result?.summary,
      status: e.status,
      outcome: e.outcome,
    })),
  };
}

function validateId(requestId) {
  if (
    typeof requestId !== 'string' ||
    !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(requestId || '')
  )
    reject('送信IDが不正です。', 400);
}

// Settle a lost response atomically with intake. A late POST cannot run after
// the UI has been told that the request did not arrive.
export function settleReceipt(office, requestId) {
  validateId(requestId);
  // A negative receipt is only conclusive after the late-request guard is durable.
  if (!office.receipts[requestId]?.id && office.storageError)
    reject(office.storageError.message, 507);
  if (!office.receipts[requestId]) {
    office.receipts[requestId] = { id: null, hash: null };
    office.persist();
    if (office.storageError) reject(office.storageError.message, 507);
  }
  return { id: office.receipts[requestId].id };
}

export function receiptFor(body, receipts) {
  const { requestId } = body;
  validateId(requestId);
  const hash = digest(body);
  const existing = receipts[requestId];
  if (existing && existing.hash !== hash) reject();
  return { requestId, hash, id: existing?.id };
}

export function checkContinuation(run, runs, target) {
  const current = deskTarget(run, runs);
  if (
    current.answered ||
    (target && !matchesTarget(current, target)) ||
    (!target && current.consultationId && runs.some((r) => r.continueFromRunId === run.id))
  )
    reject();
  return current;
}

export function deskSubmission(body, office, expedition) {
  const { action, target, instruction, requestId } = body;
  const common = { instruction, requestId };
  if (action === 'start') {
    const candidate = checkProposal(office, expedition, target);
    return {
      ...common,
      kind: 'ordinary',
      candidateId: candidate.id,
      projectId: body.projectId,
      workspace: body.workspace,
    };
  }
  const run = office.runs.find((r) => r.id === target?.runId);
  if (!run || office.busy(run) || !matchesTarget(deskTarget(run, office.runs), target)) reject();
  if (action === 'ask' && run.kind !== 'question')
    return {
      ...common,
      kind: 'question',
      questionRunId: run.id,
      workspace: run.workspace,
      projectId: run.project?.id,
    };
  if (
    target.answered ||
    (target.consultationId
      ? action !== 'answer'
      : action !== (run.kind === 'question' ? 'ask' : 'revise'))
  )
    reject();
  return { ...common, continueFromRunId: run.id, target };
}
