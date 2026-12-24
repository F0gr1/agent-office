import { createHash } from 'node:crypto';

const jstDay = (time) => Math.floor((time + 9 * 3600000) / 86400000);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const normalize = (text) => text.normalize('NFKC').trim().toLowerCase();

// 日付以外の番号（PR、チケット、エラーコードなど）は対象の識別に残す。
function taskKey(text) {
  return normalize(text)
    .replace(
      /(?<![\d#])(?:(?:\d{4}[-/.年])(?:0?[1-9]|1[012])[-/.月]|(?:0?[1-9]|1[012])[月/])(?:0?[1-9]|[12]\d|3[01])(?!\d)日?(?:\([月火水木金土日]\))?(?:分)?の?|^(?:本日|今日|昨日)(?:分)?の?/g,
      '',
    )
    .replace(/\s+|[。.!！]+$/g, '')
    .replace(/(?:してください|をお願いします|お願いし(?:ます)?|して)$/, '');
}

const uncertain =
  /未確認|不明|可能性|かもしれ|た(?:とき|時)|場合|(?:た|ました)ら|されれば|かどうか|でしょうか|か(?:を|は|の)?(?:確認|調査|調べ|検証|判断|教え)|(?:です|ます|ました|いる|た)か(?:$|、)|[?？]/;

function incident(text, failed) {
  // 原因が不明でも、発生が明記された部分は根拠として使える。
  text = text.replace(/(?:が[、,]?|[、,])(?:原因|発生原因)(?:は|が)(?:不明|未確認|未特定).*$/, '');
  if (
    /発生(?:しません|した(?:際|疑い|可能性))|^command failed(?: with exit code \d+)?[.:]?$/.test(
      text,
    )
  )
    return;
  if (
    /未確認|未検証|未発生|指摘のみ|エラー(?:処理|表示|文言|ハンドリング)|障害(?:対応手順|訓練|対策|予防)|失敗(?:時|例)|再現せず|発生せず|no errors?|no failures?|失敗なし|(?:失敗|障害|エラー|タイムアウト|クラッシュ).{0,12}(?:ない|なし|せず|ありません|していません|なかった|可能性|場合|想定|かどうか)|仮定|[?？]/.test(
      text,
    )
  )
    return;
  if (uncertain.test(text) || /指摘|設定を|発生(?:した)?時|失敗条件|対処手順|対応手順/.test(text))
    return;
  if (
    /有無|したら|しましたら|すれば|した場合|発生(?:していません|しておりません|していない|しなかった|しない|なし)/.test(
      text,
    )
  )
    return;
  // 実行基盤の共通見出しには障害の種類が含まれない。
  if (
    /^(?:(?:処理|タスク|ジョブ)の)?(?:実行|処理|タスク|ジョブ)(?:に|が)?失敗(?:しました|した)?[:。]?$/.test(
      text,
    )
  )
    return;
  const occurred =
    /(?:失敗|障害|エラー|タイムアウト|クラッシュ)(?:が|の)?(?:発生|起き|起こ|した|しました|している|しています|中|です|$)|停止中|timed out|failed\b|exception\b|econn\w+|http\s*[45]\d\d\b\s*(?:が発生|が起き|を検出|を返し|が返っ)/i;
  const explicit = occurred.test(text);
  if (
    !explicit &&
    (!failed || /^(?:終了コード|exit\s*(?:code|status))\s*[:=]?\s*-?\d+$/i.test(text))
  )
    return;
  const key = taskKey(text)
    .replace(
      /(?:が発生|が起きた|しました|した|している|しましたので|を調査|を確認|の原因を調査|を修正)+$/g,
      '',
    )
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/g, '');
  if (!key || /^(?:失敗|障害|エラー|failed|指摘|未確認)$/.test(key)) return;
  const topic = [
    'デプロイ',
    'ログイン',
    '決済',
    'ビルド',
    'テスト',
    '同期',
    'バックアップ',
    '認証',
    'タイムアウト',
    'CI',
  ].find((name) => text.includes(name.toLowerCase()));
  return { key, label: topic || '実行', explicit };
}

// 「#11と#12」のような列挙だけに共通の述語を適用する。
function prGroups(line) {
  const groups = [];
  for (const ref of line.matchAll(/(?:\bpr\s*#?\s*|#)([1-9]\d{0,8})\b/g)) {
    const prefix = line.slice(0, ref.index);
    if (/(?:issue|課題|チケット|参考(?:用)?[：:]?)\s*$/.test(prefix)) continue;
    const last = groups.at(-1);
    const between = last && line.slice(last.end, ref.index).replace(/\s/g, '');
    if (last && /^(?:と|および|及び|・|、|,|and)$/.test(between)) {
      last.ids.push(ref[1]);
    } else {
      if (last) last.tail = between;
      groups.push({ ids: [ref[1]], prefix });
    }
    groups.at(-1).end = ref.index + ref[0].length;
  }
  if (groups.length) groups.at(-1).tail = line.slice(groups.at(-1).end).replace(/\s/g, '');
  return groups;
}

function* prEvents(line) {
  if (!/\bpr\s*#?\s*\d/.test(line)) return;
  const groups = prGroups(line);
  for (const [index, { ids, prefix, tail: rawTail }] of groups.entries()) {
    // 後続節の未マージは、先に述べた依存の否定ではない。
    const tail = rawTail
      .replace(/(?:ため|ので)[、,]?マージでき(?:ない|ません).*$/, '')
      .replace(
        /(?:が[、,]?|[、,])(?:まだ|現時点では|現在は)?(?:未マージ|マージされて(?:いない|いません|おりません)).*$/,
        '',
      );
    if (
      uncertain.test(tail) ||
      /マージ(?:され|し)た(?:後|ら|時点で).*(?:確認して|してください|予定|依頼)/.test(tail) ||
      /予定|未解消|未解除|未マージ|(?:解消|解除|マージ(?!待ち)).{0,8}(?:ない|いません|せず|ません|なかった)/.test(
        tail,
      )
    )
      continue;
    // 「Aの依存先はBではなくC」は、A→Bの解除とA→Cの追加に分ける。
    const namedTarget = /(?:依存先|ブロック元)(?:は|:)$/;
    const correction =
      /^ではなく[、,]?$/.test(groups[index - 1]?.tail) &&
      (namedTarget.test(groups[index - 2]?.tail) ||
        (/^(?:は|が|の|から)$/.test(groups[index - 2]?.tail) && /^(?:に依存|への依存)/.test(tail)));
    const previous = groups[index - (correction ? 2 : 1)];
    const englishNegative = /(?:not|never|no longer|n['’]t)\s+(?:blocked by|depend on)\s*$/.test(
      prefix,
    );
    const waiting =
      previous &&
      /^の?(?:マージ|対応|レビュー|承認)待ち(?:で|のため|により|が原因で)[、,]?$/.test(
        previous.tail,
      );
    const subjects =
      previous &&
      (waiting ||
        namedTarget.test(previous.tail) ||
        englishNegative ||
        /^(?:が|は|で|の|から|により|のため|の影響で|dependson|(?:is|was)?blockedby|blocks)$/.test(
          previous.tail,
        ))
        ? previous.ids
        : [];
    const merged =
      /^(?:は|が|を)?(?:本日|今日|昨日)?(?:既に|すでに)?(?:(?:の)?マージ(?:が|は)?完了(?:済|した|しました|です|$)|マージ(?:済|され(?:た|ました|ている|ています|ております)|した|しました)|クローズ済|merged|closed)/.test(
        tail,
      );
    const resolved =
      /依存(?:関係)?(?:が|は)なくな(?:った|りました|っています)/.test(tail) ||
      /(?:依存(?:関係)?|ブロック)(?:(?:し|され)て(?:いた|いました)が[、,]?(?:現在は|今は)?|が|は|を)?(?:既に|すでに)?(?:解消|解除)(?:済|した|しました|され(?:た|ました|ている|ています)|$)/.test(
        tail,
      );
    if (!resolved && /(?:依存|ブロック)(?:し|され)て(?:いた|いました)/.test(tail)) continue;
    // 待ち先と、実際に待っている後続PRを区別する。
    const waitingOn =
      subjects.length && /^の(?:マージ|対応|レビュー|承認)(?:待ち|が(?:必要|前提))/.test(tail);
    const passive =
      waitingOn ||
      correction ||
      englishNegative ||
      /^(?:に(?:は)?依存|への依存|に(?:よって)?ブロックされ|が前提|が先行必須)/.test(tail) ||
      /(?:depends on|blocked by|依存先(?:は|:)|ブロック元(?:は|:))\s*$/.test(prefix);
    const blocks =
      subjects.length &&
      (/^(?:の(?:開発|実装|作業))?を(?:ブロック(?!され)|止め|妨げ)/.test(tail) ||
        previous.tail === 'blocks');
    // 「#22は作業が停止」だけでは停止原因を特定できない。
    const stopped =
      /^(?:が|は|の)?(?:他の|別の|後続の?|他チームの|関連する)?(?:開発|実装|作業|リリース|着手|進行|チーム|他のpr|後続)(?:が|は)?(?:止まっ|停止|進められない|進まない|進めない)/;
    const direct =
      blocks ||
      (waiting &&
        (stopped.test(tail) ||
          /^(?:が|は)(?:進め(?:られ)?ない|進まない|停止|止まっ|ブロックされ)/.test(tail)));
    const cause =
      /^(?:で|のために?|の影響で|により|が原因で|の?(?:マージ|レビュー|承認)?待ち(?:で|のため|により|が原因で))[、,]?/;
    const stalls = cause.test(tail) && stopped.test(tail.replace(cause, ''));
    const blocking =
      /^(?:が|は)?(?:他の|別の|後続の?|他チームの|関連する)?(?:開発|実装|作業|リリース|着手|進行|チーム|他のpr|後続)(?:を)?(?:ブロック(?!され)|止めて|妨げて)/.test(
        tail,
      );
    if (!merged && !resolved && !passive && !direct && !stalls && !blocking) continue;
    const negated =
      englishNegative ||
      /ていなかった|しなかった|されなかった|しなくな|しなくて|していなく|しない|ていない|しません|してません|不要|では(?:なく|ない|ありません)|してい(?:ない|ません)|してない|せず|なし|ありません|いません|ておりません|しておらず|依存はない/.test(
        tail,
      );
    if (correction) {
      for (const target of groups[index - 1].ids)
        for (const dependent of subjects) yield { target, dependent, active: false };
    }
    const targets = direct ? subjects : ids;
    const following = /^に依存(?:する|している)$/.test(tail) && groups[index + 1];
    const dependents = direct ? ids : following ? following.ids : subjects;
    for (const target of targets) {
      if (merged || (resolved && !dependents.length)) {
        yield { target, clearAll: true, merged };
      } else {
        for (const dependent of dependents.length ? dependents : ['']) {
          if (dependent !== target) yield { target, dependent, active: !resolved && !negated };
        }
      }
    }
  }
}

// 日付・時刻・件数が変わっても同じ業務。部署名や具体的な作業は識別に残す。
function scheduledReport(request) {
  if (!/定期日報|日報の?定期処理/.test(request)) return;
  const [heading, detail = ''] = normalize(request)
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, '')
    .split(/[、。,:\n]/, 2);
  const match = /^([\p{L}\p{N}_-]{0,36}?)(?:日報の?定期処理|定期日報(?:処理)?)$/u.exec(
    taskKey(heading),
  );
  if (!match) return;
  const work = taskKey(detail.replace(/\d+時(?:\d+分)?|\d+件|jst/g, '')).replace(
    /^(?:対象日?|基準時刻|を)/,
    '',
  );
  const specific = /[部課室班]|日報|売上|在庫|勤怠|集計|作成|記録|配信|分析|抽出|保存確認/.test(
    work,
  );
  return {
    key: 'scheduled-report:' + match[1] + (specific ? ':' + work : ''),
    label: specific && !work.includes('保存確認') ? routineLabel(work) : '定期日報の保存確認',
  };
}

function routineLabel(task) {
  const topic = [
    '日報',
    '週報',
    '売上',
    '在庫',
    '請求',
    '見積',
    '勤怠',
    '通知',
    '議事録',
    'バックアップ',
    'レポート',
    'テスト',
    'ログ',
    'データ',
  ].find((word) => task.includes(word));
  const action = [
    '集計',
    '作成',
    '更新',
    '抽出',
    '整理',
    '要約',
    '配信',
    '分析',
    '点検',
    '監視',
    '取得',
    '記録',
    '確認',
  ].find((word) => task.includes(word));
  return [topic, action].filter(Boolean).join('の') || '定型作業';
}

function projectSuggestions(workspace, rows, today) {
  const groups = new Map();
  const dependencies = new Map();
  const mergedPrs = new Set();
  const parents = new Map(
    rows.map(({ run }) => [run.id, run.continueFromRunId || run.priorRun?.id]),
  );
  function record(kind, key, label, row, root) {
    const name = kind + ':' + key;
    if (!groups.has(name)) groups.set(name, { kind, key, label, evidence: new Map() });
    const evidence = groups.get(name).evidence;
    if (!evidence.has(root) || evidence.get(root).time <= row.time) evidence.set(root, row);
  }

  for (const row of rows) {
    const { run, day } = row;
    const seen = new Set();
    let root = run.id;
    while (parents.get(root) && !seen.has(root)) {
      seen.add(root);
      root = parents.get(root);
    }
    const request = parents.get(run.id)
      ? run.instruction === run.rootInstruction
        ? ''
        : run.instruction
      : run.instruction || run.rootInstruction || '';
    const report = run.agents?.commander?.result;
    const sources = [
      request,
      run.error,
      report?.content,
      ...(report?.issues || []),
      report?.summary,
    ];
    let failure;
    for (const source of sources) {
      if (typeof source !== 'string') continue;
      for (const line of normalize(source).split(/[。\n;！!]/)) {
        if (!line) continue;
        for (const { target, dependent, active, clearAll, merged } of prEvents(line)) {
          if (clearAll) {
            dependencies.delete(target);
            // マージしたPR自身が別のPRを待っていた関係も終了する。
            if (merged) {
              mergedPrs.add(target);
              for (const edges of dependencies.values()) edges.delete(target);
            }
          } else if (!active) dependencies.get(target)?.delete(dependent);
          else if (!mergedPrs.has(target) && !mergedPrs.has(dependent)) {
            if (!dependencies.has(target)) dependencies.set(target, new Map());
            const sourcesByPr = dependencies.get(target);
            if (!sourcesByPr.has(dependent)) sourcesByPr.set(dependent, new Map());
            sourcesByPr.get(dependent).set(root, row);
          }
        }
        if (day >= today - 1) {
          const match = incident(line.trim(), source === run.error && run.status === 'failed');
          if (!match) continue;
          // 明示的な発生事実を優先し、同じ強さのエラー行では最初の原因を残す。
          const rank = Number(match.explicit) * 2 + Number(source === run.error);
          if (!failure || rank > failure.rank) failure = { ...match, rank };
        }
      }
    }
    if (failure) record('incident', failure.key, failure.label, row, root);
    if (parents.get(run.id) || !request || run.status === 'cancelled') continue;
    const scheduled = scheduledReport(request);
    if (scheduled) {
      record('routine', scheduled.key, scheduled.label, row, root);
      continue;
    }
    if (failure || run.status !== 'completed') continue;
    const task = taskKey(request);
    if (
      task &&
      /日報|週報|レポート|作成|確認|整理|集計|点検|チェック|更新|調査|レビュー|報告|抽出|監視|取得|要約|配信|バックアップ|記録|まとめ|分析/.test(
        task,
      ) &&
      !/障害|失敗|エラー|ブロック|依存|マージ待ち/.test(task)
    ) {
      record('routine', task, routineLabel(task), row, root);
    }
  }

  // 解消されずに残った関係だけを継続系列ごとに集約する。
  for (const [target, edges] of dependencies) {
    for (const evidence of edges.values()) {
      for (const [root, row] of evidence) record('pr', target, 'PR #' + target, row, root);
    }
  }
  const results = [];
  for (const [name, { kind, key, label, evidence }] of groups) {
    const records = [...evidence.values()].sort(
      (a, b) => b.time - a.time || compare(a.run.id, b.run.id),
    );
    const runIds = records.map(({ run }) => run.id);
    const days = new Set(records.map(({ day }) => day)).size;
    const id =
      kind +
      '-' +
      createHash('sha256')
        .update(JSON.stringify([workspace, name]))
        .digest('hex')
        .slice(0, 24);
    const base = { id, kind, workspace, runIds };
    if (kind === 'incident' && records.length >= 3) {
      results.push({
        ...base,
        priority: '高',
        title: label + 'で繰り返す障害に恒久対策を立てる',
        reason:
          '昨日から同種の失敗・障害が' +
          records.length +
          '件の依頼に記録されています。再発を防ぐため、まず共通の発生条件を特定し、再現テストを追加することを提案します。',
        instruction:
          label +
          'の障害について、確認できる失敗条件と影響範囲を整理し、応急対応と恒久対策、効果の確かめ方を提案してください。記録だけで不明な点は明示してください。',
      });
    } else if (kind === 'pr') {
      const blocked = [...dependencies.get(key).keys()].filter(Boolean);
      const names =
        blocked
          .slice(0, 4)
          .map((n) => '#' + n)
          .join('、') + (blocked.length > 4 ? ' ほか' : '');
      results.push({
        ...base,
        priority: '中',
        title: label + ' のレビューを先に進める',
        reason:
          records.length +
          '件の記録で' +
          (names ? '後続のPR ' + names + ' が' : '後続の開発が') +
          label +
          ' 待ちでした。今も依存が残っていれば、先にレビューすることで待ち時間を減らせます。',
        instruction:
          label +
          ' の状態と' +
          (names ? '後続のPR ' + names : '後続の開発') +
          'への影響を再確認し、今も待ちがある場合は、優先する理由とレビュー観点を挙げてください。最新状態を確認できない場合は明示してください。',
      });
    } else if (kind === 'routine' && days >= 3) {
      const pending = records.filter((r) => r.run.status !== 'completed').length;
      results.push({
        ...base,
        priority: '低',
        title: label + 'の自動化を検討する',
        reason:
          '直近14日間のうち' +
          days +
          '日間に同じ業務の依頼が計' +
          records.length +
          '件ありました。' +
          (pending
            ? 'うち' +
              pending +
              '件は初回の実行で完了を確認できていません。日報の保存結果を自動で照合し、不一致や確認できない場合に絞って人が確認する方法を提案します。'
            : '繰り返しの手間を減らすため、定型の手順を自動化し、例外だけ人が確認する方法を提案します。'),
        instruction:
          label +
          'について、すでに自動化済みの工程と人の判断が必要な箇所を切り分け、次に自動化する手順と削減時間の測り方を提案してください。',
      });
    }
  }
  return results;
}

export function workSuggestions(runs, now = Date.now()) {
  const projects = new Map();
  const today = jstDay(now);
  for (const run of runs) {
    if (!run?.workspace || !run.id) continue;
    const time = Date.parse(run.createdAt);
    const day = jstDay(time);
    if (!Number.isFinite(time) || time > now || day < today - 13) continue;
    if (!projects.has(run.workspace)) projects.set(run.workspace, new Map());
    const rows = projects.get(run.workspace);
    const previous = rows.get(run.id)?.run;
    const updated = Date.parse(run.updatedAt || run.createdAt);
    const last = previous && Date.parse(previous.updatedAt || previous.createdAt);
    if (
      !previous ||
      updated > last ||
      (updated === last && JSON.stringify(run) > JSON.stringify(previous))
    )
      rows.set(run.id, { run, time, day });
  }
  const results = [];
  for (const [workspace, entries] of projects) {
    const rows = [...entries.values()].sort(
      (a, b) => a.time - b.time || compare(a.run.id, b.run.id),
    );
    results.push(...projectSuggestions(workspace, rows, today));
  }
  const order = ['高', '中', '低'];
  return results.sort(
    (a, b) =>
      order.indexOf(a.priority) - order.indexOf(b.priority) ||
      b.runIds.length - a.runIds.length ||
      compare(a.id, b.id),
  );
}
