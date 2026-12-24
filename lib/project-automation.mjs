import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { dotAuthor, parseDotDailyReport, isDotDailyReport, verifyDotSource } from './dot-daily.mjs';
import { InputError } from '../projects.mjs';
import {
  defaults,
  normalizeConfig,
  cleanEvidence,
  explicitReport,
  slackWork,
  notionTask,
  reviewableTitle,
} from './automation-input.mjs';
import {
  belongs,
  matchesTask,
  notionId,
  taskSchema,
  ticketProperties,
  reportKeyProp,
  IntegrationError,
} from './notion-automation.mjs';

const sourceKey = (action, source) =>
  createHash('sha256')
    .update(action + '/' + source)
    .digest('hex');
const slackSource = (team, channel, ts) => ['slack', team, channel, ts].join('/');
const notionLink = (id) => 'https://www.notion.so/' + notionId(id).replaceAll('-', '');
const pending = new Set(['waiting', 'syncing', 'sending']);
function dotHoldReason(item, linked, duplicate) {
  if (item.links.length !== 1) return '単一のSlack原文リンクを特定できません';
  if (!linked) return '原文チャンネルが許可範囲外です';
  if (duplicate) return '複数の項目が同じ原文を指しています';
  if (!reviewableTitle(item.title)) return '担当業務を特定できません';
  if (!['未着手', '状態未確認'].includes(item.status)) return '日報の状態は' + item.status + 'です';
  return '';
}
// The work parser trims the title, but the accepted request is bound to the full page name.
function originalPageTitle(page) {
  const prop = Object.values(page.properties || {}).find((p) => p.type === 'title');
  return prop?.title?.map((part) => part.plain_text ?? part.text?.content ?? '').join('') ?? '';
}

// Slack omits reply_count and reactions on a plain message without either.
function checkSlackProgress(msg) {
  const {
    reply_count = 0,
    reply_users_count = 0,
    replies = [],
    reply_users = [],
    reactions = [],
  } = msg;
  if (
    msg.thread_ts !== undefined ||
    msg.latest_reply !== undefined ||
    reply_count !== 0 ||
    reply_users_count !== 0 ||
    ![replies, reply_users].every((list) => Array.isArray(list) && !list.length)
  )
    throw new IntegrationError('返信のない元投稿であることを確認できません');
  if (
    !Array.isArray(reactions) ||
    reactions.some((r) => !['honey_pot', '+1', 'thumbsup', 'heart'].includes(r?.name))
  )
    throw new IntegrationError('元投稿のリアクションから未着手であることを確認できません');
}

function read(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}
function write(file, value) {
  writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600, flush: true });
  renameSync(file + '.tmp', file);
}
export function persistedRun(office, id) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id))
    throw Error('依頼IDを確認してください');
  const saved =
    JSON.parse(readFileSync(join(office.dataDir, 'state.json'), 'utf8')).runs.find(
      (r) => r.id === id,
    ) || read(join(office.dataDir, 'archive', id + '.json'), null);
  if ((saved && saved.id !== id) || (!saved && office.runs.some((r) => r.id === id)))
    throw new IntegrationError('Office依頼の保存を確認できません。履歴を確認してください');
  return saved;
}

