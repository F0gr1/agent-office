// Model output is data: only configured, enabled roles can be dispatched.
export function validateDispatch(value, roles, { constraints = [], catalogs = {} } = {}) {
  if (
    !value ||
    typeof value.summary !== 'string' ||
    !value.summary.trim() ||
    !Array.isArray(value.assignments) ||
    value.assignments.length > roles.length - 1
  )
    throw Error('社長の担当選定を確認できませんでした');
  const seen = new Set();
  const assignments = value.assignments.map((entry) => {
    const role = roles.find((role) => role.id === entry?.roleId);
    if (
      !role ||
      role.id === 'commander' ||
      !role.enabled ||
      seen.has(role.id) ||
      !['reason', 'instruction', 'model', 'effort', 'modelReason'].every(
        (key) => typeof entry[key] === 'string' && entry[key].trim() && entry[key].length <= 8000,
      ) ||
      !Array.isArray(entry.constraintIds) ||
      new Set(entry.constraintIds).size !== entry.constraintIds.length
    )
      throw Error('社長の担当選定に無効・重複した担当または不明な指示があります');
    seen.add(role.id);
    const catalog = catalogs[role.provider];
    if (!catalog) throw Error(`${role.title}のモデル候補を確認できません`);
    const model = catalog.models.find((item) => item.id === entry.model);
    if (!model || !model.efforts.includes(entry.effort))
      throw Error(`${role.title}のモデル・推論強度は実行環境の候補にありません`);
    for (const id of entry.constraintIds) {
      const constraint = constraints.find((item) => item.id === id);
      if (
        !constraint ||
        (constraint.roleId && constraint.roleId !== role.id) ||
        constraint.model !== entry.model ||
        (constraint.effort && constraint.effort !== entry.effort) ||
        (constraint.task && !entry.instruction.includes(constraint.task))
      )
        throw Error(`${role.title}の利用者指定と担当選定が一致しません`);
    }
    return {
      roleId: role.id,
      reason: entry.reason.trim(),
      instruction: entry.instruction.trim(),
      model: model.id,
      effort: entry.effort,
      modelReason: entry.modelReason.trim(),
      constraintIds: entry.constraintIds,
      catalog: {
        source: catalog.source,
        fetchedAt: catalog.fetchedAt,
        cliVersion: catalog.cliVersion,
      },
    };
  });
  // An independent check is required for file changes, but the commander chooses who.
  if (
    seen.has('builder') &&
    !assignments.some(({ roleId }) => {
      const role = roles.find((role) => role.id === roleId);
      return roleId !== 'builder' && role.stage === 'review';
    })
  )
    throw Error('実装には社長が選ぶ独立した確認担当が1名以上必要です');
  // Planning precedes changes; independent reviewers inspect the result afterwards.
  const phase = (id) =>
    id === 'builder' ? 1 : roles.find((role) => role.id === id).stage === 'review' ? 2 : 0;
  if (
    assignments.some((entry, i) => i > 0 && phase(entry.roleId) < phase(assignments[i - 1].roleId))
  )
    throw Error('担当の順序は準備・実装・検証の順にしてください');
  for (const constraint of constraints) {
    const applied = assignments.filter((entry) => entry.constraintIds.includes(constraint.id));
    if (!applied.length)
      throw Error(
        `利用者指定の仕事「${constraint.task || constraint.roleId}」が担当へ割り当てられていません`,
      );
  }
  return { summary: value.summary.trim(), assignments };
}

export function dispatchInstruction(
  roles,
  { catalogs = {}, constraints = [], mode = 'standard' } = {},
) {
  const catalog = roles
    .filter((role) => role.enabled && role.id !== 'commander')
    .map((role) => ({
      roleId: role.id,
      title: role.title,
      description: role.description,
      stage: role.id === 'builder' ? 'implementation' : role.stage,
      provider: role.provider,
      model: role.model,
      effort: role.effort,
      candidates: catalogs[role.provider]?.models || null,
    }));
  return `元の依頼・追加指示・既存成果を確認し、目標と完了条件を整理して今回必要な担当だけ選んでください。
全員を定型的に呼ばない。軽微な説明や判断は社長が直接回答してassignmentsを空配列にできる。調査だけの依頼には実装担当を呼ばない。前回の担当構成をそのまま再利用せず今回の必要性を判断する。
出力dispatchにsummary（全体方針）とassignments（roleId,reason,instruction,model,effort,modelReason,constraintIdsの配列）を記載。reasonは担当の必要性、modelReasonは今回の仕事と進め方に応じたモデル・推論強度の理由。候補にある正式IDと対応effortだけを選ぶ。利用者指定の制約は該当仕事の担当にconstraintIdsで紐付け、指定されたmodelと、指定がある場合のみeffortを厳守する。割当不能・候補未確認ならblockedで返す。使用可能な担当のみを各1回選び、準備→実装→確認の順序にする。全役割が任意だが、builderを使う場合は実装後の独立した確認担当（stage:review）を1名以上選ぶ。レビュー2名を固定で選ばない。実装の権限を持つのはbuilderのみ。担当のprovider・権限・有効状態を変更しない。
社長だけで完了する場合contentに最終回答と根拠・確認範囲を記載する。担当を選ぶ場合contentに完了条件と引継ぎを記載する。情報不足ならblockedまたはreviseで返す。
進め方: ${mode}（economyは費用と時間を抑え、carefulは慎重な判断を優先。利用者の明示指定を最優先）。利用者の担当別制約: ${JSON.stringify(constraints)}。使用可能な担当: ${JSON.stringify(catalog)}`;
}
