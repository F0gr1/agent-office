import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  rmdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { conflicts, workspaceIdentity } from '../orchestrator.mjs';
import { reviewModel as requested } from './codex-runner.mjs';
import { sampleLoad } from './machine-load.mjs';
import { reviewLoadIssue, reviewDiskIssue, staleAfterMs } from './machine-policy.mjs';
import { digest, ReviewIssue, reviewRequest, reviewSnapshot } from './review-snapshot.mjs';
import {
  promptFor,
  report,
  resolveReviewer,
  unsafeReport,
  validateReviewInput,
} from './review-runner.mjs';

const limit = 2;
const pending = (row) => ['waiting', 'review_pending'].includes(row.status);
const active = (row) => ['preparing', 'starting', 'running', 'cancelling'].includes(row.status);
const reserved = (row) => active(row) || row.status === 'needs_attention';
const nextRole = (row) => (row.tasks.length ? 'reviewer' : 'commander');
const nextStatus = (row) => (row.tasks.length ? 'review_pending' : 'waiting');
const now = () => new Date().toISOString();
const error = (status, message) => Object.assign(Error(message), { status });
const storageError = 'レビュー台帳を保存できません。追加起動を停止して保存を再試行します';
const interrupted = '中断した担当の終了を確認できません。自動再実行を停止しました';

function recover(row) {
  if (!active(row)) return row;
  if (row.status === 'preparing') return { ...row, status: nextStatus(row), reason: '再開待ち' };
  // Older ledgers had no cancelFrom. An empty task list also proves that
  // nothing could have launched, since starting always saves the task first.
  if (
    row.status === 'cancelling' &&
    !row.scratch &&
    ((row.cancelFrom === undefined && !row.tasks.length) ||
      (row.cancelFrom === 'preparing' && row.tasks.every((task) => task.finishedAt)))
  )
    return { ...row, status: 'cancelled', cancelFrom: undefined, reason: '', finishedAt: now() };
  return { ...row, status: 'needs_attention', reason: interrupted };
}

