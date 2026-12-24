import { createHash } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import { visitArchive } from './desk.mjs';
import { workSuggestions } from './work-suggestions.mjs';

const day = 86400000;
const today = (now) => Math.floor((now + 9 * 3600000) / day) * day - 9 * 3600000;
const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// Older records only identify the newest run. New records cover every run
// observed at the time, even if some of those dependencies are later resolved.
function coversEvidence(records) {
  const legacy = new Set();
  const known = new Set();
  for (const record of records) {
    if (Array.isArray(record)) {
      for (const key of record) known.add(key);
    } else legacy.add(record);
  }
  return (keys) => legacy.has(keys[0]) || keys.every((key) => known.has(key));
}

// Keep only the inputs to the rules. Never send raw history to the overlay or a model.
function compact(run) {
  const {
    id,
    createdAt,
    updatedAt,
    workspace,
    project,
    status,
    error,
    instruction,
    rootInstruction,
    continueFromRunId,
    suggestionKey,
    suggestionEvidence,
  } = run;
  const report = run.agents?.commander?.result || run.tasks?.at?.(-1)?.result;
  const result = report && {
    summary: report.summary,
    content: report.content,
    issues: Array.isArray(report.issues) ? report.issues : [],
  };
  return {
    id,
    createdAt,
    updatedAt,
    workspace,
    project,
    status,
    error,
    instruction,
    rootInstruction,
    continueFromRunId: continueFromRunId || run.priorRun?.id,
    suggestionKey,
    suggestionEvidence,
    agents: { commander: { result } },
  };
}

export class SuggestionFeed {
  #history = new Map();
  #day;
  #items;
  unreadable = 0;
  constructor(office, expedition, clock = Date.now) {
    this.clock = clock;
    const now = clock();
    this.office = office;
    this.expedition = expedition;
    for (const r of office.runs) this.record(r, now);
    // One incremental index per server process, including runs beyond the 30 in the UI.
    this.ready = visitArchive(office.dataDir, (r) => this.record(r, now), today(now) - 13 * day)
      .then((count) => {
        this.unreadable = count;
      })
      .catch(() => {
        this.unreadable = -1;
      });
  }

  record(run, now = this.clock()) {
    if (
      !['completed', 'needs_attention', 'failed'].includes(run.status) ||
      typeof run.workspace !== 'string' ||
      !isAbsolute(run.workspace || '') ||
      !(Date.parse(run.createdAt) >= today(now) - 13 * day)
    )
      return;
    this.#history.set(run.id, compact(run));
    this.#items = null;
  }

  list(now = this.clock()) {
    if (!this.#items || this.#day !== today(now)) {
      this.#day = today(now);
      for (const [id, r] of this.#history)
        if (Date.parse(r.createdAt) < this.#day - 13 * day) this.#history.delete(id);
      const input = [...this.#history.values()].filter((r) => !r.suggestionKey);
      this.#items = workSuggestions(input, now).map((s) => {
        const id = 'work-' + digest([s.workspace, s.id]);
        const source = this.#history.get(s.runIds[0]);
        const label = source.project?.label || basename(s.workspace);
        const evidence = s.runIds.map((id) => ({ id, at: this.#history.get(id).createdAt }));
        return {
          id,
          keys: s.runIds.map((runId) => digest([id, runId])),
          label,
          priority: s.priority,
          kind: s.kind,
          title: s.title,
          reason: s.reason,
          instruction: s.instruction,
          evidence,
        };
      });
    }
    const investigations = [];
    for (const r of [...this.#history.values(), ...this.office.runs])
      if (r.suggestionKey && !['failed', 'cancelled'].includes(r.status))
        investigations.push(r.suggestionEvidence || r.suggestionKey);
    const requested = coversEvidence(investigations);
    const held = coversEvidence(this.expedition.data.deferredSuggestions || []);
    return this.#items
      .filter((p) => !requested(p.keys))
      .map(({ keys, ...item }) => {
        const deferred = held(keys);
        return { ...item, deferred, revision: digest([item, deferred]) };
      })
      .sort((a, b) => Number(a.deferred) - Number(b.deferred));
  }

  #resolve(target) {
    const item = this.list().find((p) => p.id === target?.id && p.revision === target.revision);
    if (!item)
      throw Object.assign(Error('提案が更新されました。最新の内容を確認してください。'), {
        status: 409,
      });
    return { item, keys: this.#items.find((p) => p.id === item.id).keys };
  }

  defer(target) {
    const { item, keys } = this.#resolve(target);
    const data = this.expedition.data;
    const otherKeys = new Set(this.#items.filter((p) => p.id !== item.id).flatMap((p) => p.keys));
    const deferredSuggestions = (data.deferredSuggestions || []).filter((entry) =>
      Array.isArray(entry) ? entry.some((key) => otherKeys.has(key)) : otherKeys.has(entry),
    );
    if (!item.deferred) deferredSuggestions.push(keys);
    this.expedition.persist({ ...data, deferredSuggestions });
    return { deferred: !item.deferred };
  }

  question({ target, instruction }) {
    const { item, keys } = this.#resolve(target);
    const source = this.#history.get(item.evidence[0].id);
    return {
      kind: 'question',
      workspace: source.workspace,
      projectId: source.project?.id,
      instruction,
      suggestionKey: keys[0],
      suggestionEvidence: keys,
      requestContext: {
        scope: [
          item.title,
          item.reason,
          '根拠の実行日時（最新10件まで・日本時間）',
          ...item.evidence
            .slice(0, 10)
            .map(
              (e) =>
                new Date(e.at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) +
                ' #' +
                e.id.slice(0, 8),
            ),
          'この集計と対象フォルダから読み取れる範囲で回答し、未確認の事実・現在の状態を断定しないでください。',
        ].join('\n'),
      },
    };
  }
}
