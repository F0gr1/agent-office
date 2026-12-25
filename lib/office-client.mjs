import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { launchDesktop } from './office-window.mjs';
import { assertOfficeIntake } from './office-boundary.mjs';
import { normalizeSelection } from './model-selection.mjs';
import { reviewRequest } from './review-snapshot.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
export function localOrigin(port = 4317) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('ポートが不正です');
  return `http://127.0.0.1:${port}`;
}
export async function readOffice(origin, fetcher = fetch) {
  const response = await fetcher(`${origin}/api/state`, {
    redirect: 'error',
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw Error('Agent Officeに接続できません');
  const state = await response.json();
  if (!state.capabilities?.automaticDispatch)
    throw Error('Agent Officeを更新して再起動してください');
  return state;
}
// Never start a server, follow a redirect, or fall back to ordinary intake.
export async function officeReview(command, value, fetcher = fetch) {
  assertOfficeIntake();
  const origin = localOrigin();
  const submit = command === 'review-file';
  const cancel = command === 'review-cancel';
  const confirm = command === 'review-confirm-stopped';
  if (submit) reviewRequest(value);
  if (
    !submit &&
    command !== 'reviews' &&
    (!(cancel || confirm || command === 'review-status') ||
      typeof value !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(value))
  )
    throw Error('レビューIDが不正です');
  const state = await readOffice(origin, fetcher);
  if (!state.capabilities.reviewQueue) throw Error('このOfficeはレビューキューに未対応です');
  const options = { redirect: 'error', signal: AbortSignal.timeout(10000) };
  if (submit || cancel || confirm) {
    const session = await fetcher(origin + '/api/session', {
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (!session.ok) throw Error('Officeの接続を確認してください');
    const { token } = await session.json();
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json', 'X-Office-Token': token };
    options.body = JSON.stringify(submit ? value : confirm ? { confirmedStopped: true } : {});
  }
  const action = cancel ? '/cancel' : confirm ? '/confirm-stopped' : '';
  const path = submit || command === 'reviews' ? '' : '/' + value + action;
  const response = await fetcher(origin + '/api/reviews' + path, options);
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'レビューの受付状態を確認できません');
  if (
    command === 'reviews'
      ? !Array.isArray(result.items)
      : !/^[a-f0-9-]{36}$/.test(result.id) || (!submit && result.id !== value)
  )
    throw Error('レビューの応答が不正です');
  return result;
}
export async function ensureOffice(
  port,
  { fetcher = fetch, launch, wait = delay, preferDesktop = true } = {},
) {
  const origin = localOrigin(port);
  try {
    await readOffice(origin, fetcher);
    return origin;
  } catch (error) {
    if (error.message.includes('再起動')) throw error;
  }
  if (launch) await launch();
  else if (
    !(
      preferDesktop &&
      port === 4317 &&
      (await launchDesktop({ petsOnly: preferDesktop === 'pets' }))
    )
  ) {
    const child = spawn(process.execPath, [join(root, 'server.mjs')], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, PORT: String(port) },
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
  }
  for (let attempt = 0; attempt < 60; attempt++) {
    await wait(500);
    try {
      await readOffice(origin, fetcher);
      return origin;
    } catch (error) {
      if (error.message.includes('再起動')) throw error;
    }
  }
  throw Error(
    'Agent Officeの起動を確認できませんでした。start.commandで起動状態を確認してください',
  );
}
export async function submitToOffice(origin, body, fetcher = fetch) {
  assertOfficeIntake();
  // Read capability before obtaining the local CSRF token. Never persist or print it.
  const state = await readOffice(origin, fetcher);
  if (body.kind === 'project-setup' && !state.capabilities.projectSetup)
    throw Error('新規プロジェクトの準備を使うにはAgent Officeを更新して再起動してください');
  const modelSelection = normalizeSelection(
    body.modelSelection,
    body.kind === 'question' ? '' : body.instruction || '',
  );
  if (
    (modelSelection.commander || modelSelection.constraints.length) &&
    !state.capabilities.modelSelection
  )
    throw Error('モデル指定を使うにはAgent Officeを更新して再起動してください');
  const session = await fetcher(`${origin}/api/session`, { signal: AbortSignal.timeout(3000) });
  if (!session.ok) throw Error('Agent Officeの接続を確認してください');
  const { token } = await session.json();
  const response = await fetcher(
    `${origin}/api/${body.kind === 'question' ? 'questions' : 'runs'}`,
    {
      redirect: 'error',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Office-Token': token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    },
  );
  const result = await response.json();
  if (!response.ok) throw Error(result.error || '依頼を開始できませんでした');
  if (typeof result.id !== 'string' || !/^[a-f0-9-]+$/.test(result.id))
    throw Error('依頼IDを確認できません');
  return { id: result.id, url: `${origin}/?run=${encodeURIComponent(result.id)}` };
}