function scratchRemoved(path) {
  try {
    return !lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

export { reviewLoadIssue };

function writeLedger(file, rows) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(
      temp,
      JSON.stringify({ version: 1, checksum: digest(JSON.stringify(rows)), rows }),
      {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      },
    );
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function readLedger(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  if (
    data.version !== 1 ||
    !Array.isArray(data.rows) ||
    digest(JSON.stringify(data.rows)) !== data.checksum ||
    data.rows.some(
      (row) =>
        !Array.isArray(row.tasks) ||
        (row.scratch !== undefined &&
          (!isAbsolute(row.scratch.path) ||
            !isAbsolute(row.scratch.nativePath) ||
            !Array.isArray(row.scratch.lineage) ||
            !row.scratch.id ||
            row.scratch.lineage[0] !== row.scratch.id)) ||
        (!pending(row) &&
          !reserved(row) &&
          !['completed', 'failed', 'cancelled'].includes(row.status)) ||
        (reserved(row) && (!row.workspace || !row.identity)),
    )
  )
    throw Error('台帳の形式が不正です');
  return data.rows;
}

// Keep only independently checked execution fields from the SSH response.
function recordPeerLaunch(task, answer) {
  const { launch, spawnedAt, exitCode, usage, catalog } = answer;
  if (
    !launch ||
    exitCode !== 0 ||
    typeof spawnedAt !== 'string' ||
    !Number.isFinite(Date.parse(spawnedAt)) ||
    new Date(spawnedAt).toISOString() !== spawnedAt
  )
    throw new ReviewIssue('サブでの起動と正常終了を確認できません');
  if (
    launch.model !== requested.model ||
    launch.effort !== requested.effort ||
    launch.readOnly !== true
  )
    throw new ReviewIssue('サブのモデル指定を確認できません');
  task.launch = { model: launch.model, effort: launch.effort, readOnly: true };
  task.resolved = requested;
  task.spawnedAt = spawnedAt;
  task.exitCode = exitCode;
  if (catalog) {
    const { source, fetchedAt, cliVersion } = catalog;
    if (
      [source, fetchedAt, cliVersion].every(
        (v) => typeof v === 'string' && v.length < 128 && !unsafeReport(v),
      )
    )
      task.catalog = { source, fetchedAt, cliVersion };
  }
  for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens']) {
    if (Number.isSafeInteger(usage?.[key]) && usage[key] >= 0)
      (task.usage ??= {})[key] = usage[key];
  }
}

export class ReviewQueue {
  constructor({
    office,
    projectFor,
    machines,
    exclusiveBusy,
    sample = sampleLoad,
    snapshot = reviewSnapshot,
    resolve = resolveReviewer,
    save = writeLedger,
  }) {
    Object.assign(this, {
      office,
      projectFor,
      machines,
      exclusiveBusy,
      sample,
      snapshot,
      resolve,
      save,
    });
    this.file = join(office.dataDir, 'reviews.json');
    this.controllers = new Map();
    this.saved = this.rows = [];
    this.closed = true;
  }

  // Only the successful loopback listener owns the ledger. Never start from a
  // constructor, a pre-listen probe, or an alternative preview port.
  open() {
    if (!this.closed || this.timer || this.fatal) return;
    this.closed = false;
    this.office.reviewQueue = this;
    try {
      const rows = readLedger(this.file);
      if (rows.some((row) => row.tasks.some((task) => unsafeReport(task.result)))) {
        // Do not expose reports or rewrite the ledger. Physical reservations
        // are still known and must not block work in unrelated directories.
        this.fatal = '過去の回答の安全性を確認できないためレビューを停止しました';
        this.saved = rows
          .filter(reserved)
          .map(({ id, sequence, workspace, identity, scratch, target }) => ({
            id,
            sequence,
            workspace,
            identity,
            scratch,
            target,
            tasks: [],
            status: 'needs_attention',
            reason: this.fatal,
          }));
        return;
      }
      this.saved = this.rows = rows;
    } catch {
      this.unknownReservations = true;
      this.fatal = 'レビュー台帳を読み取れません。元のファイルを保護して停止しました';
      return;
    }
    if (this.rows.some(active)) this.commit(this.rows.map(recover));
    this.timer = setInterval(() => void this.tick(), 15000).unref();
  }

  close() {
    if (this.closed || this.closing) return this.closing?.promise;
    this.closing = Promise.withResolvers();
    clearInterval(this.timer);
    // Keep the port until the runners have exited and cleanup is durable.
    // The CLI escalates after 1.5s and the server exits after 3s.
    this.deadline = setTimeout(() => this.finishClose(true), 2500).unref();
    for (const controller of this.controllers.values()) controller.abort();
    this.finishClose();
    return this.closing.promise;
  }

  finishClose(timeout = false) {
    if (!this.closing || this.closed || (!timeout && this.controllers.size)) return;
    clearTimeout(this.deadline);
    if (this.unsaved) this.commit(this.rows);
    this.closed = true;
    this.closing.resolve();
  }

  get busy() {
    return !!this.unknownReservations || this.saved.some(reserved);
  }

  conflicts(kind, target, exclusive = false) {
    return (
      !!this.unknownReservations ||
      this.saved.some((row) => {
        if (!reserved(row)) return false;
        const current = workspaceIdentity(row.workspace);
        return (
          exclusive ||
          current?.id !== row.identity ||
          (row.scratch && conflicts(kind, target, { kind: 'question' }, row.scratch)) ||
          conflicts(kind, target, { kind: 'question' }, current)
        );
      })
    );
  }

  // Readers and conflict checks only see the last durable version. A failed
  // terminal save retains the reservation and retries the write, never the task.
  commit(rows, retain = true) {
    if (this.closed || this.fatal || this.office.reviewQueue !== this) return false;
    try {
      this.save(this.file, rows);
      this.saved = this.rows = rows;
      this.unsaved = false;
    } catch {
      if (retain) this.rows = rows;
      this.unsaved = true;
    }
    this.office.notify();
    return !this.unsaved;
  }

  change(id, fields, retain = true) {
    // Release the persisted directory only together with the end of its reservation.
    if (fields.status && !reserved(fields))
      fields = { ...fields, scratch: undefined, cancelFrom: undefined };
    return this.commit(
      this.rows.map((r) => (r.id === id ? { ...r, ...fields } : r)),
      retain,
    );
  }

  assertReady(allowUnsaved = false) {
    if (this.closing || this.closed) throw error(507, 'レビューの受付を終了しています');
    if (this.fatal || (this.unsaved && !allowUnsaved)) throw error(507, this.fatal || storageError);
  }

  workspace(target) {
    let project;
    try {
      project = this.projectFor(target.projectId);
    } catch {
      return null;
    }
    if (!project?.available || project.reviewRepo !== target.repo) return null;
    const workspace = workspaceIdentity(project.path);
    if (workspace && this.machines) workspace.route = this.machines.reviewRoute(project, target);
    return workspace;
  }

  enqueue(body) {
    this.assertReady();
    const { key, target } = reviewRequest(body);
    const same = (r) => JSON.stringify(r.target) === JSON.stringify(target);
    const prior = this.rows.find((r) => r.keys.includes(key));
    if (prior && !same(prior)) throw error(409, '同じ依頼キーでレビュー対象を変更できません');
    const existing = prior || this.rows.find(same);
    if (existing) {
      if (!prior && !this.change(existing.id, { keys: [...existing.keys, key] }, false))
        throw error(507, storageError);
      return [200, this.detail(existing.id)];
    }
    const source = this.workspace(target);
    if (!source) throw error(400, 'レビューを許可した登録案件とリポジトリを指定してください');
    const row = {
      id: randomUUID(),
      sequence: this.rows.length + 1,
      keys: [key],
      target,
      workspace: source.path,
      identity: source.id,
      createdAt: now(),
      status: 'waiting',
      reason: '負荷の確認待ち',
      requested,
      tasks: [],
    };
    if (!this.commit([...this.rows, row], false)) throw error(507, storageError);
    return [202, this.detail(row.id)];
  }

  detail(id) {
    const row = this.saved.find((r) => r.id === id);
    if (!row) throw error(404, 'レビューが見つかりません');
    const { keys, workspace, identity, scratch, cancelFrom, ...detail } = row;
    return { ...detail, error: this.fatal || (this.unsaved ? storageError : undefined) };
  }

  view(history = Infinity) {
    const list = this.saved.filter((r) => pending(r) || reserved(r));
    const recent = this.saved.filter((r) => !pending(r) && !reserved(r));
    if (recent.length > history)
      recent.sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''));
    return {
      running: list.filter(active).length,
      waiting: list.filter(pending).length,
      attention: list.filter((r) => r.status === 'needs_attention').length,
      limit,
      error: this.fatal || (this.unsaved ? storageError : undefined),
      unsaved: !!this.unsaved,
      items: [...list, ...recent.slice(0, history)]
        .sort((a, b) => a.sequence - b.sequence)
        .map(({ id, sequence, target, status, reason, tasks }) => ({
          id,
          sequence,
          ...target,
          status,
          reason,
          role: tasks.at(-1)?.role,
          destination: tasks.at(-1)?.destination,
          attemptId: tasks.at(-1)?.attemptId,
          verdict: status === 'completed' ? tasks.at(-1).result.verdict : undefined,
        })),
    };
  }

  cancel(id) {
    // Even when a write failed, stop every requested runner. Consult the
    // latest in-memory state so a late cancel cannot erase a finished result.
    this.assertReady(true);
    const row = this.rows.find((r) => r.id === id);
    if (!row) throw error(404, 'レビューが見つかりません');
    const controller = this.controllers.get(id);
    if (!pending(row) && !controller) {
      if (this.unsaved) throw error(507, storageError);
      throw error(409, '実行中または待機中のレビューを指定してください');
    }
    const saved = this.change(
      id,
      controller
        ? { status: 'cancelling', cancelFrom: row.cancelFrom ?? row.status, reason: '停止を確認中' }
        : { status: 'cancelled', reason: '', finishedAt: now() },
    );
    controller?.abort();
    if (!saved) throw error(507, storageError);
    return this.detail(id);
  }

  confirmStopped(id) {
    this.assertReady();
    const row = this.saved.find((r) => r.id === id);
    if (!row) throw error(404, 'レビューが見つかりません');
    if (row.status !== 'needs_attention' || this.controllers.has(id))
      throw error(409, '終了を確認した要確認のレビューだけを指定してください');
    if (row.scratch && !scratchRemoved(row.scratch.path))
      throw error(409, '一時領域の後始末を確認できないため予約を維持します');
    if (
      !this.change(
        id,
        {
          status: 'cancelled',
          reason: '受付が担当の停止と一時領域の後始末を確認しました',
          finishedAt: now(),
        },
        false,
      )
    )
      throw error(507, storageError);
    return this.detail(id);
  }

  async load(occupied) {
    const started = Date.now();
    try {
      const load = await this.sample();
      const storage = reviewDiskIssue(this.office.dataDir, tmpdir());
      return {
        reason: storage || reviewLoadIssue(load, started, occupied),
        canStore:
          !storage &&
          Date.now() >= started &&
          Date.now() - started < staleAfterMs &&
          Number.isSafeInteger(load?.diskFreeBytes) &&
          load.diskFreeBytes >= 1024 ** 3,
      };
    } catch {
      return { reason: '負荷を確認できません', canStore: false };
    }
  }

  checkSource(row) {
    const current = this.workspace(row.target);
    if (!current || current.id !== row.identity || current.path !== row.workspace)
      throw new ReviewIssue('登録案件の参照先または許可が変わりました');
    return current;
  }

  // Storage and contention gate new launches, never an already verified result.
  checkAdmission(row, route) {
    const current = this.checkSource(row);
    if (route && current.route !== route)
      throw new ReviewIssue('サブの転送許可または接続設定が変わりました', true);
    if (this.office.storageError) throw new ReviewIssue('通常の作業履歴の保存待ち', true);
    if (this.exclusiveBusy() || this.office.conflictsWithRuns('question', current))
      throw new ReviewIssue('同じ作業フォルダまたは排他作業の終了待ち', true);
  }

  async tick() {
    if (this.closed || this.closing || this.fatal || this.checking) return;
    this.checking = true;
    try {
      if (this.unsaved && !this.commit(this.rows)) return;
      // An unavailable machine need only be measured once per pass. Successful
      // admissions always recheck the load immediately before the actual spawn.
      let unavailable;
      const peerIssues = new Map();
      const waiting = new Map();
      for (const row of this.rows.filter(pending)) {
        if (this.closing || this.unsaved) return;
        const occupied = this.rows.filter(reserved).length;
        if (occupied >= limit) {
          const reason = '同時実行枠の空き待ち';
          if (this.rows.some((r) => pending(r) && r.reason !== reason))
            this.commit(this.rows.map((r) => (pending(r) ? { ...r, reason } : r)));
          return;
        }
        const local = unavailable ?? (await this.load(occupied));
        if (this.closing || this.unsaved) return;
        if (!pending(this.detail(row.id))) continue;
        let route, started;
        if (local.reason) {
          unavailable = local;
          const role = nextRole(row);
          if (local.canStore && this.machines) route = this.workspace(row.target)?.route;
          let issue;
          if (route) {
            if (this.rows.some((r) => reserved(r) && r.tasks.at(-1)?.destination === 'peer'))
              issue = '実行枠の空き待ちです';
            else {
              started = Date.now();
              issue = peerIssues.get(role) || (await this.machines.probeReview(route, role));
              if (issue) peerIssues.set(role, issue);
            }
          }
          if (this.closing || this.unsaved) return;
          if (!pending(this.detail(row.id))) continue;
          if (!route || issue) {
            const reason = issue
              ? `${route.localName}は${local.reason}。${route.peerName}は${issue}`
              : local.reason;
            if (row.reason !== reason) waiting.set(row.id, reason);
            continue;
          }
        }
        await this.prepare(row, occupied, route, started);
      }
      // Save a backlog's reasons once. A cancellation may have arrived during SSH.
      if (waiting.size && !this.closing && !this.unsaved)
        this.commit(
          this.rows.map((r) =>
            pending(r) && waiting.has(r.id) ? { ...r, reason: waiting.get(r.id) } : r,
          ),
        );
    } finally {
      this.checking = false;
    }
  }

  async prepare(row, occupied, route, probedAt) {
    const { id, target } = row;
    const controller = new AbortController();
    const { signal } = controller;
    let dir;
    try {
      this.checkAdmission(row, route);
      const roleId = nextRole(row);
      const { role, runner } = route ? {} : this.resolve(roleId);
      if (
        !route &&
        (role.id !== roleId ||
          role.model !== requested.model ||
          role.effort !== requested.effort ||
          role.provider !== 'codex')
      )
        throw new ReviewIssue('モデル指定を確認できません');
      if (!this.change(id, { status: 'preparing', reason: '固定HEADと差分を確認中' }, false))
        return;
      this.controllers.set(id, controller);
      const { patch, mergeBase, patchHash, verify } = await this.snapshot(
        row.workspace,
        target,
        signal,
      );
      if (row.patchHash && row.patchHash !== patchHash)
        throw new ReviewIssue('検証済み差分が変わりました');
      const input = { role: roleId, patch, patchHash, focus: row.tasks[0]?.result?.content };
      if (route) validateReviewInput(input);
      const started = probedAt ?? Date.now();
      const reason = route
        ? reviewDiskIssue(this.office.dataDir, tmpdir())
        : (await this.load(occupied)).reason;
      if (reason) throw new ReviewIssue(reason, true);
      await verify();
      signal.throwIfAborted();
      this.checkAdmission(row, route);
      const attemptId = randomUUID();
      let isolated;
      if (!route) {
        const temp = realpathSync(tmpdir());
        const scratch = workspaceIdentity(temp);
        if (!scratch || scratch.lineage.includes(row.identity))
          throw new ReviewIssue('独立した一時領域を確保できません');
        // Let reception identify this exact attempt in a surviving CLI's -C
        // argument without storing process logs, credentials or a reusable PID.
        dir = mkdtempSync(join(temp, 'office-review-' + attemptId + '-'));
        chmodSync(dir, 0o500);
        isolated = workspaceIdentity(dir);
        if (!isolated || this.office.conflictsWithRuns('question', isolated))
          throw new ReviewIssue('独立した一時領域を確認できません', true);
      }
      if (
        this.unsaved ||
        this.closing ||
        Date.now() - started >= staleAfterMs ||
        Date.now() < started
      )
        throw new ReviewIssue('最新の負荷を再確認します', true);
      const task = {
        role: roleId,
        attemptId,
        requested,
        destination: route ? 'peer' : 'local',
        peerHost: route?.target,
        resolved: role && { provider: role.provider, model: role.model, effort: role.effort },
        catalog: role?.modelSelection?.catalog,
        independentExecutionVerification: 'unverified',
        startingAt: now(),
      };
      if (
        !this.change(
          id,
          {
            status: 'starting',
            scratch: isolated,
            reason: route ? route.peerName + 'の実行結果を待っています' : '',
            mergeBase,
            patchHash,
            tasks: [...row.tasks, { ...task }],
          },
          false,
        )
      )
        throw new ReviewIssue(storageError, true);
      if (route) this.checkAdmission(row, route);
      if (Date.now() - started >= staleAfterMs || Date.now() < started)
        throw new ReviewIssue('最新の負荷を再確認します', true);
      const run = { kind: 'dot-review', workspace: dir };
      void this.execute(
        row,
        task,
        dir,
        route
          ? () => this.machines.runReview(route, { id: attemptId, ...input }, signal)
          : () =>
              runner({
                run,
                role,
                signal,
                prompt: promptFor({ ...input, target }),
                onEvent: () => {},
                onSpawn: (launch) => {
                  if (this.closed || this.controllers.get(id) !== controller) return;
                  task.spawnedAt = now();
                  task.launch = launch;
                  this.change(id, {
                    status: signal.aborted ? 'cancelling' : 'running',
                    tasks: [...row.tasks, { ...task }],
                  });
                },
                onUsage: (usage) => {
                  task.usage = usage;
                },
                onExit: (code) => {
                  task.exitCode = code;
                },
              }),
        verify,
      );
      return;
    } catch (e) {
      this.controllers.delete(id);
      try {
        if (dir) rmdirSync(dir);
      } catch {
        this.change(id, { status: 'needs_attention', reason: '一時領域の削除を確認できません' });
        return;
      }
      if (this.closed) return;
      if (this.closing && this.rows.find((r) => r.id === id).status === 'preparing')
        this.change(id, { status: nextStatus(row), reason: '再開待ち' });
      else if (signal.aborted)
        this.change(id, { status: 'cancelled', reason: '', finishedAt: now() });
      else if (e instanceof ReviewIssue && e.wait) {
        if (this.rows.find((r) => r.id === id).reason !== e.message)
          this.change(id, { status: nextStatus(row), reason: e.message, tasks: row.tasks });
      } else
        this.change(id, {
          status: 'failed',
          reason: e instanceof ReviewIssue ? e.message : 'レビュー資料を準備できません',
          finishedAt: now(),
        });
    } finally {
      this.finishClose();
    }
  }

  async execute(row, task, dir, start, verify) {
    const { id } = row;
    const { signal } = this.controllers.get(id);
    let status = 'failed',
      reason = '';
    let tasks = [...row.tasks, task];
    try {
      signal.throwIfAborted();
      let answer = await start();
      if (task.destination === 'peer') {
        if (answer.status === 'unknown') {
          status = 'needs_attention';
          reason = 'サブでの終了を確認できません。自動再実行を停止しました';
          return;
        }
        if (answer.status === 'refused') {
          tasks = row.tasks;
          status = nextStatus(row);
          reason = 'サブの未着手を確認しました。再判定を待っています';
          return;
        }
        if (answer.status === 'cancelled') {
          status = 'cancelled';
          return;
        }
        if (answer.status !== 'done') throw new ReviewIssue('サブでレビューに失敗しました');
        recordPeerLaunch(task, answer);
        answer = answer.result;
      }
      const result = report(answer);
      signal.throwIfAborted();
      if (
        !task.spawnedAt ||
        task.launch?.model !== requested.model ||
        task.launch?.effort !== requested.effort ||
        task.launch?.readOnly !== true
      )
        throw new ReviewIssue('モデルの起動を確認できません');
      await verify();
      const current = this.checkSource(row);
      if (task.destination === 'peer' && current.route?.target !== task.peerHost)
        throw new ReviewIssue('サブの転送許可または接続設定が変わりました');
      task.result = result;
      if (task.role === 'commander') {
        if (result.verdict === 'blocked')
          throw new ReviewIssue('指揮官が確認を完了できませんでした');
        status = 'review_pending';
        reason = 'レビュワーの起動待ち';
      } else status = 'completed';
    } catch (e) {
      reason =
        e instanceof ReviewIssue && e.wait
          ? '実行後に固定HEADと比較元を再確認できず、結果を採用しませんでした。自動再試行しません'
          : e instanceof ReviewIssue
            ? e.message
            : '担当の実行を確認できませんでした';
    } finally {
      if (status !== 'needs_attention') task.finishedAt = now();
      if (signal.aborted && status !== 'needs_attention') {
        delete task.result;
        status = 'cancelled';
        reason = this.closing ? 'Officeの終了に伴い担当を停止しました' : '';
      }
      try {
        if (dir) rmdirSync(dir);
      } catch {
        status = 'needs_attention';
        reason = '一時領域の削除を確認できません';
      }
      this.controllers.delete(id);
      if (!this.closed)
        this.change(id, {
          status,
          reason,
          tasks,
          ...(!pending({ status }) && status !== 'needs_attention' ? { finishedAt: now() } : {}),
        });
      this.finishClose();
    }
  }
}
