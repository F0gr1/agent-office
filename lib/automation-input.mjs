import { InputError } from '../projects.mjs';
import { redactSlack } from './slack-connection.mjs';
import { notionId } from './notion-automation.mjs';

export const defaults = {
  slack: false,
  dot: false,
  dotChannel: '',
  dotSources: [],
  dotMember: '',
  dotUser: '',
  dotBot: '',
  dotApp: '',
  dotTeam: '',
  tasks: false,
  bugs: false,
  channels: [],
  authors: [],
  assignee: '',
  taskSource: '',
  statusProp: 'ステータス',
  todo: '未着手',
  doing: '着手中',
  minutes: 5,
  personProp: '',
  personId: '',
  projectProp: '',
  projectValue: '',
  bugSource: '',
  allowedTasks: [],
};

export function cleanEvidence(value) {
  return redactSlack(value)
    .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_)[\w-]+/gi, '[非表示]')
    .replace(/\b((?:api[_-]?key|password|(?:office_)?notion_token)\s*[:=]\s*)\S+/gi, '$1[非表示]');
}

const unsafe =
  /脆弱性|侵入|攻撃|ペネトレ|エクスプロイト|侵害|マルウェア|偵察|スキャン|exploit|vulnerab|intrusion|pentest|penetration|attack|malware|payload|reconnaissance/i;
const badState =
  /[?？]|着手済|対応中|作業中|進行中|完了|終了|取り消|取消|キャンセル|着手中|しました|している|でしょうか|ですか/;
const business =
  /^(?:(?:今月|先月|来月|本日|今日|今週|先週|月次|週次|年次|第[1-4]四半期|[0-9]{1,2}月)(?:分)?の?)?(?:(?:営業|売上|販売|会議|定例|案件|プロジェクト|進捗|顧客|在庫|経費|作業|リリース|受入|画面|運用|利用|商品)の?)?(?:集計表|報告書|レポート|議事録|資料|手順書|仕様書|説明文|マニュアル|企画書|一覧表|一覧|記録|チェックリスト|README|週報|月報|日報)(?:の(?:対象欄|見出し|目次|説明|文言))?(?:を|の|の内容を)?(?:作成|整理|更新|集計|要約|校正|修正|追記|確認)$/;

// A short feature or product name can qualify a local document or UI element.
// Only the named artifact and its editing operation go into the Office instruction.
const localEdit =
  /^(?:[\p{L}\p{N}・ー]{1,28}(?:の|画面の|ページの))?(?:FAQ|ヘルプ|見積書|請求書|案内文|説明資料|議事録|仕様書|手順書|集計表|テスト項目|テストケース|画面タイトル|ボタンのラベル|ラベル|表記|見出し|エラーメッセージ|文言|レイアウト|入力例|サンプルデータ)(?:を|の)?(?:作成|追加|更新|修正|訂正|校正|整理|集計|見直し|変更|要約)$/u;

function permittedTask(text, config) {
  if (
    !text ||
    unsafe.test(text.normalize('NFKC')) ||
    badState.test(text) ||
    cleanEvidence(text) !== text
  )
    return '';
  // Match the complete work description. Never append a message suffix, attachment or link to a run.
  const known = config.allowedTasks.find((task) => task === text);
  return known || (business.test(text) || localEdit.test(text) ? text : '');
}

// Unknown Notion titles may be interpreted by the existing isolated commander.
// Its response must still compile to an approved local task before any Office work starts.
export function reviewableTitle(title) {
  return (
    typeof title === 'string' &&
    title.length >= 2 &&
    title.length <= 240 &&
    cleanEvidence(title) === title &&
    !unsafe.test(title.normalize('NFKC')) &&
    !badState.test(title) &&
    !/[<>\x60\r\n]|https?:|www\./i.test(title)
  );
}

export function notionTask(title, config) {
  return (
    permittedTask(title.replace(/[。.]$/, '').replace(/する$/, ''), config) ||
    permittedTask(title, config)
  );
}

export function explicitReport(text) {
  const match =
    /^(?:【(?:バグ|不具合)(?:報告)?】|(?:バグ報告|不具合報告|Bug(?: report)?)\s*[:：])\s*([\s\S]+)$/i.exec(
      text.trim(),
    );
  return match && match[1].trim() ? cleanEvidence(match[1].trim()).slice(0, 1800) : '';
}