export class ProjectAutomation {
  constructor({ dataDir, projectFor, notion, busy, start, findRun, runs, judge, now = Date.now }) {
    Object.assign(this, { projectFor, notion, busy, start, findRun, runs, judge, now });
    this.dir = join(dataDir, 'project-automation');
    this.file = join(this.dir, 'projects.json');
    this.rowsDir = join(this.dir, 'inbox');
    mkdirSync(this.rowsDir, { recursive: true, mode: 0o700 });
    this.profiles = new Map(Object.entries(read(this.file, {})));
    for (const p of this.profiles.values()) p.config = normalizeConfig(p.config);
    this.rows = new Map();
    for (const name of readdirSync(this.rowsDir).filter((n) => n.endsWith('.json'))) {
      const row = read(join(this.rowsDir, name));
      if (name !== sourceKey(row.action, row.source) + '.json' || name !== row.key + '.json')
        throw Error('自動処理台帳の識別子が一致しません');
      this.rows.set(row.key, row);
    }
    this.polls = new Map();
    this.inFlight = new Set();
  }
  open() {
    this.timer = setInterval(
      () =>
        void this.tick().catch(() => {
          console.error('自動処理の台帳を確認してください');
        }),
      2500,
    );
    this.timer.unref();
  }
  close() {
    clearInterval(this.timer);
    this.closed = true;
  }
  save(row, update = {}) {
    const next = { ...row, ...update, updatedAt: this.now() };
    write(join(this.rowsDir, row.key + '.json'), next);
    this.rows.set(row.key, next);
    return next;
  }
  view(id) {
    if (!this.projectFor(id)) throw new InputError('登録プロジェクトを選んでください');
    const p = this.profiles.get(id);
    const rows = [...this.rows.values()]
      .filter((r) => r.projectId === id)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      projectId: id,
      config: p?.config || defaults,
      poll: this.polls.get(id) || null,
      slackChannels: Object.entries(this.slack?.config.channels || {})
        .filter(([, owner]) => owner === id)
        .map(([ch]) => ch),
      slackOnline: !!this.slack?.botUser,
      pathChanged: !!p && !this.active(id, p),
      rows: rows.map(
        ({
          action,
          title,
          stage,
          error,
          url,
          runId,
          ticketUrl,
          updatedAt,
          source,
          reason,
          dot,
          confirmation,
          approvedTitle,
          key,
        }) => ({
          action,
          title,
          stage,
          error,
          url,
          runId,
          ticketUrl,
          ...(dot && {
            dot,
            confirmation: stage === 'confirmation' ? confirmation : undefined,
            proposed: stage === 'confirmation' ? approvedTitle : undefined,
            key,
          }),
          reportKey: stage === 'sending' ? key : undefined,
          runStatus: runId ? this.runs().find((r) => r.id === runId)?.status : undefined,
          updatedAt,
          source: source.split('/')[0],
          reason,
        }),
      ),
    };
  }
  configure(id, input) {
    const project = this.projectFor(id);
    if (!project) throw new InputError('登録プロジェクトを選んでください');
    const config = normalizeConfig(input);
    const previous = this.profiles.get(id);
    const enabled = config.dot || config.slack || config.tasks || config.bugs;
    if (enabled && !project.available)
      throw new InputError('プロジェクトのフォルダを確認してください');
    for (const [otherId, { config: other }] of this.profiles) {
      if (id === otherId) continue;
      if (
        (other.bugSource && other.bugSource === config.taskSource) ||
        (other.taskSource && other.taskSource === config.bugSource)
      )
        throw new InputError('別プロジェクトのタスクとバグのデータソースが重複しています');
      if (
        config.taskSource &&
        other.taskSource === config.taskSource &&
        !(
          config.projectProp &&
          config.projectProp === other.projectProp &&
          config.projectValue !== other.projectValue
        )
      )
        throw new InputError(
          '共有タスクデータソースには同じプロジェクト列と異なる選択値が必要です',
        );
      if (other.bugSource && other.bugSource === config.bugSource)
        throw new InputError('バグ登録先はプロジェクトごとに指定してください');
      if (
        [...other.channels, other.dotChannel, ...other.dotSources].some(
          (ch) => ch && [...config.channels, config.dotChannel, ...config.dotSources].includes(ch),
        )
      )
        throw new InputError('Slackチャンネルは1プロジェクトに割り当ててください');
    }
    const profiles = new Map(this.profiles);
    profiles.set(id, {
      config,
      registeredPath: project.registeredPath,
      workspace: project.path,
      latestDotTs:
        previous?.config.dotChannel === config.dotChannel &&
        previous.config.dotTeam === config.dotTeam
          ? previous.latestDotTs
          : undefined,
      since: previous?.config.bugs && config.bugs ? previous.since : this.now(),
    });
    write(this.file, Object.fromEntries(profiles));
    this.profiles = profiles;
    this.polls.delete(id);
    return this.view(id);
  }
  active(id, p) {
    if (this.closed || !p || this.profiles.get(id) !== p) return false;
    const project = this.projectFor(id);
    return (
      project?.available &&
      project.path === p.workspace &&
      project.registeredPath === p.registeredPath
    );
  }
  add(id, p, data, work, released = []) {
    if (
      data.pageId &&
      this.blockedByOtherAction(
        { ...data, action: work.action, projectId: id },
        released.length > 0,
      )
    )
      return;
    const key = sourceKey(work.action, data.source);
    const previous = this.rows.get(key);
    if (
      previous &&
      !released.includes(previous) &&
      !(
        previous.projectId === id &&
        previous.stage === 'skipped' &&
        data.pageId &&
        this.canRelease(previous, data.taskSource) &&
        previous.workspace === p.workspace &&
        previous.registeredPath === p.registeredPath &&
        (!work.needsReview ||
          !previous.reviewDeclined ||
          work.title !== previous.title ||
          previous.reviewedFor !== JSON.stringify(p.config.allowedTasks))
      )
    )
      return;
    for (const old of released) {
      if (old.action !== work.action && old.stage === 'waiting')
        this.save(old, { stage: 'skipped', reason: '元ページの所属が変更されています' });
    }
    this.save({
      key,
      id: previous?.id || randomUUID(),
      projectId: id,
      workspace: p.workspace,
      registeredPath: p.registeredPath,
      ...data,
      stage: 'waiting',
      ...work,
      ...(work.action === 'bug' ? { destination: p.config.bugSource } : {}),
    });
  }
  slackAllowed(id, config, channel) {
    return config.channels.includes(channel) && this.slack?.config.channels[channel] === id;
  }
  receiveDot(event, id) {
    const profile = this.profiles.get(id);
    if (!this.active(id, profile)) return;
    const c = profile.config,
      { teamId, appId, channels } = this.slack.config;
    if (
      !dotAuthor(event, c, teamId) ||
      event.channel !== c.dotChannel ||
      channels[event.channel] !== id ||
      event.user === this.slack.botUser ||
      !event.thread_ts ||
      event.thread_ts === event.ts
    )
      return;
    if (!isDotDailyReport(event.text)) return;
    if (
      profile.latestDotTs &&
      BigInt(event.ts.replace('.', '')) < BigInt(profile.latestDotTs.replace('.', ''))
    )
      return;
    if (profile.latestDotTs !== event.ts) {
      const profiles = new Map(this.profiles);
      profiles.set(id, { ...profile, latestDotTs: event.ts });
      write(this.file, Object.fromEntries(profiles));
      profile.latestDotTs = event.ts;
    }
    const report = {
      user: event.user,
      app_id: event.app_id,
      bot_id: event.bot_id,
      ts: event.ts,
      thread_ts: event.thread_ts,
      channel: event.channel,
    };
    const { items, holdReason } = parseDotDailyReport(event.text, c.dotMember);
    // Keep a report-level hold visible without attributing disputed work to the owner.
    if (holdReason) items.push({ status: '要確認', title: '日報の氏名欄を確認', links: [] });
    const counts = new Map();
    for (const item of items)
      for (const link of item.links) {
        const source = slackSource(teamId, link.channel, link.ts);
        counts.set(source, (counts.get(source) || 0) + 1);
      }
    const occurrences = new Map();
    for (const item of items) {
      const link = item.links.length === 1 && item.links[0];
      const linked = link && c.dotSources.includes(link.channel) && channels[link.channel] === id;
      const original = linked && slackSource(teamId, link.channel, link.ts);
      const duplicate = counts.get(original) > 1;
      let source = original;
      if (!original || duplicate) {
        // Unresolved mentions are history only. Keep equal titles on one day distinct.
        const identity = sourceKey(
          'dot',
          JSON.stringify([
            id,
            teamId,
            event.channel,
            c.assignee,
            c.dotUser,
            item.title.trim(),
            item.links.map((l) => [l.channel, l.ts]),
          ]),
        );
        const occurrence = occurrences.get(identity) || 0;
        occurrences.set(identity, occurrence + 1);
        source = ['dot', identity, occurrence].join('/');
      }
      const key = sourceKey('task', source);
      const prev = this.rows.get(key);
      if (
        prev &&
        (prev.projectId !== id ||
          prev.workspace !== profile.workspace ||
          prev.registeredPath !== profile.registeredPath)
      )
        continue;
      if (
        prev?.dot &&
        BigInt(prev.dot.report.ts.replace('.', '')) >= BigInt(event.ts.replace('.', ''))
      )
        continue;
      const reason = holdReason || dotHoldReason(item, linked, duplicate);
      const stage = item.status === '完了' ? 'skipped' : reason ? 'attention' : 'waiting';
      const history = [
        ...(prev?.dot?.history || []),
        { channel: report.channel, ts: report.ts, status: item.status, title: item.title },
      ];
      const dot = { owner: c.assignee, member: c.dotMember, report, item, history };
      if (prev?.runId || (prev && this.findRun(prev.id))) {
        this.save(prev, { dot }); // Keep the durable intake identity and result.
        continue;
      }
      this.save({
        id: prev?.id || randomUUID(),
        key,
        projectId: id,
        workspace: profile.workspace,
        registeredPath: profile.registeredPath,
        action: 'task',
        team: teamId,
        app: appId,
        bot: this.slack.botUser,
        source,
        dot,
        stage,
        reason,
        title: item.title,
        ...(linked && { channel: link.channel, ts: link.ts, url: link.url }),
      });
    }
    for (const row of this.rows.values()) {
      if (
        row.projectId === id &&
        row.dot &&
        row.dot.report.ts !== profile.latestDotTs &&
        ['waiting', 'confirmation'].includes(row.stage) &&
        !this.findRun(row.id)
      )
        this.save(row, {
          stage: 'attention',
          confirmation: null,
          reason: '最新の日報の本人欄で同じ原文を特定できません',
          error: '',
        });
    }
  }
  confirmDot(projectId, key, token) {
    const row = this.rows.get(key),
      profile = this.profiles.get(projectId);
    if (
      !row?.dot ||
      row.projectId !== projectId ||
      row.stage !== 'confirmation' ||
      !token ||
      row.confirmation !== token ||
      !this.active(projectId, profile) ||
      !profile.config.dot ||
      row.dot.report.ts !== profile.latestDotTs ||
      row.workspace !== profile.workspace ||
      row.registeredPath !== profile.registeredPath
    )
      throw new InputError('最新の本人確認待ちの候補を選んでください');
    this.save(row, {
      stage: 'waiting',
      confirmed: true,
      confirmation: null,
      reason: '本人確認済み・Slack再照合待ち',
    });
    return this.view(projectId);
  }
  receiveSlack(event, id) {
    const p = this.profiles.get(id);
    if (!p || !(p.config.slack || p.config.bugs) || !this.slackAllowed(id, p.config, event.channel))
      return;
    const work = slackWork(event, p.config, this.slack.botUser);
    if (!work || !this.active(id, p)) return;
    const { teamId, appId } = this.slack.config;
    this.add(
      id,
      p,
      {
        source: slackSource(teamId, event.channel, event.ts),
        team: teamId,
        app: appId,
        bot: this.slack.botUser,
        channel: event.channel,
        ts: event.ts,
        author: event.user,
      },
      work,
    );
  }
  autoSlackRun(row) {
    const item = this.rows.get(sourceKey('task', slackSource(row.team, row.channel, row.source)));
    if (!item) return null;
    const run = this.findRun(item.id);
    if (!run) return null;
    if (
      run.automationKey !== item.key ||
      run.project?.id !== item.projectId ||
      run.workspace !== item.workspace
    )
      throw new IntegrationError('Slack元投稿とOffice履歴の照合に失敗しました');
    return item.projectId === row.projectId && item.workspace === row.workspace ? run.id : false;
  }
  async slackOriginal(row, p) {
    const slack = this.slack;
    if (
      !slack?.botUser ||
      slack.botUser !== row.bot ||
      slack.config.teamId !== row.team ||
      slack.config.appId !== row.app ||
      !this.slackAllowed(row.projectId, p.config, row.channel) ||
      !p.config.authors.includes(row.author)
    )
      return null;
    const { channel } = await slack.api('conversations.info', { channel: row.channel });
    if (
      row.action === 'task' &&
      (channel?.id !== row.channel || typeof channel.is_ext_shared !== 'boolean')
    )
      throw new IntegrationError('Slackのチャンネル情報を確認できません');
    if (
      channel?.id !== row.channel ||
      channel.is_ext_shared !== false ||
      channel.is_pending_ext_shared ||
      channel.is_archived
    )
      return null;
    const result = await slack.api('chat.getPermalink', {
      channel: row.channel,
      message_ts: row.ts,
    });
    const url = new URL(result.permalink);
    if (
      result.channel !== row.channel ||
      url.protocol !== 'https:' ||
      !url.hostname.endsWith('.slack.com') ||
      url.username ||
      url.password ||
      url.pathname !== '/archives/' + row.channel + '/p' + row.ts.replace('.', '')
    ) {
      if (row.action === 'task') throw new IntegrationError('Slackの元投稿リンクを確認できません');
      return null;
    }
    let response;
    try {
      response = await slack.api('reactions.get', {
        channel: row.channel,
        timestamp: row.ts,
        full: true,
      });
    } catch (error) {
      if (row.action === 'bug' && error.code === 'message_not_found') return null;
      throw error;
    }
    const msg = response.message;
    if (
      row.action === 'task' &&
      (response.channel !== row.channel ||
        response.type !== 'message' ||
        msg?.ts !== row.ts ||
        !msg.user ||
        typeof msg.text !== 'string')
    )
      throw new IntegrationError('Slackの元投稿を確認できません');
    if (
      response.type !== 'message' ||
      response.channel !== row.channel ||
      msg?.ts !== row.ts ||
      msg.user !== row.author ||
      (msg.team && msg.team !== row.team) ||
      (msg.user_team && msg.user_team !== row.team)
    )
      return null;
    const work = slackWork(msg, p.config, slack.botUser);
    if (work?.action !== row.action || work.title !== row.title || work.evidence !== row.evidence)
      return null;
    if (!slack.botUser) throw new IntegrationError('Slackの再接続待ち');
    return slack.botUser === row.bot ? { url: url.origin + url.pathname, message: msg } : null;
  }
  foreignRows(source, id) {
    return ['task', 'bug']
      .map((action) => this.rows.get(sourceKey(action, source)))
      .filter((row) => row && row.projectId !== id);
  }
  blockedByOtherAction({ source, action, projectId, taskSource }, transferring = false) {
    const other = this.rows.get(sourceKey(action === 'task' ? 'bug' : 'task', source));
    if (!other) return false;
    // A confirmed result in this project is no longer ambiguous. A transfer still
    // requires proof that the page has never been accepted or ticketed.
    if (
      !transferring &&
      other.projectId === projectId &&
      ['started', 'ticketed'].includes(other.stage)
    )
      return false;
    return !this.canRelease(other, taskSource);
  }
  canRelease(row, taskSource) {
    return (
      row.taskSource === taskSource &&
      ['waiting', 'skipped'].includes(row.stage) &&
      !this.inFlight.has(row.key) &&
      !row.statusBinding &&
      !row.runId &&
      !row.ticketUrl &&
      (row.action !== 'task' || !this.findRun(row.id))
    );
  }
  async taskPage(pageId, c, current, page) {
    const path = 'pages/' + pageId;
    page ??= await this.notion.request('GET', path);
    const matches =
      current() &&
      notionId(page.id) === pageId &&
      (await matchesTask(page, c, this.notion, current));
    const assignees = page.properties?.[c.personProp];
    if (
      !matches ||
      !current() ||
      !c.personProp ||
      assignees.people.some((person) => notionId(person.id) === c.personId)
    )
      return { page, matches };

    // Membership came from a separate people request. Bind it to the same page revision.
    const latest = await this.notion.request('GET', path);
    const latestAssignees = latest.properties?.[c.personProp];
    return {
      page: latest,
      matches:
        notionId(latest.id) === pageId &&
        belongs(latest, c.taskSource) &&
        (!c.projectProp || latest.properties?.[c.projectProp]?.select?.name === c.projectValue) &&
        !!page.last_edited_time &&
        latest.last_edited_time === page.last_edited_time &&
        latestAssignees?.id === assignees.id &&
        isDeepStrictEqual(
          latestAssignees.people?.map((p) => p.id),
          assignees.people.map((p) => p.id),
        ),
    };
  }
  async poll(id, p) {
    const c = p.config;
    const current = () => this.active(id, p);
    const last = this.polls.get(id);
    if (!(c.tasks || c.bugs) || !c.taskSource || last?.next > this.now()) return;
    const poll = { at: this.now(), next: this.now() + c.minutes * 60000 };
    try {
      const schema = await this.notion.request('GET', 'data_sources/' + c.taskSource);
      const { filter, fields } = taskSchema(schema, c);
      const pages = await this.notion.query(c.taskSource, filter, fields, current);
      if (!current()) return;
      for (const listedPage of pages) {
        if (!current()) return;
        const pageId = notionId(listedPage.id);
        if (!pageId) continue;
        const source = 'notion/' + pageId;
        const owners = this.foreignRows(source, id);
        if (!owners.every((row) => this.canRelease(row, c.taskSource))) continue;
        // A transfer needs a fresh GET even when the project matched the query.
        const { page, matches } = await this.taskPage(
          pageId,
          c,
          current,
          owners.length ? undefined : listedPage,
        );
        if (!current()) return;
        if (!matches || page.properties?.[c.statusProp]?.status?.name !== c.todo) continue;
        // Another project can advance its row while the GET or a people lookup is pending.
        const released = this.foreignRows(source, id);
        if (released.some((row) => !owners.includes(row) || !this.canRelease(row, c.taskSource)))
          continue;
        const originalTitle = originalPageTitle(page),
          title = originalTitle.trim(),
          evidence = explicitReport(title);
        const data = {
          source,
          pageId,
          taskSource: c.taskSource,
          url: notionLink(pageId),
        };
        if (evidence) {
          if (c.bugs)
            this.add(
              id,
              p,
              data,
              { action: 'bug', title: evidence.split('\n')[0], evidence },
              released,
            );
        } else if (c.tasks) {
          const task = notionTask(title, c);
          if (task) this.add(id, p, data, { action: 'task', title: task, originalTitle }, released);
          else if (reviewableTitle(title) && this.judge)
            this.add(
              id,
              p,
              data,
              {
                action: 'task',
                title,
                originalTitle,
                needsReview: true,
                reviewedFor: JSON.stringify(c.allowedTasks),
              },
              released,
            );
          else {
            const existing = this.rows.get(sourceKey('task', source));
            if (!existing || released.includes(existing))
              this.add(
                id,
                p,
                data,
                {
                  action: 'task',
                  title: cleanEvidence(title).slice(0, 240),
                  stage: 'skipped',
                  reason: '許可業務との一致を確認できません',
                },
                released,
              );
          }
        }
      }
    } catch (e) {
      poll.error = this.errorText(e);
      poll.next = Math.max(poll.next, this.now() + (e.retryAfter || 0));
    }
    if (current()) this.polls.set(id, poll);
  }
  officeReports(id, p) {
    if (!p.config.bugs) return;
    for (const run of this.runs()) {
      if (run.project?.id !== id || run.workspace !== p.workspace || run.kind === 'question')
        continue;
      const reports = new Map();
      const report = explicitReport(run.instruction || '');
      if (report && Date.parse(run.createdAt) >= p.since) reports.set('report', report);
      for (const task of run.tasks || []) {
        if (!(Date.parse(task.finishedAt || run.updatedAt || run.createdAt) >= p.since)) continue;
        for (const v of task.result?.verification || []) {
          const marked = explicitReport(v.subject || '');
          if (!(v.status === 'failed' || (marked && v.status === 'verified')) || !v.evidence)
            continue;
          if (
            !marked &&
            !(
              /期待(?:値|結果)?[:：]/.test(v.evidence) &&
              /(?:観測|実際)(?:値|結果)?[:：]/.test(v.evidence)
            )
          )
            continue;
          const evidence = cleanEvidence(v.subject + '\n' + v.evidence).slice(0, 1800);
          reports.set(sourceKey('evidence', evidence), evidence);
        }
      }
      for (const [key, evidence] of reports)
        this.add(
          id,
          p,
          { source: 'office/' + run.id + '/' + key, url: 'http://127.0.0.1:4317/?run=' + run.id },
          { action: 'bug', title: evidence.split('\n')[0], evidence },
        );
    }
  }
  errorText(error) {
    return error instanceof IntegrationError
      ? error.message
      : '受付・APIまたは保存先を確認してください';
  }
  async tick() {
    if (this.processing || this.closed) return;
    this.processing = true;
    try {
      const results = await Promise.allSettled(
        [...this.profiles].map(async ([id, p]) => {
          if (!this.active(id, p)) return;
          await this.poll(id, p);
          if (!this.active(id, p)) return;
          this.officeReports(id, p);
          for (const row of this.rows.values()) {
            if (
              row.projectId !== id ||
              !(
                pending.has(row.stage) ||
                (row.stage === 'attention' && row.statusBinding && !row.runId)
              ) ||
              row.retryAt > this.now() ||
              !this.active(id, p)
            )
              continue;
            if (
              !p.config[
                row.action === 'bug' ? 'bugs' : row.pageId ? 'tasks' : row.dot ? 'dot' : 'slack'
              ]
            )
              continue;
            this.inFlight.add(row.key);
            try {
              await this.step(row, p);
            } catch (e) {
              const latest = this.rows.get(row.key);
              if (latest.dot !== row.dot || (row.dot && row.dot.report.ts !== p.latestDotTs))
                continue;
              this.save(latest, {
                error:
                  row.dot && ['missing_scope', 'not_allowed_token_type'].includes(e.code)
                    ? 'Slack原文の読み取り権限が不足しています'
                    : this.errorText(e),
                retryAt: this.now() + Math.max(15000, e.retryAfter || 0),
              });
            } finally {
              this.inFlight.delete(row.key);
            }
          }
        }),
      );
      const failure = results.find((r) => r.status === 'rejected');
      if (failure) throw failure.reason;
    } finally {
      this.processing = false;
    }
  }
  async dotDecision(row, config, original, current) {
    const signature = sourceKey(
      'dot-evidence',
      JSON.stringify([
        row.dot.report,
        row.dot.item,
        original.message.user,
        original.message.text,
        original.message.edited?.ts,
        original.title,
        config,
      ]),
    );
    if (
      row.decisionFor === signature &&
      row.approvedTitle === original.title &&
      (row.confirmed || (row.dot.item.status === '未着手' && row.title === original.title))
    )
      return true;
    const decision = await this.judge({
      id: row.id,
      automation: 'dot-task',
      sourceLine: original.title,
      dailyTitle: row.title,
      dailyStatus: row.dot.item.status,
      allowedTasks: config.allowedTasks,
    });
    if (!current()) return false;
    if (
      decision.status !== 'accepted' ||
      (decision.draft !== original.title && notionTask(decision.draft, config) !== original.title)
    ) {
      this.save(row, {
        stage: 'attention',
        reason: '指揮官が保留しました。' + cleanEvidence(decision.reason),
        approvedTitle: null,
        confirmed: false,
        error: '',
      });
      return false;
    }
    const confirm = row.dot.item.status !== '未着手' || row.title !== original.title;
    this.save(row, {
      stage: confirm ? 'confirmation' : 'waiting',
      decisionFor: signature,
      approvedTitle: original.title,
      confirmed: false,
      confirmation: confirm ? randomUUID() : null,
      error: '',
      reason: confirm
        ? '日報と本人の原文を確認してください。' + cleanEvidence(decision.reason)
        : '指揮官が採用・Slack再照合待ち',
    });
    return false;
  }
  async step(row, p) {
    const c = p.config,
      current = () =>
        this.active(row.projectId, p) &&
        this.rows.get(row.key)?.dot === row.dot &&
        (!row.dot || row.dot.report.ts === p.latestDotTs);
    const mark = (stage, reason = '') => this.save(row, { stage, reason, error: '', retryAt: 0 });
    if (
      row.workspace !== p.workspace ||
      row.registeredPath !== p.registeredPath ||
      (row.pageId && row.taskSource !== c.taskSource) ||
      (row.destination && row.destination !== c.bugSource)
    )
      return mark('attention', '取込時の設定と現在の対象が異なります');
    let run = row.action === 'task' ? this.findRun(row.id) : null;
    if (
      run &&
      (run.automationKey !== row.key ||
        run.project?.id !== row.projectId ||
        run.workspace !== row.workspace ||
        run.kind !== 'ordinary')
    )
      return mark('attention', '保存されたOffice依頼の出典が一致しません');
    if (run) {
      row = this.save(row, { runId: run.id, stage: row.pageId ? 'syncing' : 'started', error: '' });
      if (
        row.statusBinding &&
        JSON.stringify(row.statusBinding) !== JSON.stringify([c.statusProp, c.todo, c.doing])
      )
        return mark('attention', '受付時からステータス設定が変更されています');
      if (['needs_attention', 'failed', 'cancelled'].includes(run.status))
        return mark('attention', 'Office依頼の状態を確認してください');
      if (!row.pageId) return;
    } else if (row.stage === 'syncing' || row.statusBinding)
      return this.save(row, {
        stage: 'attention',
        reason: '受付済みのOffice履歴を確認できません',
        error: '',
        retryAt: this.now() + 60000,
      });
    if (!run && row.dot && row.dot.report.ts !== p.latestDotTs)
      return mark('attention', '最新の日報の本人欄で同じ原文を特定できません');
    if (row.stage === 'sending') return this.ticket(row, c, current);
    if (row.channel && !run) {
      if (!this.slack?.botUser) throw new IntegrationError('Slackの再接続待ち');
    }
    if (row.action === 'task' && !run && this.busy() && (!row.channel || row.url)) {
      if (row.reason !== 'Office使用中') mark('waiting', 'Office使用中');
      return;
    }
    let page;
    if (row.pageId) {
      const schema = await this.notion.request('GET', 'data_sources/' + c.taskSource);
      taskSchema(schema, c);
      if (!current()) return;
      if (row.action === 'bug') return this.ticket(row, c, current);
      const checked = await this.taskPage(row.pageId, c, current);
      if (!current()) return;
      page = checked.page;
      const originalTitle = originalPageTitle(page);
      const title = originalTitle.trim();
      if (run && (!row.originalTitle || row.originalTitle !== originalTitle))
        return mark('attention', '受付時の元件名と照合できません。元ページを確認してください');
      if (!checked.matches)
        return mark(run ? 'attention' : 'skipped', '元ページの対象が変更されています');
      const status = page.properties[c.statusProp]?.status?.name;
      if (run && status === c.doing) return mark('started');
      if (status !== c.todo)
        return mark(run ? 'attention' : 'skipped', '元ページのステータスが変更されています');
      if (!run && row.originalTitle && row.originalTitle !== originalTitle)
        return mark('skipped', '元ページの件名が変更されています');
      if (!run && (row.needsReview ? title !== row.title : notionTask(title, c) !== row.title))
        return mark('skipped', '元ページの内容が変更されています');
    }
    if (!run && row.pageId && row.action === 'task' && this.blockedByOtherAction(row))
      return mark('waiting', '同じページの受付・起票結果を確認してください');
    if (!run && row.needsReview && !notionTask(row.approvedTitle || '', c)) {
      let decision;
      try {
        decision = await this.judge({
          id: row.id,
          automation: 'notion-task',
          sourceLine: row.title,
          allowedTasks: c.allowedTasks,
        });
      } catch (e) {
        if (e.status === 409) return mark('waiting', 'Office使用中');
        throw new IntegrationError('通常業務の判定を再試行します。担当の接続を確認してください');
      }
      if (!current()) return;
      const approved = decision.status === 'accepted' && notionTask(decision.draft, c);
      if (!approved)
        return this.save(row, {
          stage: 'skipped',
          reason: '自動着手できる通常業務を特定できません',
          reviewDeclined: true,
          error: '',
        });
      this.save(row, { approvedTitle: approved, reason: '通常業務を確認済み' });
      return; // Re-read the page on the next pass before using the compiled instruction.
    }
    let original;
    if (row.channel && !run) {
      original = row.dot
        ? await verifyDotSource(this.slack, row, c)
        : await this.slackOriginal(row, p);
      if (!current()) return;
      if (original?.newerReport) {
        this.receiveDot(original.newerReport, row.projectId);
        return;
      }
      if (!original) return mark('skipped', '元投稿・許可範囲が変更されています');
      if (original.url !== row.url) row = this.save(row, { url: original.url });
    }
    if (!current()) return;
    if (row.action === 'bug') return this.ticket(row, c, current);
    if (!run) {
      if (row.dot) {
        checkSlackProgress(original.message);
        checkSlackProgress(original.latest);
        if (this.slack.botUser !== row.bot) throw new IntegrationError('Slackの再接続待ち');
        if (this.busy()) return mark('waiting', 'Office使用中');
        if (!(await this.dotDecision(row, c, original, current)) || !current()) return;
        if (this.slack.botUser !== row.bot) throw new IntegrationError('Slackの再接続待ち');
      }
      // A card may have been clicked while checking Slack.
      const prior = row.channel ? this.slack.startedHoney(row) : null;
      if (prior === false) return mark('skipped', '元投稿は以前のプロジェクト設定で受付済みです');
      if (prior)
        return this.save(row, {
          stage: 'started',
          runId: prior,
          reason: '採用カードで開始済み',
          error: '',
        });
      if (original && !row.dot) checkSlackProgress(original.message);
      if (this.busy()) return mark('waiting', 'Office使用中');
      if (row.pageId)
        row = this.save(row, {
          originalTitle: row.originalTitle ?? originalPageTitle(page),
          statusBinding: [c.statusProp, c.todo, c.doing],
        });
      try {
        this.start(row);
      } catch (e) {
        // The normal intake rejects busy/unavailable requests before Office.start.
        if (row.pageId && [409, 503].includes(e.status))
          row = this.save(row, { statusBinding: null });
        if (e.status === 409) return mark('waiting', 'Office使用中');
        throw new IntegrationError(
          'Office受付を確認できません。担当の接続・履歴を確認してください',
        );
      }
      run = this.findRun(row.id);
      if (
        !run ||
        run.automationKey !== row.key ||
        run.project?.id !== row.projectId ||
        run.workspace !== row.workspace
      )
        throw new IntegrationError('Officeの受付記録を確認できません');
      row = this.save(row, {
        stage: row.pageId ? 'syncing' : 'started',
        runId: run.id,
        reason: '',
        error: '',
        retryAt: 0,
      });
      if (!row.pageId) return;
      // Fetch the latest state again after the Office commit, before the external write.
      return this.step(row, p);
    }
    const updated = await this.notion.request('PATCH', 'pages/' + row.pageId, {
      properties: { [c.statusProp]: { status: { name: c.doing } } },
    });
    if (
      !belongs(updated, c.taskSource) ||
      notionId(updated.id) !== row.pageId ||
      updated.properties?.[c.statusProp]?.status?.name !== c.doing
    )
      throw new IntegrationError('Notionの更新結果を確認できません');
    if (originalPageTitle(updated) !== row.originalTitle)
      return mark('attention', '更新結果の件名が受付時の元件名と一致しません');
    return mark('started');
  }
  async ticket(row, c, current) {
    const dest = row.destination;
    const schema = await this.notion.request('GET', 'data_sources/' + dest);
    const properties = ticketProperties(schema, dest, row.key, row.title);
    const matches = await this.notion.query(
      dest,
      { property: reportKeyProp, rich_text: { equals: row.key } },
      [reportKeyProp],
      current,
    );
    if (!current()) return;
    const invalid = matches.some(
      (page) =>
        !belongs(page, dest) ||
        page.properties?.[reportKeyProp]?.rich_text
          ?.map((t) => t.plain_text ?? t.text?.content)
          .join('') !== row.key,
    );
    if (invalid || matches.length > 1)
      return this.save(row, {
        stage: 'attention',
        error: '登録先の報告キーが一致しないか重複しています',
      });
    let page = matches[0];
    if (!page) {
      if (row.stage === 'sending')
        throw new IntegrationError('作成結果を照合中です。登録先で報告キーを確認してください');
      if (row.pageId) {
        const checked = await this.taskPage(row.pageId, c, current);
        if (!current()) return;
        if (
          !checked.matches ||
          checked.page.properties?.[c.statusProp]?.status?.name !== c.todo ||
          explicitReport(originalPageTitle(checked.page)) !== row.evidence
        )
          return this.save(row, {
            stage: 'skipped',
            reason: '元ページの対象・ステータス・報告内容が変更されています',
            error: '',
          });
      }
      if (row.pageId && this.blockedByOtherAction(row))
        return this.save(row, {
          stage: 'waiting',
          reason: '同じページの受付・起票結果を確認してください',
        });
      row = this.save(row, { stage: 'sending', error: '', reason: '' });
      try {
        page = await this.notion.request('POST', 'pages', {
          parent: { type: 'data_source_id', data_source_id: dest },
          properties,
          children: [
            {
              object: 'block',
              type: 'paragraph',
              paragraph: {
                rich_text: [
                  { type: 'text', text: { content: row.evidence + '\n' } },
                  { type: 'text', text: { content: '元の報告', link: { url: row.url } } },
                ],
              },
            },
          ],
        });
      } catch (e) {
        if (e.rejected) this.save(row, { stage: 'waiting' });
        throw e;
      }
    }
    if (!belongs(page, dest))
      throw new IntegrationError('作成したチケットの登録先を確認できません');
    this.save(row, { stage: 'ticketed', ticketUrl: notionLink(page.id), error: '', retryAt: 0 });
  }
}
