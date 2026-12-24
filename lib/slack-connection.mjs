import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve, parse } from 'node:path';
import { spawnSync } from 'node:child_process';

// Take credentials out of the environment before provider discovery or any worker spawn.
export function takeSlackTokens(env = process.env) {
  const tokens = { app: env.OFFICE_SLACK_APP_TOKEN, bot: env.OFFICE_SLACK_BOT_TOKEN };
  delete env.OFFICE_SLACK_APP_TOKEN;
  delete env.OFFICE_SLACK_BOT_TOKEN;
  return tokens;
}

function keychain(kind) {
  if (process.platform !== 'darwin') return '';
  const result = spawnSync(
    '/usr/bin/security',
    ['find-generic-password', '-s', 'Agent Office Slack ' + kind, '-a', 'Agent Office', '-w'],
    {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  return result.status === 0 ? result.stdout.trim() : '';
}

export function slackConfig(dataDir, tokens, readToken = keychain) {
  let config;
  try {
    config = JSON.parse(readFileSync(join(dataDir, 'slack.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error('Slack設定を読み込めません');
  }
  if (config?.enabled !== true) return null;
  if (
    typeof config.teamId !== 'string' ||
    !/^T[A-Z0-9]+$/.test(config.teamId) ||
    typeof config.appId !== 'string' ||
    !/^A[A-Z0-9]+$/.test(config.appId) ||
    !Array.isArray(config.startUsers) ||
    !config.startUsers.every((user) => typeof user === 'string' && /^[UW][A-Z0-9]+$/.test(user)) ||
    !config.channels ||
    typeof config.channels !== 'object' ||
    Array.isArray(config.channels) ||
    !Object.entries(config.channels).length ||
    !Object.entries(config.channels).every(
      ([id, project]) =>
        /^[CG][A-Z0-9]+$/.test(id) &&
        typeof project === 'string' &&
        project &&
        project !== '__custom',
    )
  )
    throw Error('Slackの許可設定を確認してください');
  if ('times' in config) {
    const t = config.times;
    if (
      !t ||
      typeof t.owner !== 'string' ||
      !/^U[A-Z0-9]+$/.test(t.owner) ||
      typeof t.botUser !== 'string' ||
      !/^U[A-Z0-9]+$/.test(t.botUser) ||
      t.owner === t.botUser ||
      config.startUsers.length ||
      Object.keys(config.channels).length !== 1 ||
      Object.keys(config.channels)[0] !== t.channel ||
      (t.completionThreadTs !== undefined &&
        (typeof t.completionThreadTs !== 'string' ||
          !/^\d{1,16}\.\d{6}$/.test(t.completionThreadTs))) ||
      !t.channel.startsWith('C')
    )
      throw Error('Timesの本人・Bot・チャンネル設定を確認してください');
    if (t.workProjects !== undefined) {
      const entries = Object.entries(t.workProjects ?? {});
      if (
        !t.workProjects ||
        typeof t.workProjects !== 'object' ||
        Array.isArray(t.workProjects) ||
        new Set(entries.map(([name]) => name.toLowerCase())).size !== entries.length ||
        entries.some(
          ([name, id]) =>
            !name.trim() ||
            name !== name.trim() ||
            name.length > 200 ||
            (name.includes('/') && !/^[\w.-]+\/[\w.-]+$/.test(name)) ||
            typeof id !== 'string' ||
            !id.trim() ||
            id === '__custom',
        )
      )
        throw Error('Timesの作業対象を確認してください');
    }
  }
  const roots = config.times?.completionRoots;
  if (
    roots !== undefined &&
    (!Array.isArray(roots) ||
      roots.some(
        (root) =>
          typeof root !== 'string' ||
          !isAbsolute(root) ||
          resolve(root) !== root ||
          root === parse(root).root,
      ))
  )
    throw Error('Timesの完了通知先の作業フォルダを確認してください');
  const app = tokens.app || readToken('app');
  const bot = tokens.bot || readToken('bot');
  if (!app?.startsWith('xapp-') || !bot?.startsWith('xoxb-')) return null;
  return {
    teamId: config.teamId,
    appId: config.appId,
    channels: config.channels,
    startUsers: config.startUsers,
    ...(config.times ? { times: config.times } : {}),
    app,
    bot,
  };
}

export function redactSlack(value) {
  return String(value ?? '')
    .replace(/\b(?:ntn_|secret_)[\w-]+/gi, '[非表示]')
    .replace(/\b(?:xox[a-z]-|xapp-|xoxe[.-])[\w.-]+/gi, '[非表示]')
    .replace(/(?:https:\/\/hooks\.slack\.com\/\S+|wss:\/\/\S+)/gi, '[非表示]')
    .replace(/\b(Bearer|Basic)\s+[\w.\-+/=]+/gi, '$1 [非表示]')
    .replace(
      /\b((?:slack_)?(?:client_secret|signing_secret|access_token|refresh_token)["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi,
      '$1[非表示]',
    );
}

export class SlackApiError extends Error {
  constructor(code, { retryAfter = 0, uncertain = false, retryable = false } = {}) {
    super('Slack APIを完了できませんでした');
    Object.assign(this, { code, retryAfter, uncertain, retryable });
  }
}

function failedBeforeConnection(error) {
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every(failedBeforeConnection);
  if (error?.cause) return failedBeforeConnection(error.cause);
  return (
    error?.syscall === 'connect' ||
    error?.syscall === 'getaddrinfo' ||
    ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(error?.code)
  );
}

export function slackApi(config, request = fetch) {
  const limitedUntil = new Map();
  return async (method, params = {}) => {
    const remaining = (limitedUntil.get(method) || 0) - Date.now();
    if (remaining > 0)
      throw new SlackApiError('ratelimited', { retryable: true, retryAfter: remaining });
    const url = new URL('https://slack.com/api/' + method);
    const read = [
      'reactions.get',
      'chat.getPermalink',
      'conversations.info',
      'conversations.history',
      'conversations.replies',
    ].includes(method);
    if (read) url.search = new URLSearchParams(params).toString();
    const token = method === 'apps.connections.open' ? config.app : config.bot;
    let data, response;
    try {
      response = await request(url, {
        method: read ? 'GET' : 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json; charset=utf-8',
        },
        ...(read ? {} : { body: JSON.stringify(params) }),
      });
      if (response.status === 429) {
        const retryAfter = Math.max(1, Number(response.headers.get('retry-after')) || 1) * 1000;
        limitedUntil.set(method, Date.now() + retryAfter);
        throw new SlackApiError('ratelimited', { retryable: true, retryAfter });
      }
      if (!response.ok)
        throw new SlackApiError('http', {
          retryable: response.status >= 500,
          uncertain: response.status >= 500,
        });
      data = await response.json();
      if (typeof data?.ok !== 'boolean') throw Error();
    } catch (error) {
      if (error instanceof SlackApiError) throw error;
      throw new SlackApiError('transport', {
        uncertain: Boolean(response) || !failedBeforeConnection(error),
        retryable: true,
      });
    }
    if (!data.ok) {
      // Internal errors can be returned after a write has succeeded.
      const uncertain = [
        'fatal_error',
        'internal_error',
        'request_timeout',
        'service_unavailable',
      ].includes(data.error);
      if (
        method === 'reactions.get' &&
        ['message_not_found', 'item_not_found'].includes(data.error)
      )
        throw new SlackApiError('message_not_found');
      if (read && ['missing_scope', 'not_allowed_token_type'].includes(data.error))
        throw new SlackApiError(data.error);
      throw new SlackApiError('rejected', {
        uncertain,
        retryable:
          uncertain || (read && ['team_added_to_org', 'org_login_required'].includes(data.error)),
      });
    }
    return data;
  };
}

// One owner and one reconnect timer. Each connection uses a fresh signed URL.
// Authenticate the bot and the Socket Mode app before processing the durable inbox.
export class SlackSocket {
  constructor({ config, api, receiver, WebSocketClass = WebSocket, retryMs = 1000 }) {
    Object.assign(this, { config, api, receiver, WebSocketClass, retryMs });
    this.delay = retryMs;
  }
  async connect() {
    if (this.closed || this.connecting || this.socket) return;
    this.connecting = true;
    try {
      const auth = await this.api('auth.test');
      if (auth.team_id !== this.config.teamId || !auth.bot_id || !auth.user_id)
        throw Error('Slackワークスペース不一致');
      if (this.closed) return;
      const { url } = await this.api('apps.connections.open');
      if (this.closed) return;
      if (new URL(url).protocol !== 'wss:') throw Error('Slack接続先が不正です');
      const ws = new this.WebSocketClass(url);
      this.socket = ws;
      const lost = () => {
        if (ws !== this.socket) return;
        this.socket = null;
        clearTimeout(this.watchdog);
        this.receiver.offline();
        try {
          ws.close();
        } catch {}
        this.retry();
      };
      const watchdog = (delay) => {
        clearTimeout(this.watchdog);
        this.watchdog = setTimeout(lost, delay);
        this.watchdog.unref?.();
      };
      watchdog(30000);
      let ready = false;
      ws.addEventListener('error', lost);
      ws.addEventListener('close', lost);
      ws.addEventListener('message', ({ data }) => {
        if (this.socket !== ws || this.closed) return;
        try {
          const message = JSON.parse(data);
          if (message.type === 'disconnect') return lost();
          if (message.type === 'hello') {
            if (message.connection_info?.app_id !== this.config.appId) return lost();
            this.receiver.online(auth.user_id);
            this.delay = this.retryMs;
            ready = true;
          } else if (message.envelope_id && ready) {
            this.receiver.receive(message);
            ws.send(JSON.stringify({ envelope_id: message.envelope_id }));
          }
          watchdog(10 * 60000);
        } catch {
          // Persistence failed or the frame was invalid. Leave it unacknowledged.
          lost();
        }
      });
    } catch (error) {
      this.retry(error.retryAfter);
    } finally {
      this.connecting = false;
    }
  }
  retry(retryAfter = 0) {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.connect();
      },
      Math.max(this.delay, retryAfter),
    );
    this.delay = Math.min(this.delay * 2, 60000);
    this.timer.unref?.();
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.watchdog);
    const ws = this.socket;
    this.socket = null;
    this.receiver.offline();
    try {
      ws?.close();
    } catch {}
  }
}