export function slackWork(message, config, bot) {
  if (
    typeof message.text !== 'string' ||
    message.text.length > 6000 ||
    !config.authors.includes(message.user) ||
    message.subtype ||
    message.app_id ||
    message.bot_id ||
    message.bot_profile ||
    message.user === bot ||
    message.user === config.dotUser ||
    message.text.includes('<@' + bot + '>') ||
    message.blocks?.some(
      (block) =>
        block.type !== 'rich_text' ||
        block.elements?.some((item) => item.type !== 'rich_text_section'),
    ) ||
    message.files?.length ||
    message.attachments?.length
  )
    return null;
  const original = message.text.trim();
  const text = original.replace(/^(?:【未着手】|未着手[:：])\s*/, '');
  const mention = '<@' + config.assignee + '>';
  const directed = text.startsWith(mention)
    ? text
        .slice(mention.length)
        .replace(/^\s*さん[、,\s]*/, '')
        .trim()
    : '';
  const evidence = config.bugs && explicitReport(directed || text);
  if (evidence) return { action: 'bug', title: evidence.split('\n')[0], evidence };
  if (!config.slack || !directed || /[<>\x60]/.test(directed)) return null;
  const fresh = directed
    .replace(/^(?:【未着手】|未着手\s*[:：])\s*/, '')
    .replace(/[。\s]*(?:未着手(?:です)?)[。\s]*$/, '')
    .trim();
  if (original === text && fresh === directed) return null;
  const request =
    /^(.+?)(?:してください|して下さい|をお願いします|をお願い致します|お願いします)[。！!]?$/u.exec(
      fresh,
    );
  const task = permittedTask(request ? request[1] : fresh, config);
  return task ? { action: 'task', title: task } : null;
}

export function normalizeConfig(input) {
  const fail = (message) => {
    throw new InputError(message);
  };
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !Object.hasOwn(defaults, k))
  )
    fail('プロジェクト設定の形式を確認してください');
  const config = { ...defaults, ...input };
  for (const key of ['slack', 'dot', 'tasks', 'bugs'])
    if (typeof config[key] !== 'boolean') fail('有効・停止を選択してください');
  for (const key of [
    'assignee',
    'dotChannel',
    'dotMember',
    'dotUser',
    'dotBot',
    'dotApp',
    'dotTeam',
    'taskSource',
    'bugSource',
    'statusProp',
    'todo',
    'doing',
    'personProp',
    'personId',
    'projectProp',
    'projectValue',
  ]) {
    if (
      typeof config[key] !== 'string' ||
      config[key].length > 160 ||
      cleanEvidence(config[key]) !== config[key]
    )
      fail('設定値を確認してください');
    config[key] = config[key].trim();
  }
  for (const key of ['taskSource', 'bugSource', 'personId']) {
    if (config[key] && !notionId(config[key]))
      fail('NotionのIDには32桁のIDまたはUUIDを指定してください');
    config[key] = notionId(config[key]);
  }
  for (const [key, pattern] of [
    ['authors', /^[UW][A-Z0-9]+$/],
    ['dotSources', /^[CG][A-Z0-9]+$/],
    ['channels', /^[CG][A-Z0-9]+$/],
    ['allowedTasks', /^[^\r\n<>\x60]{2,160}$/],
  ]) {
    if (
      !Array.isArray(config[key]) ||
      config[key].length > 100 ||
      config[key].some((v) => typeof v !== 'string' || !pattern.test(v) || cleanEvidence(v) !== v)
    )
      fail('IDまたは許可業務名を確認してください');
    config[key] = [...new Set(config[key].map((v) => v.trim()))];
  }
  if (
    config.allowedTasks.some(
      (v) => unsafe.test(v.normalize('NFKC')) || badState.test(v) || /https?:|[\x00-\x1f]/i.test(v),
    )
  )
    fail('許可業務名は具体的な通常業務を入力してください');
  if (
    config.slack &&
    (!config.channels.length || !config.authors.length || !/^[UW][A-Z0-9]+$/.test(config.assignee))
  )
    fail('Slackの許可チャンネル・依頼元・宛先ユーザーIDが必要です');
  if (
    config.dot &&
    (!config.dotSources.length ||
      !/^[CG][A-Z0-9]+$/.test(config.dotChannel) ||
      !/^[UW][A-Z0-9]+$/.test(config.assignee) ||
      !/^U[A-Z0-9]+$/.test(config.dotUser) ||
      config.assignee === config.dotUser ||
      !/^B[A-Z0-9]+$/.test(config.dotBot) ||
      !/^A[A-Z0-9]+$/.test(config.dotApp) ||
      !/^T[A-Z0-9]+$/.test(config.dotTeam) ||
      !/^[^*<>\r\n]{1,80}$/.test(config.dotMember))
  )
    fail('Dotの投稿・原文チャンネル、本人の見出しとID、Dotの識別子を確認してください');
  if (config.bugs && (!config.bugSource || (config.channels.length && !config.authors.length)))
    fail('バグ登録先とSlackを使う場合の許可投稿者が必要です');
  if (config.tasks && !config.taskSource) fail('タスクのデータソースIDが必要です');
  if (
    (config.tasks || config.bugs) &&
    config.taskSource &&
    (!config.todo ||
      !config.doing ||
      !config.statusProp ||
      config.todo === config.doing ||
      !!config.personId !== !!config.personProp ||
      !!config.projectProp !== !!config.projectValue)
  )
    fail('ステータス名と対象フィルタを確認してください');
  if (config.taskSource && config.taskSource === config.bugSource)
    fail('タスクとバグには別のデータソースを指定してください');
  if (!Number.isInteger(config.minutes) || config.minutes < 1 || config.minutes > 1440)
    fail('巡回間隔は1〜1440分で指定してください');
  return config;
}
