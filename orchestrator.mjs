import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  lstatSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { roles, specialistIds, runModes, roleForMode } from './lib/roles.mjs';
import { defaultSettings, validateSettings } from './lib/settings.mjs';
import { resolveMode } from './projects.mjs';
import { taskPrompt } from './lib/prompts.mjs';
import { prepareSkillApplication } from './lib/skills.mjs';
import { validateDispatch, dispatchInstruction } from './lib/dispatch.mjs';
import { modelCatalog, normalizeSelection, resolveModel } from './lib/model-selection.mjs';
import { makeContinuation, ContinuationError } from './lib/continuation.mjs';
import { validateRequestContext, RequestContextError } from './lib/request-context.mjs';
import { cliRunner, findCodex, validateResult } from './lib/codex-runner.mjs';
import { saveAttachments, readAttachment } from './lib/attachments.mjs';
import {
  inspectSkillDrafts,
  publishSkillDrafts,
  skillDraftSnapshot,
} from './lib/project-skill-drafts.mjs';
import {
  MAX_ESCALATIONS,
  MAX_IMPLEMENTATION_ROUNDS,
  safeErrorMessage,
  incidentEvidence,
  isPermissionBlock,
} from './lib/escalation.mjs';

export { roles, cliRunner, findCodex, validateResult, ContinuationError, RequestContextError };

export class AcceptanceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function outOfSpace(error) {
  return error.code === 'ENOSPC' || error.code === 'EDQUOT';
}

function removeStaged(path, recursive = false) {
  try {
    rmSync(path, { force: true, recursive });
  } catch (error) {
    console.error('Officeの一時データを削除できませんでした。', error.code);
  }
}

function writeSnapshot(file, data) {
  const temporary = file + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    removeStaged(temporary);
    throw error;
  }
}

export function workspaceIdentity(path) {
  try {
    // Keep the spelling used by resolveProjectInput and the intake ledgers.
    // Native realpath can change case on macOS. Use it only for conflict checks.
    const registeredPath = realpathSync(path);
    const nativePath = realpathSync.native(registeredPath);
    // macOS can expose the same directory through distinct realpaths on the Data volume.
    const lineage = [];
    for (let dir = nativePath; ; dir = dirname(dir)) {
      const stat = statSync(dir, { bigint: true });
      if (!stat.isDirectory()) return null;
      lineage.push(`${stat.dev}:${stat.ino}`);
      if (dirname(dir) === dir) break;
    }
    return { path: registeredPath, nativePath, id: lineage[0], lineage };
  } catch {
    // An unavailable directory or ancestor cannot establish independence.
    return null;
  }
}

export function conflicts(kind, workspace, active, other) {
  return (
    !['ordinary', 'question'].includes(kind) ||
    !['ordinary', 'question'].includes(active.kind) ||
    active.slackIntake ||
    active.automationKey !== undefined ||
    active.candidateId ||
    !workspace ||
    !other ||
    workspace.nativePath === other.nativePath ||
    workspace.nativePath.startsWith(join(other.nativePath, sep)) ||
    other.nativePath.startsWith(join(workspace.nativePath, sep)) ||
    workspace.lineage.includes(other.id) ||
    other.lineage.includes(workspace.id)
  );
}

function checkedProject(project, workspace) {
  if (!project) return null;
  if (
    !workspace ||
    (project.path !== workspace.path && workspaceIdentity(project.path)?.id !== workspace.id)
  )
    throw new ContinuationError(400, 'プロジェクトと作業フォルダが一致しません');
  return { id: project.id, label: project.label, path: workspace.path };
}

function legacyRolesForRun(run) {
  return defaultSettings().agents.map((role) => ({
    ...role,
    model: run.agents?.[role.id]?.model || roleForMode(role, run.mode).model,
    effort: run.agents?.[role.id]?.effort || roleForMode(role, run.mode).effort,
    provider: 'codex',
  }));
}

