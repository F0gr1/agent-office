import { cleanEvidence, slackWork } from './automation-input.mjs';
import { IntegrationError } from './notion-automation.mjs';

const states = new Map([
  ['white_circle', '未着手'],
  ['large_yellow_circle', '着手中'],
  ['white_check_mark', '完了'],
  ['double_vertical_bar', '確認待ち'],
  ['grey_question', '状態未確認'],
]);
const timestamp = /^\d{1,16}\.\d{6}$/;
const legend = new RegExp(
  '^\\s*\\*?\\d{1,2}/\\d{1,2}\\s+[^\\n*｜|]+[｜|]参加メンバー全員の担当\\*?\\s+' +
    [...states].map(([icon, label]) => ':' + icon + ':\\s*' + label).join('\\s+') +
    '(?=\\s)',
);
const archive =
  /^<(https:\/\/[a-z0-9-]+\.slack\.com\/archives\/([CG][A-Z0-9]+)\/p(\d{1,16})(\d{6}))(?:\?[^|<>\s]*)?(?:\|([^<>]+))?>$/;

function parseBullet(line) {
  const bullet = /^[•・*-]\s*:([a-z_]+):\s*([^：:\s]+)\s*[:：]\s*(.+)$/u.exec(line);
  if (!bullet || states.get(bullet[1]) !== bullet[2]) return [];
  const status = bullet[2];
  // Slack links are indivisible even when their display labels contain punctuation.
  const tokens = bullet[3].match(/<[^<>]*>|[^<>、,]+|[、,]|[<>]/gu) || [];
  const tasks = [];
  let title = '',
    links = [];
  const flush = () => {
    const name =
      title
        .trim()
        .replace(/[。.]$/, '')
        .trim() || links.map((l) => l.label).join('、');
    if (name || links.length) tasks.push({ status, title: cleanEvidence(name), links });
    title = '';
    links = [];
  };
  for (const [index, token] of tokens.entries()) {
    if (token === '、' || token === ',') flush();
    else if (token.startsWith('<')) {
      const link = archive.exec(token);
      if (!link) {
        title += token;
        continue;
      }
      // A trailing citation can be omitted, but an inline label is part of the sentence.
      if (link[5] && /[^、,。．.\s]/u.test(tokens[index + 1] || '')) title += link[5];
      links.push({
        url: link[1],
        channel: link[2],
        ts: link[3] + '.' + link[4],
        label: cleanEvidence(link[5] || '原文'),
      });
    } else title += token;
  }
  flush();
  return tasks;
}

export function isDotDailyReport(text) {
  return typeof text === 'string' && text.length <= 40000 && legend.test(text);
}

