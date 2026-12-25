import { isAbsolute } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { openOfficeWindow } from '../lib/office-window.mjs';
import { assertOfficeIntake } from '../lib/office-boundary.mjs';
import {
  ensureOffice,
  localOrigin,
  readOffice,
  submitToOffice,
  officeReview,
} from '../lib/office-client.mjs';
import { projectSetupInstruction } from '../public/project-setup.js';

const args = process.argv.slice(2);
const values = {};
try {
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag.startsWith('--review') && Object.hasOwn(values, flag.slice(2)))
      throw Error('レビュー操作が重複しています');
    if (flag === '--reviews') {
      values.reviews = true;
      continue;
    }
    if (flag === '--question') {
      values.question = true;
      continue;
    }
    if (flag === '--no-open') {
      values.noOpen = true;
      continue;
    }
    if (flag === '--state') {
      values.state = true;
      continue;
    }
    if (
      ![
        '--workspace',
        '--review-file',
        '--review-status',
        '--review-cancel',
        '--review-confirm-stopped',
        '--instruction-file',
        '--project-purpose-file',
        '--undecided-tech-file',
        '--continue',
        '--status',
        '--show',
        '--port',
        '--commander-model',
        '--commander-effort',
        '--model-selection-file',
      ].includes(flag) ||
      !args[i + 1] ||
      args[i + 1].startsWith('--')
    )
      throw Error(
        '使い方: node scripts/office.mjs --workspace /absolute/project --instruction-file /path/request.txt [--commander-model MODEL] [--commander-effort EFFORT] [--model-selection-file FILE] [--question] [--no-open] [--port 4317]。状態は --status ID / --show ID / --state、継続は --continue ID --instruction-file FILE',
      );
    values[flag.slice(2)] = args[++i];
  }
  const port = Number(values.port || 4317);
  if (process.env.AGENT_OFFICE_WORKER === '1' && !values.status && !values.state)
    assertOfficeIntake();
  const review = Object.keys(values).find((key) => key.startsWith('review'));
  if (review) {
    assertOfficeIntake();
    if (
      port !== 4317 ||
      Object.keys(values).some((key) => ![review, 'noOpen', 'port'].includes(key))
    )
      throw Error('レビュー専用の操作を1つだけ指定してください');
    let input = values[review];
    if (review === 'review-file') {
      try {
        if (!isAbsolute(input) || !statSync(input).isFile() || statSync(input).size > 4096)
          throw Error();
        input = JSON.parse(readFileSync(input, 'utf8'));
      } catch {
        throw Error('4KiB以内のレビューJSONファイルを絶対パスで指定してください');
      }
    }
    console.log(JSON.stringify(await officeReview(review, input), null, 2));
  } else if (values.status || values.show || values.state) {
    if (values.show) await ensureOffice(port, { preferDesktop: values.noOpen ? 'pets' : true });
    const state = await readOffice(localOrigin(port));
    if (values.state) {
      console.log(
        JSON.stringify(
          {
            activeRunId: state.activeRunId || null,
            runs: state.runs.slice(0, 10).map((run) => ({
              id: run.id,
              status: run.status,
              stage: run.stage,
              instruction: run.instruction,
            })),
          },
          null,
          2,
        ),
      );
    } else {
      const run = state.runs.find((run) => run.id === (values.status || values.show));
      if (!run) throw Error('依頼が見つかりません');
      if (values.show && !values.noOpen) await openOfficeWindow({ runId: run.id, port });
      console.log(
        JSON.stringify(
          {
            id: run.id,
            status: run.status,
            dispatch: run.dispatch,
            instruction: run.rootInstruction || run.instruction,
            additions: run.userAdditions || [],
            tasks: run.tasks,
            error: run.error,
            url: `${localOrigin(port)}/?run=${run.id}`,
          },
          null,
          2,
        ),
      );
    }
  } else {
    assertOfficeIntake();
    if (
      (values.question && (values.continue || values['project-purpose-file'])) ||
      (!values['instruction-file'] && !values['project-purpose-file']) ||
      (!values.workspace && !values.continue) ||
      (values.workspace && values.continue) ||
      (values['project-purpose-file'] && values.continue) ||
      (values['undecided-tech-file'] && !values['project-purpose-file'])
    )
      throw Error('依頼ファイルと作業フォルダ、または継続元IDを指定してください');
    const instruction = values['project-purpose-file']
      ? projectSetupInstruction({
          purpose: readFileSync(values['project-purpose-file'], 'utf8'),
          workspace: values.workspace,
          undecidedTech: values['undecided-tech-file']
            ? readFileSync(values['undecided-tech-file'], 'utf8')
            : '',
          context: values['instruction-file']
            ? readFileSync(values['instruction-file'], 'utf8')
            : '',
        })
      : readFileSync(values['instruction-file'], 'utf8').trim();
    if (!instruction || instruction.length > 20000)
      throw Error('指示は1〜20,000文字で指定してください');
    const origin = await ensureOffice(port, { preferDesktop: values.noOpen ? 'pets' : true });
    const fileSelection = values['model-selection-file']
      ? JSON.parse(readFileSync(values['model-selection-file'], 'utf8'))
      : {};
    if (values['commander-model'] || values['commander-effort']) {
      if (!values['commander-model']) throw Error('指揮官の推論強度にはモデルも指定してください');
      if (fileSelection.commander) throw Error('指揮官のモデル指定が重複しています');
      fileSelection.commander = {
        model: values['commander-model'],
        ...(values['commander-effort'] ? { effort: values['commander-effort'] } : {}),
      };
    }
    // A subfolder must never silently expand to its registered parent.
    let projectId, registeredPath;
    if (values.workspace && isAbsolute(values.workspace) && !values['project-purpose-file']) {
      const target = statSync(values.workspace, { bigint: true });
      const response = await fetch(origin + '/api/projects', {
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok && response.status !== 404) throw Error('案件一覧を確認できません');
      const catalog = response.ok ? (await response.json()).projects : [];
      const entries = catalog.filter((p) => {
        if (!p.available) return false;
        try {
          const actual = statSync(p.path, { bigint: true });
          return actual.dev === target.dev && actual.ino === target.ino;
        } catch {
          return false;
        }
      });
      if (entries.length === 1) {
        projectId = entries[0].id;
        registeredPath = entries[0].path;
      }
    }
    const result = await submitToOffice(origin, {
      instruction,
      ...(Object.keys(fileSelection).length ? { modelSelection: fileSelection } : {}),
      ...(values.question ? { kind: 'question' } : {}),
      ...(values['project-purpose-file'] ? { kind: 'project-setup' } : {}),
      ...(values.continue
        ? { continueFromRunId: values.continue }
        : { workspace: registeredPath ?? values.workspace, projectId }),
    });
    console.log(JSON.stringify(result, null, 2));
    if (!values.noOpen && process.platform === 'darwin') {
      try {
        await openOfficeWindow({ runId: result.id, port });
      } catch {
        console.error(
          '依頼は受け付け済みです。出力されたURLから確認してください。再送はしないでください。',
        );
      }
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
