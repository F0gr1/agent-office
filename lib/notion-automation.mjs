import { spawnSync } from 'node:child_process';

export const notionVersion = '2026-12-01';
export function notionId(value) {
  if (
    typeof value !== 'string' ||
    !/^(?:[\da-f]{32}|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i.test(value)
  )
    return '';
  const hex = value.toLowerCase().replaceAll('-', '');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export function takeNotionToken(env = process.env) {
  const token = env.OFFICE_NOTION_TOKEN;
  for (const name of [
    'OFFICE_NOTION_TOKEN',
    'NOTION_TOKEN',
    'NOTION_API_KEY',
    'NOTION_API_TOKEN',
    'NOTION_ACCESS_TOKEN',
    'NOTION_INTEGRATION_TOKEN',
  ])
    delete env[name];
  return token;
}

export class IntegrationError extends Error {
  constructor(message, options = {}) {
    super(message);
    Object.assign(this, options);
  }
}

function keychainToken() {
  if (process.platform !== 'darwin') return '';
  const result = spawnSync(
    '/usr/bin/security',
    ['find-generic-password', '-s', 'Agent Office Notion', '-a', 'Agent Office', '-w'],
    { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return result.status === 0 ? result.stdout.trim() : '';
}

export function notionClient(secret, fetcher = fetch, readToken = keychainToken) {
  let limitedUntil = 0;
  async function request(method, path, body, fields = []) {
    if (limitedUntil > Date.now())
      throw new IntegrationError('Notionの再試行待ち', {
        retryAfter: limitedUntil - Date.now(),
        rejected: true,
      });
    secret ||= readToken();
    if (!secret)
      throw new IntegrationError('Notionの接続トークンを設定してください', { rejected: true });
    const url = new URL('https://api.notion.com/v1/' + path);
    for (const field of fields) url.searchParams.append('filter_properties', field);
    let response;
    try {
      response = await fetcher(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: 'Bearer ' + secret,
          'Notion-Version': notionVersion,
          'Content-Type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new IntegrationError('Notionの応答を確認できません');
    }
    if (!response.ok) {
      const retryAfter = Math.max(1, Number(response.headers.get('retry-after')) || 1) * 1000;
      if ([429, 529].includes(response.status)) limitedUntil = Date.now() + retryAfter;
      throw new IntegrationError('Notion API エラー（HTTP ' + response.status + '）', {
        retryAfter,
        rejected: [400, 401, 403, 404, 429].includes(response.status),
      });
    }
    try {
      return await response.json();
    } catch {
      throw new IntegrationError('Notionの応答形式を確認してください');
    }
  }
  async function query(source, filter, fields, current) {
    const pages = [];
    const seen = new Set();
    let cursor;
    do {
      if (!current()) return [];
      const data = await request(
        'POST',
        'data_sources/' + source + '/query',
        {
          result_type: 'page',
          filter,
          page_size: 100,
          ...(cursor ? { start_cursor: cursor } : {}),
        },
        fields,
      );
      if (
        !Array.isArray(data.results) ||
        typeof data.has_more !== 'boolean' ||
        data.request_status?.type === 'incomplete'
      )
        throw new IntegrationError('Notionの巡回が不完全です。対象フィルタを確認してください');
      pages.push(...data.results);
      if (!data.has_more) break;
      cursor = data.next_cursor;
      if (typeof cursor !== 'string' || !cursor || seen.has(cursor))
        throw new IntegrationError('Notionのページ送りを確認してください');
      seen.add(cursor);
    } while (true);
    return pages;
  }
  return { request, query };
}

export function titleOf(page) {
  const title = Object.values(page.properties || {}).find((p) => p.type === 'title');
  return (
    title?.title
      ?.map((t) => t.plain_text ?? t.text?.content ?? '')
      .join('')
      .trim() || ''
  );
}

export function belongs(page, source) {
  return (
    page?.object === 'page' &&
    !!notionId(page.id) &&
    page.parent?.type === 'data_source_id' &&
    notionId(page.parent.data_source_id) === source &&
    !page.in_trash &&
    !page.archived
  );
}

export function taskSchema(schema, config) {
  const props = schema.properties || {};
  const status = props[config.statusProp];
  if (
    notionId(schema.id) !== config.taskSource ||
    status?.type !== 'status' ||
    ![config.todo, config.doing].every((name) =>
      status.status.options.some((o) => o.name === name),
    ) ||
    (config.personProp && props[config.personProp]?.type !== 'people') ||
    (config.projectProp && props[config.projectProp]?.type !== 'select')
  )
    throw new IntegrationError(
      'Notionのステータス名・担当者・プロジェクトのプロパティ設定を確認してください',
    );
  const filters = [{ property: config.statusProp, status: { equals: config.todo } }];
  if (config.personProp)
    filters.push({ property: config.personProp, people: { contains: config.personId } });
  if (config.projectProp)
    filters.push({ property: config.projectProp, select: { equals: config.projectValue } });
  return {
    filter: filters.length > 1 ? { and: filters } : filters[0],
    fields: ['title', config.statusProp, config.personProp, config.projectProp].filter(Boolean),
  };
}

export async function matchesTask(page, config, api, current) {
  const props = page.properties || {};
  if (
    !belongs(page, config.taskSource) ||
    (config.projectProp && props[config.projectProp]?.select?.name !== config.projectValue)
  )
    return false;
  if (!config.personProp) return true;
  const prop = props[config.personProp];
  if (!Array.isArray(prop?.people)) return false;
  if (prop.people.some((person) => notionId(person.id) === config.personId)) return true;
  if (prop.people.length < 25 && !prop.has_more) return false;

  // Retrieve page truncates people values. Verify the remaining IDs without guessing membership.
  if (!prop.id) throw new IntegrationError('Notionの担当者列IDを確認できません');
  const path =
    'pages/' + notionId(page.id) + '/properties/' + encodeURIComponent(decodeURIComponent(prop.id));
  const seen = new Set();
  let cursor;
  while (current()) {
    const result = await api.request(
      'GET',
      path + (cursor ? '?start_cursor=' + encodeURIComponent(cursor) : ''),
    );
    if (!Array.isArray(result.results) || typeof result.has_more !== 'boolean')
      throw new IntegrationError('Notionの担当者一覧の応答を確認できません');
    if (
      result.results.some(
        (item) => item.type === 'people' && notionId(item.people?.id) === config.personId,
      )
    )
      return true;
    if (!result.has_more) break;
    cursor = result.next_cursor;
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor))
      throw new IntegrationError('Notionの担当者一覧のページ送りを確認してください');
    seen.add(cursor);
  }
  return false;
}

export const reportKeyProp = 'Office報告キー';
export function ticketProperties(schema, source, key, title) {
  const titleProp = Object.values(schema.properties || {}).find((p) => p.type === 'title');
  if (
    notionId(schema.id) !== source ||
    !titleProp ||
    schema.properties[reportKeyProp]?.type !== 'rich_text'
  )
    throw new IntegrationError(
      'バグ用データソースにタイトルと「Office報告キー」テキスト列が必要です',
    );
  return {
    [titleProp.name]: { title: [{ text: { content: title.slice(0, 240) } }] },
    [reportKeyProp]: { rich_text: [{ text: { content: key } }] },
  };
}