export function parseDotDailyReport(text, memberName) {
  const empty = { items: [], holdReason: '' };
  if (typeof text !== 'string' || text.length > 40000 || !memberName) return empty;
  const header = legend.exec(text);
  if (!header) return empty;
  const body = text.slice(header[0].length).trim();
  const flat = !body.includes('\n');
  const lines = (
    !flat
      ? body
      : body.replace(
          // A member heading still ends the preceding section when a note comes
          // before the next bullet. Keep Slack link labels intact.
          /<[^<>\n]*>|\s+([•・*-])(?=\s*:[a-z_]+:)|(?:^|\s)(\*[^\s*<>][^*<>\n]*\*)/gu,
          (match, bullet, name) => (bullet || name ? '\n' + (bullet || name) : match),
        )
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const tasks = [];
  let selected = false,
    seen = false;
  for (const [index, line] of lines.entries()) {
    if (selected && /取消|取り消|取下|取り下|キャンセル|中止|撤回|不要/.test(line))
      return { items: [], holdReason: '氏名欄と本文の境界または取消の追記を確認してください' };
    if (!/^[•・*-]\s*:/.test(line)) {
      // In a flattened bullet, extra text after a bold span could qualify the
      // preceding task. Do not submit a title cut short at that span.
      if (
        flat &&
        selected &&
        (!/^\*[^*]+\*$/u.test(line) || !/^[•・*-]\s*:/.test(lines[index + 1] || ''))
      )
        return {
          items: [],
          holdReason: '空白化した日報で太字の氏名欄と本文の境界を確認できません',
        };
      selected = line === memberName || line === '*' + memberName + '*';
      // After line breaks disappear, a bold name at the end of someone else's
      // bullet and a new member heading can have exactly the same text.
      if (selected && flat && index !== 0)
        return { items: [], holdReason: '空白化した日報で本人の氏名見出しと言及を区別できません' };
      if (selected && seen) return { items: [], holdReason: '本人の氏名見出しが重複しています' };
      seen ||= selected;
    } else if (selected) {
      // A plain heading can be joined to the previous bullet when Slack flattens the text.
      if (flat && /\s\S+(?:さん|様|氏|くん|君)(?:\s*[(（].*)?$/u.test(line))
        return { items: [], holdReason: '氏名欄と本文の境界を確認してください' };
      tasks.push(...parseBullet(line));
    }
  }
  return { items: tasks, holdReason: '' };
}

// Pure preview. Socket events and the pre-start reread both use this parser.
export function extractDotDailyTasks(text, memberName) {
  return parseDotDailyReport(text, memberName).items;
}

export function dotAuthor(message, config, team) {
  return (
    config.dot &&
    team === config.dotTeam &&
    message.user === config.dotUser &&
    message.bot_id === config.dotBot &&
    message.app_id === config.dotApp &&
    [message.team, message.user_team, message.bot_profile?.team_id].every(
      (id) => id === undefined || id === team,
    ) &&
    (!message.bot_profile ||
      ((!message.bot_profile.id || message.bot_profile.id === config.dotBot) &&
        (!message.bot_profile.app_id || message.bot_profile.app_id === config.dotApp))) &&
    (!message.subtype || message.subtype === 'bot_message')
  );
}

async function* conversationPages(api, method, args, subject) {
  const seen = new Set();
  let cursor;
  do {
    let page;
    try {
      page = await api(method, { ...args, limit: 200, ...(cursor && { cursor }) });
    } catch (error) {
      const reason = ['missing_scope', 'not_allowed_token_type'].includes(error.code)
        ? '読み取り権限不足'
        : '取得失敗';
      throw new IntegrationError(subject + 'の' + reason + '。接続と権限を確認してください', {
        retryAfter: error.retryAfter,
      });
    }
    cursor = page.response_metadata?.next_cursor ?? '';
    if (
      !Array.isArray(page.messages) ||
      page.is_limited ||
      typeof cursor !== 'string' ||
      page.has_more !== Boolean(cursor) ||
      seen.has(cursor)
    )
      throw new IntegrationError(subject + 'を全件確認できません');
    seen.add(cursor);
    yield page.messages;
  } while (cursor);
}

async function replies(api, channel, ts) {
  const messages = [];
  for await (const page of conversationPages(
    api,
    'conversations.replies',
    { channel, ts },
    'Slackスレッド',
  )) {
    messages.push(...page);
  }
  const root = messages[0];
  if (
    root?.ts !== ts ||
    (root.reply_count !== undefined && root.reply_count !== messages.length - 1) ||
    messages
      .slice(1)
      .some(
        (m, i) =>
          !timestamp.test(m.ts) ||
          m.thread_ts !== ts ||
          BigInt(m.ts.replace('.', '')) <= BigInt(messages[i].ts.replace('.', '')),
      )
  )
    throw new IntegrationError('Slackスレッドの最新進捗を全件確認できません');
  return messages;
}

const tsValue = (ts) => BigInt(ts.replace('.', ''));

// Channel history lists parent messages. A new daily report can be a reply to
// an older parent, so a time filter on the parent's timestamp would miss it.
async function latestDaily(slack, report, config) {
  const channel = report.channel;
  let currentThread, newerReport;
  const since = tsValue(report.ts);
  for await (const parents of conversationPages(
    slack.api,
    'conversations.history',
    { channel },
    'Dot投稿チャンネルの履歴',
  )) {
    for (const parent of parents) {
      if (
        !timestamp.test(parent?.ts) ||
        (parent.latest_reply !== undefined && !timestamp.test(parent.latest_reply)) ||
        (parent.reply_count !== undefined &&
          !(Number.isSafeInteger(parent.reply_count) && parent.reply_count >= 0))
      )
        throw new IntegrationError('Dot投稿チャンネルのスレッド情報を確認できません');
      const known = parent.ts === report.thread_ts;
      if (
        !known &&
        (parent.latest_reply ? tsValue(parent.latest_reply) <= since : !parent.reply_count)
      )
        continue;
      const thread = await replies(slack.api, channel, parent.ts);
      if (
        (parent.reply_count !== undefined && thread.length - 1 < parent.reply_count) ||
        (parent.latest_reply && tsValue(thread.at(-1).ts) < tsValue(parent.latest_reply))
      )
        throw new IntegrationError('Dot投稿チャンネルの最新の返信を全件確認できません');
      if (known) currentThread = thread;
      for (const message of thread.slice(1)) {
        if (
          tsValue(message.ts) > tsValue(newerReport?.ts || report.ts) &&
          dotAuthor(message, config, slack.config.teamId) &&
          isDotDailyReport(message.text)
        ) {
          newerReport = { ...message, channel };
        }
      }
    }
  }
  if (!newerReport && !currentThread)
    throw new IntegrationError('Dot投稿チャンネルの履歴に対象の日報がありません');
  return { currentThread, newerReport };
}

export async function verifyDotSource(slack, row, config) {
  const { dot, team, channel, ts } = row;
  if (
    slack.botUser !== row.bot ||
    slack.config.appId !== row.app ||
    slack.config.teamId !== team ||
    !dotAuthor(dot.report, config, team) ||
    dot.owner !== config.assignee ||
    dot.member !== config.dotMember ||
    config.dotChannel !== dot.report.channel ||
    !config.dotSources.includes(channel) ||
    [dot.report.channel, channel].some((ch) => slack.config.channels[ch] !== row.projectId)
  )
    throw new IntegrationError('Dot・担当者・チャンネルの設定が取込時と異なります');
  for (const ch of new Set([channel, dot.report.channel])) {
    const info = (await slack.api('conversations.info', { channel: ch })).channel;
    if (
      info?.id !== ch ||
      info.is_ext_shared !== false ||
      info.is_pending_ext_shared ||
      info.is_archived
    )
      throw new IntegrationError('Slackのチャンネルの共有状態を確認できません');
  }
  const { currentThread: thread, newerReport } = await latestDaily(slack, dot.report, config);
  if (newerReport) return { newerReport };
  const index = thread.findIndex((m) => m.ts === dot.report.ts);
  const matches =
    index < 1
      ? []
      : extractDotDailyTasks(thread[index].text, config.dotMember).filter((item) =>
          item.links.some((link) => link.channel === channel && link.ts === ts),
        );
  if (
    index < 1 ||
    !dotAuthor(thread[index], config, team) ||
    matches.length !== 1 ||
    JSON.stringify(matches[0]) !== JSON.stringify(dot.item)
  )
    throw new IntegrationError('日報の本人欄と取込内容が一致しません');
  if (index !== thread.length - 1)
    throw new IntegrationError('日報に後続の返信があります。最新の担当と進捗を確認してください');
  const permalink = await slack.api('chat.getPermalink', { channel, message_ts: ts });
  if (permalink.channel !== channel || permalink.permalink?.split('?')[0] !== dot.item.links[0].url)
    throw new IntegrationError('Slack原文リンクを照合できません');
  const result = await slack.api('reactions.get', { channel, timestamp: ts, full: true });
  const msg = result.message;
  if (
    result.type !== 'message' ||
    result.channel !== channel ||
    msg?.ts !== ts ||
    !msg.user ||
    msg.app_id ||
    msg.bot_id ||
    msg.bot_profile ||
    [msg.team, msg.user_team].some((id) => id !== undefined && id !== team)
  )
    throw new IntegrationError('原文が担当者本人の投稿であることを確認できません');
  const progress = await replies(slack.api, channel, msg.thread_ts || ts);
  if (
    msg.thread_ts ||
    progress.length !== 1 ||
    progress[0].user !== msg.user ||
    progress[0].text !== msg.text
  )
    throw new IntegrationError('原文に返信・変更があり未着手を確認できません');
  if (msg.user !== config.assignee && !config.authors.includes(msg.user))
    throw new IntegrationError('本人またはこの案件で許可した依頼元の投稿を確認してください');
  const work = slackWork(
    msg,
    { ...config, slack: true, bugs: false, authors: [config.assignee, ...config.authors] },
    slack.botUser,
  );
  if (!work)
    throw new IntegrationError(
      '本人の原文で本人宛てのメンションと明示的な未着手の許可業務を確認できません',
    );
  return { url: dot.item.links[0].url, message: msg, latest: progress[0], title: work.title };
}