export class Office {
  constructor({
    dataDir,
    workspaceRoot,
    runtime,
    runner,
    hostServices,
    getSettings,
    getModelCatalog,
    commanderPolicy,
    refreshCatalog,
  }) {
    this.dataDir = dataDir;
    this.workspaceRoot = workspaceRoot;
    this.runtime = runtime;
    this.runner = runner || cliRunner(runtime);
    this.hostServices = hostServices;
    this.getSettings = getSettings || defaultSettings;
    this.getModelCatalog = getModelCatalog || modelCatalog;
    this.commanderPolicy = commanderPolicy;
    this.refreshCatalog = refreshCatalog;
    this.listeners = new Set();
    this.controllers = new Map();
    this.pendingSaves = new Set();
    this.storageError = null;
    this.workspaceSnapshots = new WeakMap();
    this.runs = [];
    this.receipts = {};
    const file = join(dataDir, 'state.json');
    if (existsSync(file)) {
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      this.runs = stored.runs || [];
      this.receipts = stored.receipts || {};
      for (const r of this.runs) {
        if (r.slackIntake && r.promise && r.status === 'completed') {
          r.status = 'needs_attention';
          r.error = '最終保存の途中でアプリが再起動しました。Officeの作業履歴を確認してください。';
        }
        delete r.promise;
        if (!Array.isArray(r.roles)) r.roles = legacyRolesForRun(r);
        if (r.environment?.preview?.status === 'ready')
          r.environment.preview = {
            status: 'unavailable',
            reason: 'アプリ再起動後、次の実行時にプレビューを再準備します。',
          };
      }
      for (const r of this.runs)
        if (['running', 'queued'].includes(r.status)) {
          r.status = 'needs_attention';
          r.error =
            'アプリが再起動しました。前の作業の変更内容を確認して新しい依頼を開始してください。';
          for (const a of Object.values(r.agents)) if (a.status === 'working') a.status = 'blocked';
          for (const task of r.tasks || [])
            if (task.status === 'working') {
              task.status = 'blocked';
              task.error = 'アプリ再起動により実行の完了を確認できません';
              task.finishedAt = new Date().toISOString();
            }
          if (
            r.escalation &&
            ['consulting', 'instructed', 'retrying'].includes(r.escalation.status)
          ) {
            r.escalation.status = 'awaiting_user';
            const last = r.escalations?.at(-1);
            if (last) last.status = 'awaiting_user';
          }
        }
    }
    this.persist();
  }
  busy(run) {
    return (
      this.controllers.has(run.id) ||
      this.pendingSaves.has(run) ||
      ['running', 'queued'].includes(run.status)
    );
  }
  conflictsWithRuns(kind, target, exclusive = false) {
    return this.runs.some((run) => {
      if (!this.busy(run)) return false;
      const current = workspaceIdentity(run.workspace);
      const original = this.workspaceSnapshots.get(run);
      return (
        exclusive ||
        conflicts(kind, target, run, current) ||
        !original ||
        current.nativePath !== original.nativePath ||
        current.id !== original.id
      );
    });
  }
  state() {
    const busy = this.runs.filter((run) => this.busy(run));
    // Reuse snapshots for frequent UI updates. Intake always rechecks live paths.
    const snapshot = (run) => {
      if (this.workspaceSnapshots.has(run)) return this.workspaceSnapshots.get(run);
      const identity = workspaceIdentity(run.workspace);
      // An unavailable volume may reappear on the next state update.
      if (identity) this.workspaceSnapshots.set(run, identity);
      return identity;
    };
    return {
      storageError: this.storageError,
      ...(this.reviewQueue ? { reviewQueue: this.reviewQueue.view(10) } : {}),
      runs: this.runs,
      blockedContinuationIds: this.runs
        .filter(
          (run) =>
            this.reviewQueue?.conflicts(run.kind || 'ordinary', snapshot(run)) ||
            busy.some((other) =>
              conflicts(run.kind || 'ordinary', snapshot(run), other, snapshot(other)),
            ),
        )
        .map((run) => run.id),
      activeRunId: this.runs.find((r) => ['running', 'queued'].includes(r.status))?.id || null,
      roles: validateSettings(this.getSettings()).agents,
      supportedModes: runModes,
      capabilities: {
        continuation: true,
        automaticDispatch: true,
        taskHistory: true,
        projectSetup: true,
        modelSelection: true,
        questions: true,
        expedition: true,
        reviewQueue: Boolean(this.reviewQueue),
      },
      runtime: { available: this.runtime.available, version: this.runtime.version },
      workspaceRoot: this.workspaceRoot,
    };
  }
  notify() {
    for (const fn of this.listeners) fn(this.state());
  }
  storageFailure(error) {
    if (!outOfSpace(error)) throw error;
    if (this.storageError?.code !== error.code) {
      this.storageError = {
        code: error.code,
        message:
          '空き容量不足で作業履歴を保存できていません。Officeを閉じずに空き容量を確保してください。5秒ごとに保存を再試行します。',
      };
      console.error(this.storageError.message, error.code);
    }
    this.retryTimer ??= setTimeout(() => {
      this.retryTimer = null;
      this.persist();
    }, 5000).unref();
    this.notify();
  }
  persist(rollback) {
    const newArchives = [];
    try {
      if (!existsSync(this.dataDir)) mkdirSync(this.dataDir, { recursive: true });
      // Archive from a copy so a failed write cannot evict a run from the live history.
      const runs =
        this.runs.length > 30 ? this.trimHistory([...this.runs], newArchives) : this.runs;
      writeSnapshot(join(this.dataDir, 'state.json'), { runs, receipts: this.receipts });
      this.runs = runs;
    } catch (error) {
      for (const file of newArchives) removeStaged(file);
      rollback?.();
      this.storageFailure(error);
      return false;
    }
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.storageError = null;
    for (const run of this.pendingSaves) {
      this.pendingSaves.delete(run);
      delete run.promise;
      try {
        this.onRunSaved?.(run);
      } catch {
        console.error('Timesへの完了通知を保存できませんでした。');
      }
    }
    this.notify();
    return true;
  }
  recordEvent(run, role, type, message, taskId = null) {
    run.updatedAt = new Date().toISOString();
    run.events.push({ at: run.updatedAt, role, type, message, taskId });
    if (taskId) {
      const task = run.tasks?.find((item) => item.id === taskId);
      if (task) {
        task.lastActivity = message;
        task.lastEventAt = run.updatedAt;
      }
    }
    run.events = run.events.slice(-400);
  }
  event(run, role, type, message, taskId = null) {
    this.recordEvent(run, role, type, message, taskId);
    if (this.storageError) this.notify();
    else this.persist();
  }
  start({
    receipt,
    kind,
    instruction,
    workspace,
    mode,
    specialists,
    project,
    continueFromRunId,
    requestContext,
    attachments,
    modelSelection,
    candidateId,
    suggestionKey,
    suggestionEvidence,
    questionRunId,
    slackIntake,
    automationIntake,
  }) {
    if (this.storageError && !this.persist())
      throw new AcceptanceError(507, this.storageError.message);
    let continuation = null;
    let preparationBaseline;
    if (continueFromRunId !== undefined) {
      let source = this.runs.find((r) => r.id === continueFromRunId);
      if (!source) throw new ContinuationError(404, '継続元の依頼が見つかりません');
      if (source.project && source.project.path !== source.workspace) {
        // Older runs may have kept the registered casing only in project.path.
        const project = checkedProject(source.project, workspaceIdentity(source.workspace));
        source = { ...source, project };
      }
      continuation = makeContinuation(source, {
        instruction,
        workspace,
        mode,
        specialists,
        project,
      });
      if (requestContext !== undefined) {
        const supplied = validateRequestContext(requestContext);
        if (JSON.stringify(supplied) !== JSON.stringify(source.requestContext ?? null))
          throw new RequestContextError('継続時に元の依頼の文脈を変更できません');
      }
      requestContext = source.requestContext ?? null;
      if (kind !== undefined && kind !== (source.kind || 'ordinary'))
        throw new ContinuationError(400, '継続時に依頼の種類は変更できません');
      kind = source.kind || 'ordinary';
      preparationBaseline = source.preparationBaseline;
      suggestionKey = source.suggestionKey;
      suggestionEvidence = source.suggestionEvidence;
      ({ instruction, workspace, mode, specialists, project } = continuation);
    }
    const checkedRequestContext =
      requestContext === null && continuation ? null : validateRequestContext(requestContext);
    kind ??= 'ordinary';
    if (!['ordinary', 'project-setup', 'question'].includes(kind))
      throw Error('依頼の種類が不正です');
    const target = workspaceIdentity(workspace);
    workspace = target?.path;
    let questionContext = continuation
      ? this.runs.find((item) => item.id === continueFromRunId)?.questionContext
      : null;
    if (questionRunId !== undefined) {
      const ref = this.runs.find((item) => item.id === questionRunId);
      if (kind !== 'question' || continuation || !ref || ref.workspace !== workspace)
        throw new ContinuationError(400, '同じ作業フォルダの依頼履歴を選んでください');
      questionContext = {
        id: ref.id,
        instruction: ref.instruction,
        original: ref.rootInstruction?.slice(0, 4000),
        additions: ref.userAdditions?.slice(-5).map((s) => s.slice(0, 1000)),
        status: ref.status,
        error: ref.error,
        tasks: (ref.tasks || []).slice(-20).map((task) => ({
          id: task.id,
          role: task.roleId,
          status: task.status,
          summary: task.result?.summary?.slice(0, 1000),
          content: task.result?.content?.slice(0, 3000),
          issues: task.result?.issues?.slice(0, 3).map((value) => value.slice(0, 300)),
        })),
      };
    }
    const exclusive = Boolean(slackIntake || automationIntake || candidateId);
    if (
      this.conflictsWithRuns(kind, target, exclusive) ||
      this.reviewQueue?.conflicts(kind, target, exclusive)
    )
      throw Object.assign(
        Error('実行中の依頼と並行できません。独立した作業フォルダを選ぶか、終了を待ってください。'),
        { status: 409 },
      );
    if (!workspace) throw Object.assign(Error('作業フォルダが見つかりません'), { status: 400 });
    const settings = validateSettings(this.getSettings());
    const selectionMode = specialists === undefined ? 'auto' : 'manual';
    if (kind === 'question' && specialists !== undefined)
      throw new ContinuationError(400, '質問の担当は指揮官だけです');
    if (specialists === undefined) specialists = [];
    project ??= null;
    mode = resolveMode(mode);
    if (
      !Array.isArray(specialists) ||
      specialists.some((id) => !specialistIds.includes(id)) ||
      new Set(specialists).size !== specialists.length
    )
      throw Error('担当の選択が正しくありません');
    if (
      project !== null &&
      (!project ||
        typeof project !== 'object' ||
        !['id', 'label', 'path'].every(
          (key) => typeof project[key] === 'string' && project[key].trim(),
        ))
    )
      throw Error('プロジェクト情報が正しくありません');
    const chosen = settings.agents.map((role) =>
      role.useModeDefaults && role.provider === 'codex' && roles.some((r) => r.id === role.id)
        ? roleForMode(role, mode)
        : { ...role },
    );
    if (slackIntake?.times && slackIntake.readOnly) {
      // Remove the only writing role from both the dispatch catalog and validation.
      for (const role of chosen) if (role.id === 'builder') role.enabled = false;
    }
    const currentSelection = normalizeSelection(
      modelSelection,
      kind === 'question' || slackIntake || automationIntake ? '' : instruction,
    );
    const inherited = continuation
      ? this.runs.find((r) => r.id === continueFromRunId)?.modelSelection
      : null;
    const combinedSelection = {
      commander: currentSelection.commander
        ? { ...(inherited?.commander || {}), ...currentSelection.commander }
        : inherited?.commander || null,
      constraints: structuredClone(inherited?.constraints || []),
    };
    for (const item of currentSelection.constraints) {
      const index = combinedSelection.constraints.findIndex(
        (old) =>
          (item.roleId && old.roleId === item.roleId) || (item.task && old.task === item.task),
      );
      if (index >= 0) combinedSelection.constraints.splice(index, 1);
      combinedSelection.constraints.push(item);
    }
    combinedSelection.constraints.forEach((item, index) => {
      item.id = `constraint-${index + 1}`;
    });
    const catalogs = {};
    const catalogFor = (provider) => (catalogs[provider] ||= this.getModelCatalog(provider));
    const commander = chosen.find((role) => role.id === 'commander');
    if (this.commanderPolicy) {
      const requested = currentSelection.commander;
      if (
        requested &&
        String(requested.model)
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '') !== this.commanderPolicy.model.replace(/[^a-z0-9]/g, '')
      )
        throw Error('指揮官はGPT-6.3 Astra固定です。担当者のモデルは指揮官が選びます。');
      Object.assign(commander, this.commanderPolicy);
      combinedSelection.commander = requested;
    }
    if (combinedSelection.commander) {
      Object.assign(
        commander,
        resolveModel(
          commander,
          combinedSelection.commander,
          catalogFor(commander.provider),
          'user',
          '利用者が指揮官の起動前に指定',
        ),
      );
      combinedSelection.commander.model = commander.model;
    } else {
      commander.modelSelection = {
        source: 'settings_and_mode',
        reason: this.commanderPolicy ? '指揮官はGPT-6.3 Astra固定' : `設定と${mode}モードの既定値`,
        independentExecutionVerification: 'unverified',
      };
    }
    for (const item of combinedSelection.constraints) {
      const role = chosen.find((candidate) => candidate.id === item.roleId);
      if (item.roleId && (!role || !role.enabled || role.id === 'commander'))
        throw Error('無効な担当にモデル制約を指定できません');
      const provider = role?.provider || 'codex';
      const resolved = resolveModel(
        role || { title: item.task },
        item,
        catalogFor(provider),
        'user',
        '利用者が担当の仕事を指定',
      );
      item.model = resolved.model;
    }
    if (selectionMode === 'manual') {
      for (const item of combinedSelection.constraints) {
        if (!item.roleId) throw Error('担当を固定した依頼では、担当別指定にroleIdが必要です');
        if (!specialists.includes(item.roleId))
          throw Error(`${item.roleId}は参加担当に含まれていません。モデル指定を確認してください`);
        const role = chosen.find((candidate) => candidate.id === item.roleId);
        const selection = resolveModel(
          role,
          item,
          catalogFor(role.provider),
          'user',
          '利用者が担当を指定',
        );
        Object.assign(role, selection);
      }
    }
    if (selectionMode === 'auto' && kind !== 'question') {
      for (const role of chosen.filter((role) => role.enabled && role.id !== 'commander')) {
        try {
          catalogFor(role.provider);
        } catch {
          /* unavailable candidates are shown to commander and rejected if selected */
        }
      }
    }
    const selected = [...specialists];
    if (selected.some((id) => !chosen.find((role) => role.id === id)?.enabled))
      throw Error('無効な担当は選択できません');
    const run = {
      kind,
      ...(candidateId ? { candidateId } : {}),
      ...(suggestionKey ? { suggestionKey } : {}),
      ...(suggestionEvidence ? { suggestionEvidence } : {}),
      ...(questionContext ? { questionContext } : {}),
      id: automationIntake?.id ?? slackIntake?.id ?? randomUUID(),
      ...(automationIntake ? { automationKey: automationIntake.key } : {}),
      ...(slackIntake
        ? {
            slackIntake: true,
            ...(slackIntake.times ? { slackTimes: true } : {}),
            ...(slackIntake.timesWorkEnabled ? { timesWorkEnabled: true } : {}),
            ...(kind === 'question'
              ? { slackHistory: slackIntake.history, slackConversation: slackIntake.conversation }
              : {}),
          }
        : {}),
      instruction,
      rootInstruction: continuation?.rootInstruction ?? instruction,
      requestContext: checkedRequestContext,
      userAdditions: continuation?.userAdditions ?? [],
      continueFromRunId: continuation?.continueFromRunId ?? null,
      priorResults: continuation?.priorResults ?? {},
      priorRun: continuation?.priorRun ?? null,
      workspace,
      mode,
      project: checkedProject(project, target),
      specialists: selected,
      selectionMode,
      modelSelection: combinedSelection,
      modelCatalogs: catalogs,
      dispatch: null,
      tasks: [],
      roles: chosen,
      configuredModels: Object.fromEntries(
        settings.agents.map((role) => [
          role.id,
          {
            provider: role.provider,
            model: role.model,
            effort: role.effort,
            useModeDefaults: role.useModeDefaults,
          },
        ]),
      ),
      skillSnapshot: {
        version: 1,
        capturedAt: new Date().toISOString(),
        definitions: structuredClone(settings.skills),
      },
      status: 'queued',
      stage: 'commander',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      round: 0,
      agents: Object.fromEntries(
        chosen.map((r) => [
          r.id,
          {
            status:
              !r.enabled ||
              (selectionMode === 'auto'
                ? r.id !== 'commander'
                : specialistIds.includes(r.id) && !selected.includes(r.id))
                ? 'skipped'
                : 'idle',
            summary:
              !r.enabled ||
              (selectionMode === 'auto'
                ? r.id !== 'commander'
                : specialistIds.includes(r.id) && !selected.includes(r.id))
                ? '今回は担当しません'
                : '次の依頼を待っています',
            output: '',
            model: r.model,
            effort: r.effort,
            provider: r.provider,
            modelSelection: r.modelSelection || null,
          },
        ]),
      ),
      events: [],
      escalations: [],
      escalation: null,
      error: null,
    };
    const staged = [];
    const discardInputs = () => staged.forEach((folder) => removeStaged(folder, true));
    try {
      if (preparationBaseline) run.preparationBaseline = preparationBaseline;
      if (kind === 'project-setup' && !preparationBaseline) {
        const file = join(workspace, 'AGENTS.md');
        try {
          if (!lstatSync(file).isFile()) throw Error('通常ファイルではありません');
          const original = readFileSync(file);
          const backup = join('preparation-backups', run.id, 'AGENTS.md');
          const folder = dirname(join(this.dataDir, backup));
          mkdirSync(dirname(folder), { recursive: true, mode: 0o700 });
          mkdirSync(folder, { mode: 0o700 });
          staged.push(folder);
          writeFileSync(join(this.dataDir, backup), original, { flag: 'wx', mode: 0o600 });
          run.preparationBaseline = {
            bytes: original.length,
            sha256: createHash('sha256').update(original).digest('hex'),
            backup,
          };
        } catch (error) {
          if (outOfSpace(error)) throw error;
          if (error.code !== 'ENOENT')
            throw new AcceptanceError(
              400,
              '既存AGENTS.mdを安全に保存できません。ファイルと権限を確認してください',
            );
        }
      }
      run.attachments = saveAttachments(
        this.dataDir,
        run.id,
        attachments,
        continuation ? this.runs.find((r) => r.id === continueFromRunId)?.attachments || [] : [],
      );
      if (attachments?.length) staged.push(join(this.dataDir, 'attachments', run.id));
    } catch (error) {
      discardInputs();
      this.storageFailure(error);
      throw new AcceptanceError(507, this.storageError.message);
    }
    const controller = new AbortController();
    this.workspaceSnapshots.set(run, target);
    this.controllers.set(run.id, controller);
    this.runs.unshift(run);
    if (receipt) this.receipts[receipt.requestId] = { id: run.id, hash: receipt.hash };
    this.recordEvent(run, 'commander', 'created', '依頼を受け付けました');
    const saved = this.persist(() => {
      this.runs.shift();
      this.controllers.delete(run.id);
      if (receipt) delete this.receipts[receipt.requestId];
      discardInputs();
    });
    if (!saved) throw new AcceptanceError(507, this.storageError.message);
    run.promise = this.execute(run, chosen, controller).finally(async () => {
      if (this.hostServices) {
        try {
          run.environment ||= {};
          run.environment.worklog = await this.hostServices.finish(run);
        } catch {
          run.environment ||= {};
          run.environment.worklog = {
            status: 'failed',
            reason: 'アプリ本体で共通ログを保存できませんでした。',
          };
        }
        if (run.status === 'completed' && run.environment.worklog?.status === 'failed')
          this.attention(
            run,
            '成果の最終確認は通りましたが、共通ログの保存に失敗しました。アプリの保存先を確認してください。',
          );
      }
      // Keep the in-memory finalization marker for Slack until the terminal state is durable.
      Object.defineProperty(run, 'promise', { enumerable: false });
      this.controllers.delete(run.id);
      this.pendingSaves.add(run);
      this.persist();
    });
    return run;
  }
  trimHistory(runs, newArchives) {
    while (runs.length > 30) {
      const index = runs.findLastIndex((run) => !this.busy(run) || this.pendingSaves.has(run));
      if (index < 0) break;
      const old = runs[index];
      mkdirSync(join(this.dataDir, 'archive'), { recursive: true });
      const file = join(this.dataDir, 'archive', old.id + '.json');
      const exists = existsSync(file);
      writeSnapshot(file, old);
      if (!exists) newArchives.push(file);
      runs.splice(index, 1);
    }
    return runs;
  }
  cancel(id) {
    const c = this.controllers.get(id);
    const r = this.runs.find((r) => r.id === id);
    if (!c || !['queued', 'running'].includes(r?.status)) return false;
    c.abort();
    if (r?.escalation && ['consulting', 'instructed', 'retrying'].includes(r.escalation.status))
      this.setEscalation(r, r.escalations.at(-1), 'cancelled');
    this.event(r, 'commander', 'stopping', '停止を要求しました。作成済みのファイルは残ります。');
    return true;
  }
  accept(id) {
    if (this.storageError && !this.persist())
      throw new AcceptanceError(507, this.storageError.message);
    const run = this.runs.find((entry) => entry.id === id);
    if (!run) throw new AcceptanceError(404, '依頼が見つかりません');
    if (run.status !== 'completed')
      throw new AcceptanceError(409, '完了した依頼だけを受け入れできます');
    if (run.acceptance?.status === 'accepted') return run.acceptance;
    const previous = { events: [...run.events], updatedAt: run.updatedAt };
    run.acceptance = { status: 'accepted', acceptedAt: new Date().toISOString() };
    this.recordEvent(run, 'commander', 'accepted', 'ユーザーが成果を受け入れました');
    const saved = this.persist(() => {
      delete run.acceptance;
      Object.assign(run, previous);
    });
    if (!saved) throw new AcceptanceError(507, this.storageError.message);
    return run.acceptance;
  }
  async task(run, all, id, instruction, context, signal, options = {}) {
    if (signal.aborted) throw Error('実行を停止しました');
    const role = all.find((r) => r.id === id);
    if (role.modelSelection?.catalog) {
      const current = this.getModelCatalog(role.provider);
      if (
        current.cliVersion !== role.modelSelection.catalog.cliVersion ||
        !current.models.some((item) => item.id === role.model && item.efforts.includes(role.effort))
      )
        throw Error(`${role.title}の起動前にモデル候補またはCLIが変わりました。再確認してください`);
    }
    await this.prepareEnvironment(run);
    if (signal.aborted) throw Error('実行を停止しました');
    const agent = run.agents[id];
    Object.assign(agent, {
      status: 'working',
      summary: instruction,
      assignment: instruction,
      activity: '担当を起動しています',
      attempt: (agent.attempt || 0) + 1,
      progress: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      usage: null,
    });
    const task = {
      id: randomUUID(),
      roleId: id,
      instruction,
      promptInstruction: options.promptInstruction || instruction,
      round: run.round,
      attempt: agent.attempt,
      inputRefs: this.contextRefs(run, context),
      reason: run.dispatch?.assignments.find((entry) => entry.roleId === id)?.reason || '',
      modelSelection: role.modelSelection || null,
      independentExecutionVerification: 'unverified',
      status: 'working',
      startedAt: agent.startedAt,
      finishedAt: null,
      model: role.model,
      effort: role.effort,
      provider: role.provider,
      skillApplication: { status: 'pending', entries: [] },
    };
    (run.tasks ||= []).push(task);
    run.stage = id;
    this.event(run, id, 'started', instruction, task.id);
    let usageRecorded = false;
    try {
      if (run.kind === 'project-setup' && role.stage === 'review') {
        task.preparationDrafts = skillDraftSnapshot(inspectSkillDrafts(run.workspace));
        if (task.preparationDrafts.length)
          task.promptInstruction += `\n配置対象のSkill草案を全件レビューしてください。.office-preparation/skills/<name>/SKILL.md の内容と元の依頼・採否理由を確認し、未確認の草案を合格にしないでください。verificationに草案ごとのstatus=verified、subject=.office-preparation/skills/<name>/SKILL.md、evidence=内容ハッシュと確認した根拠を記載してください。対象名と内容ハッシュ: ${JSON.stringify(task.preparationDrafts)}`;
      }
      const application =
        run.kind === 'question'
          ? { status: 'none', entries: [], promptSkills: [] }
          : prepareSkillApplication(run, role);
      task.skillApplication = { status: application.status, entries: application.entries };
      const prompt = taskPrompt({
        run,
        role,
        id,
        instruction: task.promptInstruction,
        context,
        promptSkills: application.promptSkills,
        attachmentTexts: (run.attachments || [])
          .filter((item) => item.kind === 'text')
          .map((item) => ({
            name: item.name,
            text: readAttachment(this.dataDir, item).bytes.toString('utf8'),
          })),
      });
      this.persist();
      const result = validateResult(
        await this.runner({
          run,
          role,
          prompt,
          imagePaths: (run.attachments || [])
            .filter((item) => item.kind === 'image')
            .map((item) => readAttachment(this.dataDir, item).path),
          signal,
          schemaFile: options.schemaFile,
          onEvent: (msg, progress) => {
            agent.activity = msg;
            if (progress) agent.progress = progress;
            this.event(run, id, 'activity', msg, task.id);
          },
          onUsage: (measured) => {
            if (usageRecorded) return;
            usageRecorded = true;
            agent.usage = measured;
            run.tokenUsage ||= { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
            for (const key of Object.keys(run.tokenUsage))
              run.tokenUsage[key] += measured[key] || 0;
          },
        }),
      );
      if (signal.aborted) throw Error('実行を停止しました');
      Object.assign(agent, {
        status: result.verdict === 'blocked' ? 'blocked' : 'done',
        summary: result.summary,
        output: result.content,
        result,
        finishedAt: new Date().toISOString(),
      });
      Object.assign(task, {
        status: agent.status,
        result,
        finishedAt: agent.finishedAt,
        usage: agent.usage,
      });
      this.event(run, id, 'finished', result.summary, task.id);
      return result;
    } catch (e) {
      agent.status = 'blocked';
      agent.summary = safeErrorMessage(e);
      agent.finishedAt = new Date().toISOString();
      Object.assign(task, {
        status: 'blocked',
        error: agent.summary,
        finishedAt: agent.finishedAt,
      });
      if (task.skillApplication?.status === 'pending')
        task.skillApplication = { status: 'error', entries: [] };
      this.event(run, id, 'error', agent.summary, task.id);
      throw e;
    }
  }
  contextRefs(run, context) {
    const byResult = new Map(
      (run.tasks || []).filter((task) => task.result).map((task) => [task.result, task.id]),
    );
    const refs = new Set();
    const seen = new Set();
    const visit = (value) => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      const id = byResult.get(value);
      if (id) {
        refs.add(id);
        return;
      }
      for (const child of Object.values(value)) visit(child);
    };
    visit(context);
    return [...refs].map((taskId) => ({ runId: run.id, taskId }));
  }
  async prepareEnvironment(run) {
    if (!this.hostServices) return;
    try {
      run.environment = await this.hostServices.prepare(run);
    } catch {
      run.environment = {
        preview: { status: 'unavailable', reason: 'アプリ側の確認環境を準備できませんでした。' },
        worklog: { status: 'failed', reason: '保存状態を確認できませんでした。' },
      };
    }
    this.persist();
  }
  setEscalation(run, entry, status, fields = {}) {
    entry.id ??= randomUUID();
    Object.assign(entry, fields, { status, updatedAt: new Date().toISOString() });
    run.escalation = { ...entry };
    this.event(run, 'commander', 'escalation', `${entry.sourceRole}: ${status}`);
  }
  commanderAttention(run, result, phase, sourceRole = 'commander') {
    const now = new Date().toISOString();
    const entry = {
      sourceRole,
      consultingRoleId: 'commander',
      reason: result.summary,
      sourceEvidence: incidentEvidence(result),
      status: 'awaiting_user',
      decision: result.verdict,
      result,
      attempt: run.escalations.filter((incident) => incident.consulted).length,
      consulted: false,
      phase,
      createdAt: now,
      updatedAt: now,
    };
    run.escalations.push(entry);
    this.setEscalation(run, entry, 'awaiting_user');
    this.attention(run, result.summary);
  }
  async consultCommander(run, all, sourceRole, result, error, context, signal) {
    if (signal.aborted) throw Error('実行を停止しました');
    const reason = result?.summary || safeErrorMessage(error);
    const consulted = run.escalations.filter((incident) => incident.consulted).length;
    const entry = {
      sourceRole,
      consultingRoleId: 'commander',
      reason,
      sourceEvidence: incidentEvidence(result, error),
      status: consulted >= MAX_ESCALATIONS ? 'exhausted' : 'consulting',
      decision: null,
      result: null,
      attempt: consulted >= MAX_ESCALATIONS ? consulted : consulted + 1,
      consulted: consulted < MAX_ESCALATIONS,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    run.escalations.push(entry);
    this.setEscalation(run, entry, entry.status);
    if (!entry.consulted) {
      this.attention(
        run,
        '指揮官への相談上限に達しました。最後の障害と作業結果を確認してください。',
      );
      return null;
    }
    let decision;
    try {
      decision = await this.task(
        run,
        all,
        'commander',
        '障害対応: 元の依頼と既存成果を確認し、該当担当が現行権限内で実行できる具体的な解決指示を出してください。同じ失敗を繰り返さず、別手段と選んだ理由、再検証方法を示してください。これは最終合格判定ではありません。仕様判断・権限・承認・外部状態が必要、または手段が尽きた場合はblockedまたはreviseで人の対応を求めてください。',
        {
          incident: { sourceRole, reason, sourceEvidence: entry.sourceEvidence },
          completedStages: context,
          permissions: {
            builder: 'workspace-write',
            others: 'read-only',
            approval: 'never',
            bypass: false,
          },
        },
        signal,
      );
    } catch (e) {
      if (signal.aborted) {
        this.setEscalation(run, entry, 'cancelled');
        throw e;
      }
      this.setEscalation(run, entry, 'failed', { reason: safeErrorMessage(e) });
      this.attention(
        run,
        '指揮官が障害を診断できませんでした。作業結果と実行環境を確認してください。',
      );
      return null;
    }
    if (decision.verdict !== 'pass' || !decision.content.trim()) {
      this.setEscalation(run, entry, 'awaiting_user', {
        decision: decision.verdict,
        result: decision,
      });
      this.attention(
        run,
        decision.summary || '人の対応が必要です。指揮官の診断を確認してください。',
      );
      return null;
    }
    this.setEscalation(run, entry, 'instructed', { decision: 'pass', result: decision });
    return entry;
  }
  async stageWithEscalation(run, all, id, instruction, context, signal, options = {}) {
    let firstOutcome = options.firstOutcome;
    let currentInstruction = instruction;
    let currentContext = context;
    for (;;) {
      if (signal.aborted) throw Error('実行を停止しました');
      let result, error;
      if (firstOutcome) {
        ({ result, error } = firstOutcome);
        firstOutcome = null;
      } else {
        try {
          result = await this.task(run, all, id, currentInstruction, currentContext, signal);
        } catch (e) {
          if (signal.aborted) throw e;
          error = e;
        }
      }
      if (currentContext !== context && run.escalation?.status === 'retrying') {
        const entry = run.escalations.at(-1);
        entry.outcome = {
          at: new Date().toISOString(),
          attempt: run.agents[id]?.attempt,
          verdict: result?.verdict || 'blocked',
          summary: result?.summary || safeErrorMessage(error),
          verification: result?.verification || [],
        };
        if (
          entry.outcome.verdict === 'blocked' ||
          (options.preparation && entry.outcome.verdict === 'revise')
        )
          entry.status = 'retry_failed';
        run.escalation = { ...entry };
      }
      if (result?.consultation) {
        this.commanderAttention(run, result, 'decision', id);
        return null;
      }
      if (result?.verdict === 'pass' || (result?.verdict === 'revise' && !options.preparation)) {
        if (currentContext !== context && run.escalation?.status === 'retrying')
          this.setEscalation(run, run.escalations.at(-1), 'resolved');
        return result;
      }
      const entry = await this.consultCommander(
        run,
        all,
        id,
        result,
        error,
        currentContext,
        signal,
      );
      if (!entry) return null;
      if (isPermissionBlock(result, options)) {
        this.setEscalation(run, entry, 'awaiting_user');
        this.attention(run, '権限・承認が必要な障害です。必要な対応を確認してください。');
        return null;
      }
      if (options.allowBlockedEvidence && result?.verdict === 'blocked') {
        this.setEscalation(run, entry, 'resolved');
        return { ...result, escalationInstruction: entry.result.content };
      }
      if (error?.code === 'OFFICE_LOOP_GUARD') {
        this.setEscalation(run, entry, 'awaiting_user');
        this.attention(run, '同じ操作の失敗を繰り返さないため、人が実行条件を確認してください。');
        return null;
      }
      this.setEscalation(run, entry, 'retrying');
      currentInstruction = `${instruction}\n許可範囲内で手段を変えて試し、対象を再検証して結果と未確認点を記載してください。指揮官の障害対応指示: ${entry.result.content}`;
      currentContext = {
        ...context,
        incident: {
          sourceEvidence: entry.sourceEvidence,
          commanderInstruction: entry.result.content,
        },
      };
    }
  }
  async executeAutomatic(run, all, signal) {
    if (
      !run.modelCatalogs.codex &&
      this.refreshCatalog &&
      all.some((r) => r.enabled && r.id !== 'commander' && r.provider === 'codex')
    ) {
      try {
        run.modelCatalogs.codex = await this.refreshCatalog();
      } catch {
        this.event(
          run,
          'commander',
          'catalog_unavailable',
          'モデル候補の再取得に失敗しました。指揮官のみで対応できる範囲を確認します。',
        );
      }
    }
    const brief = await this.task(
      run,
      all,
      'commander',
      '依頼を整理し、必要な担当と進め方を決めてください。',
      {},
      signal,
      {
        schemaFile: 'dispatch.schema.json',
        promptInstruction: dispatchInstruction(all, {
          catalogs: run.modelCatalogs,
          constraints: run.modelSelection.constraints,
          mode: run.mode,
        }),
      },
    );
    if (brief.verdict !== 'pass') return this.commanderAttention(run, brief, 'brief');
    try {
      run.dispatch = validateDispatch(brief.dispatch, all, {
        constraints: run.modelSelection.constraints,
        catalogs: run.modelCatalogs,
      });
    } catch (error) {
      this.attention(run, error.message);
      return;
    }
    for (const entry of run.dispatch.assignments) {
      const role = all.find((item) => item.id === entry.roleId);
      Object.assign(role, {
        model: entry.model,
        effort: entry.effort,
        modelSelection: {
          source: entry.constraintIds.length ? 'user_and_commander' : 'commander',
          reason: entry.modelReason,
          constraintIds: entry.constraintIds,
          catalog: entry.catalog,
          independentExecutionVerification: 'unverified',
        },
      });
      Object.assign(run.agents[role.id], {
        model: role.model,
        effort: role.effort,
        modelSelection: role.modelSelection,
      });
    }
    const chosen = new Set(run.dispatch.assignments.map((entry) => entry.roleId));
    run.specialists = specialistIds.filter((id) => chosen.has(id));
    for (const role of all) {
      if (role.id === 'commander') continue;
      Object.assign(run.agents[role.id], {
        status: chosen.has(role.id) ? 'idle' : 'skipped',
        summary: chosen.has(role.id)
          ? '社長の依頼を待っています'
          : '社長が今回の依頼では不要と判断しました',
      });
    }
    this.event(run, 'commander', 'dispatch', run.dispatch.summary);
    if (!chosen.size) {
      if (!this.verifyPreparation(run)) return;
      run.status = 'completed';
      this.event(run, 'commander', 'completed', brief.summary);
      return;
    }
    const preparation = { brief, dispatch: run.dispatch, results: {} };
    const selected = run.dispatch.assignments;
    for (const entry of selected.filter(
      ({ roleId }) => roleId !== 'builder' && all.find((r) => r.id === roleId).stage !== 'review',
    )) {
      const result = await this.stageWithEscalation(
        run,
        all,
        entry.roleId,
        entry.instruction,
        preparation,
        signal,
        { preparation: true },
      );
      if (!result) return;
      preparation.results[entry.roleId] = result;
    }
    const builder = selected.find(({ roleId }) => roleId === 'builder');
    const reviewers = selected.filter(
      ({ roleId }) => roleId !== 'builder' && all.find((r) => r.id === roleId).stage === 'review',
    );
    let feedback = null;
    for (let round = 1; round <= (builder ? MAX_IMPLEMENTATION_ROUNDS : 1); round++) {
      run.round = round;
      if (round > 1) {
        for (const entry of reviewers)
          Object.assign(run.agents[entry.roleId], {
            status: 'idle',
            summary: '再実装後の確認を待っています',
            output: '',
            result: null,
            startedAt: null,
            finishedAt: null,
          });
        this.persist();
      }
      let implementation = null;
      if (builder) {
        implementation = await this.stageWithEscalation(
          run,
          all,
          'builder',
          builder.instruction + (feedback ? '\n前回の指摘を修正し、確認してください。' : ''),
          { ...preparation, feedback },
          signal,
        );
        if (!implementation) return;
      }
      const canRevise = builder && round < MAX_IMPLEMENTATION_ROUNDS;
      // All selected reviewers receive the same context, with no peer conclusions.
      const context = { ...preparation, implementation };
      const reviews = {};
      for (const entry of reviewers) {
        const result = await this.stageWithEscalation(
          run,
          all,
          entry.roleId,
          entry.instruction,
          context,
          signal,
        );
        if (!result) return;
        reviews[entry.roleId] = result;
      }
      if (
        implementation?.verdict === 'revise' ||
        Object.values(reviews).some((r) => r.verdict !== 'pass')
      ) {
        feedback = { implementation, reviews };
        if (canRevise) {
          this.event(run, 'commander', 'revision', '選ばれた確認担当の指摘を実装担当へ戻します');
          continue;
        }
        this.attention(run, '選ばれた担当の未解決事項があります。成果を確認してください。');
        return;
      }
      const final = await this.task(
        run,
        all,
        'commander',
        '元の依頼と完了条件を、選定担当の成果・検証の証拠と照合して最終回答してください。未実施の確認は明示し、未達の条件は合格にしないでください。',
        { ...context, reviews },
        signal,
      );
      if (final.verdict === 'pass') {
        if (!this.verifyPreparation(run)) return;
        run.status = 'completed';
        this.event(run, 'commander', 'completed', final.summary);
        return;
      }
      if (final.verdict === 'revise' && canRevise) {
        feedback = { implementation, reviews, final };
        this.event(run, 'commander', 'revision', '社長の指摘を選定した実装担当へ戻します');
        continue;
      }
      return this.commanderAttention(run, final, 'final');
    }
  }
  async execute(run, all, controller) {
    const signal = controller.signal;
    let reviewLoopFailure = null;
    try {
      run.status = 'running';
      if (run.kind === 'question') {
        const answer = await this.task(
          run,
          all,
          'commander',
          '対象と質問を読み、根拠を添えて回答してください。',
          { previousAnswer: run.priorResults?.commander || null },
          signal,
          run.slackIntake ? { schemaFile: 'slack-question.schema.json' } : undefined,
        );
        if (answer.verdict !== 'pass') return this.commanderAttention(run, answer, 'question');
        run.status = 'completed';
        this.event(run, 'commander', 'completed', answer.summary);
        return;
      }
      if (run.selectionMode === 'auto') return await this.executeAutomatic(run, all, signal);
      const brief = await this.task(
        run,
        all,
        'commander',
        '依頼を具体的な目標・完了条件・担当への指示に整理してください。',
        {},
        signal,
      );
      if (brief.verdict !== 'pass') return this.commanderAttention(run, brief, 'brief');
      const preparation = { brief };
      if (run.specialists.includes('researcher')) {
        preparation.research = await this.stageWithEscalation(
          run,
          all,
          'researcher',
          '対象の資料・現状・制約を調査し、根拠と未確認事項を整理してください。',
          preparation,
          signal,
          { preparation: true, allowBlockedEvidence: true },
        );
        if (!preparation.research) return;
      }
      preparation.spec = await this.stageWithEscalation(
        run,
        all,
        'planner',
        '対象を調査し、仕様書・受入条件・実装手順・検証方法を作成してください。',
        preparation,
        signal,
        { preparation: true },
      );
      if (!preparation.spec) return;
      if (run.specialists.includes('architect')) {
        preparation.architecture = await this.stageWithEscalation(
          run,
          all,
          'architect',
          '仕様と既存構成を照合し、実装設計・境界条件・技術リスクを整理してください。',
          preparation,
          signal,
          { preparation: true, allowBlockedEvidence: true },
        );
        if (!preparation.architecture) return;
      }
      if (run.specialists.includes('designer')) {
        preparation.design = await this.stageWithEscalation(
          run,
          all,
          'designer',
          '必要な画面・操作の流れ・アクセシビリティを検討し、実装可能なUI/UX要件を整理してください。',
          preparation,
          signal,
          { preparation: true, allowBlockedEvidence: true },
        );
        if (!preparation.design) return;
      }
      const planningRoles = all.filter(
        (role) => role.id.startsWith('custom_') && role.enabled && role.stage === 'planning',
      );
      if (planningRoles.length) preparation.customPlanning = {};
      for (const role of planningRoles) {
        const result = await this.stageWithEscalation(
          run,
          all,
          role.id,
          'あなたの担当領域について仕様と既存成果を確認し、実装担当への具体的な要件と未解決事項を整理してください。',
          preparation,
          signal,
          { preparation: true },
        );
        if (!result) return;
        preparation.customPlanning[role.id] = result;
      }
      const reviewRoles = all.filter(
        (role) => role.id.startsWith('custom_') && role.enabled && role.stage === 'review',
      );
      let feedback = null;
      let revisionConsultation = null;
      for (let round = 0; ; round++) {
        if (signal.aborted) throw Error('実行を停止しました');
        if (revisionConsultation) this.setEscalation(run, revisionConsultation, 'failed');
        if (round >= MAX_IMPLEMENTATION_ROUNDS) {
          this.attention(
            run,
            `${round}回の実装・修正後も未解決の指摘があります。成果を確認してください。`,
          );
          return;
        }
        // 障害対応で使った相談枠を除き、残りの相談を最後のラウンドに割り当てる。
        const remainingConsultations =
          MAX_ESCALATIONS - run.escalations.filter((entry) => entry.consulted).length;
        if (round >= MAX_IMPLEMENTATION_ROUNDS - remainingConsultations) {
          const sourceRole = feedback?.qa?.verdict === 'revise' ? 'qa' : 'builder';
          revisionConsultation = await this.consultCommander(
            run,
            all,
            sourceRole,
            {
              verdict: 'revise',
              summary: `${round}回の実装・修正後も未解決の指摘があります。修正方針の判断が必要です。`,
              content: JSON.stringify(feedback),
              issues: [
                '元の依頼の範囲で今修正すべき事項と、将来の実装条件を分け、具体的な担当指示を出してください。完了条件を省略したり、未確認を合格扱いにしないでください。',
              ],
              checks: [],
            },
            null,
            { ...preparation, feedback },
            signal,
          );
          if (!revisionConsultation) return;
          this.setEscalation(run, revisionConsultation, 'retrying');
          feedback = {
            ...feedback,
            commanderInstruction: revisionConsultation.result.content,
          };
        }
        run.round = round + 1;
        if (round) {
          for (const id of ['qa', 'reviewer', 'reviewer2', ...reviewRoles.map((role) => role.id)]) {
            const agent = run.agents[id];
            if (agent.status === 'skipped') continue;
            Object.assign(agent, {
              status: 'idle',
              summary: '再実装後の確認を待っています',
              output: '',
              result: null,
              startedAt: null,
              finishedAt: null,
            });
          }
          this.persist();
        }
        const implementation = await this.stageWithEscalation(
          run,
          all,
          'builder',
          round
            ? '指摘事項を修正して、仕様とテストを再確認してください。'
            : '仕様書に沿って実装し、必要なテストを実行してください。',
          { ...preparation, feedback },
          signal,
        );
        if (!implementation) return;
        let qa = null;
        if (run.specialists.includes('qa')) {
          qa = await this.stageWithEscalation(
            run,
            all,
            'qa',
            '実装と受入条件を照合し、確認できた範囲・未実行のテスト・修正点を報告してください。',
            { ...preparation, implementation },
            signal,
          );
          if (!qa) return;
          if (qa.verdict === 'revise') {
            feedback = { implementation, qa };
            this.event(run, 'commander', 'revision', 'QAの指摘事項を実装担当へ戻します');
            continue;
          }
        }
        // Both reviews receive the same frozen context; neither sees the other's opinion.
        const context = { ...preparation, implementation, ...(qa ? { qa } : {}) };
        const reviewController = new AbortController();
        const stopReviews = () => reviewController.abort();
        signal.addEventListener('abort', stopReviews, { once: true });
        if (signal.aborted) stopReviews();
        let reviews;
        try {
          reviews = await Promise.allSettled(
            ['reviewer', 'reviewer2'].map((id) =>
              this.task(
                run,
                all,
                id,
                id === 'reviewer'
                  ? '仕様と実装・テストを照合し、具体的な不一致をレビューしてください。'
                  : '境界条件・安全性・UIの操作性と見落としを独立レビューしてください。',
                context,
                reviewController.signal,
              ).catch((error) => {
                if (error.code === 'OFFICE_LOOP_GUARD') {
                  reviewLoopFailure ||= error;
                  reviewController.abort();
                }
                throw error;
              }),
            ),
          );
        } finally {
          signal.removeEventListener('abort', stopReviews);
        }
        if (signal.aborted) throw Error('実行を停止しました');
        const pair = [];
        for (let index = 0; index < reviews.length; index++) {
          const id = index === 0 ? 'reviewer' : 'reviewer2';
          const review = reviews[index];
          const result = review.status === 'fulfilled' ? review.value : undefined;
          const error = review.status === 'rejected' ? review.reason : undefined;
          if (reviewLoopFailure && error && error !== reviewLoopFailure) continue;
          if (error || result?.verdict === 'blocked') {
            const recovered = await this.stageWithEscalation(
              run,
              all,
              id,
              id === 'reviewer'
                ? '仕様と実装・テストを照合し、具体的な不一致をレビューしてください。'
                : '境界条件・安全性・UIの操作性と見落としを独立レビューしてください。',
              context,
              signal,
              { firstOutcome: { result, error } },
            );
            if (!recovered) return;
            pair.push(recovered);
          } else pair.push(result);
        }
        if (pair.length !== 2) {
          this.attention(
            run,
            '並列レビューの一方が中断されました。レビュー結果を確認してください。',
          );
          return;
        }
        const customReviews = {};
        if (pair.every((r) => r.verdict === 'pass') && implementation.verdict === 'pass') {
          for (const role of reviewRoles) {
            const result = await this.stageWithEscalation(
              run,
              all,
              role.id,
              'あなたの担当領域について実装と受入条件を独立して確認し、具体的な不一致を報告してください。',
              { ...context, reviews: pair },
              signal,
            );
            if (!result) return;
            customReviews[role.id] = result;
          }
        }
        const customPass = Object.values(customReviews).every(
          (result) => result.verdict === 'pass',
        );
        if (
          pair.every((r) => r.verdict === 'pass') &&
          implementation.verdict === 'pass' &&
          customPass
        ) {
          const unresolvedPreparation = Object.fromEntries(
            Object.entries(preparation).filter(
              ([, value]) => value?.verdict && value.verdict !== 'pass',
            ),
          );
          const final = await this.task(
            run,
            all,
            'commander',
            '元の依頼と完了条件を実装・QA・レビューの証拠と照合し、解決したか最終判定してください。準備工程の未解決事項も確認し、未確認は明示してください。',
            { ...context, reviews: pair, customReviews, unresolvedPreparation },
            signal,
          );
          if (final.verdict === 'pass') {
            if (!this.verifyPreparation(run)) return;
            if (revisionConsultation) this.setEscalation(run, revisionConsultation, 'resolved');
            run.status = 'completed';
            this.event(run, 'commander', 'completed', final.summary);
            return;
          }
          if (final.verdict === 'blocked') return this.commanderAttention(run, final, 'final');
          feedback = { reviews: pair, customReviews, final };
        } else feedback = { implementation, ...(qa ? { qa } : {}), reviews: pair, customReviews };
        this.event(run, 'commander', 'revision', '指摘事項を実装担当へ戻します');
      }
    } catch (e) {
      if (e.code === 'OFFICE_PEER_STOP_UNCONFIRMED') {
        this.attention(
          run,
          '会社Macでの停止を確認できません。再依頼する前に会社Macで実行状況を確認してください。',
        );
        return;
      }
      if (!signal.aborted && (reviewLoopFailure || e.code === 'OFFICE_LOOP_GUARD')) {
        this.attention(run, safeErrorMessage(e));
        return;
      }
      run.status = signal.aborted ? 'cancelled' : 'failed';
      run.error = signal.aborted ? '実行を停止しました' : safeErrorMessage(e);
      this.event(run, 'commander', run.status, run.error);
    }
  }
  verifyPreparation(run) {
    if (run.kind !== 'project-setup') return true;
    try {
      const file = join(run.workspace, 'AGENTS.md');
      if (!lstatSync(file).isFile() || !readFileSync(file, 'utf8').trim()) throw Error();
      const baseline = run.preparationBaseline;
      if (
        baseline &&
        createHash('sha256')
          .update(readFileSync(file).subarray(0, baseline.bytes))
          .digest('hex') !== baseline.sha256
      )
        throw Error(
          `既存AGENTS.mdの置換を検出しました。元の内容はアプリのデータフォルダー内 ${baseline.backup} に保管しています。元の内容を保持して差分を確認してください`,
        );
      const drafts = inspectSkillDrafts(run.workspace);
      const snapshot = JSON.stringify(skillDraftSnapshot(drafts));
      const reviewed = run.tasks.some(
        (task) =>
          task.status === 'done' &&
          task.result?.verdict === 'pass' &&
          JSON.stringify(task.preparationDrafts) === snapshot &&
          skillDraftSnapshot(drafts).every((draft) =>
            task.result.verification?.some(
              (proof) =>
                proof.status === 'verified' &&
                proof.subject === `.office-preparation/skills/${draft.name}/SKILL.md` &&
                proof.evidence.includes(draft.sha256),
            ),
          ) &&
          run.roles.some((role) => role.id === task.roleId && role.stage === 'review'),
      );
      const skills = publishSkillDrafts(run.workspace, drafts, { reviewed });
      run.preparationVerification = { status: 'verified', file: 'AGENTS.md', skills };
      return true;
    } catch (error) {
      run.preparationVerification = { status: 'failed', file: 'AGENTS.md' };
      this.attention(
        run,
        `準備ファイルを確認・配置できません。${error.message || 'AGENTS.mdの作成・保存を確認してください。'}`,
      );
      return false;
    }
  }
  attention(run, message) {
    run.status = 'needs_attention';
    run.error = message;
    this.event(run, 'commander', 'needs_attention', message);
  }
}
