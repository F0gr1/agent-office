const keys = new Set(['commander', 'constraints']);
const normalize = (value) =>
  String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

function parsePhrase(instruction, role) {
  const visible = instruction.replace(/「[^」]*」|『[^』]*』|```[\s\S]*?```/g, (match) =>
    ' '.repeat(match.length),
  );
  const pattern =
    role === 'commander'
      ? /指揮官は\s*(?:GPT[-\s]*[\d.]+[-\s]*(?:Astra|Sol|Luna|Terra)|(?:gpt-|claude-)[a-z0-9._-]+|(?:sonnet|opus|haiku|fable)\b)(?:の\s*(low|medium|high|xhigh|max|ultra))?/gi
      : /([^。\n、]{1,30}?)は\s*(?:GPT[-\s]*[\d.]+[-\s]*(?:Astra|Sol|Luna|Terra)|(?:gpt-|claude-)[a-z0-9._-]+|(?:sonnet|opus|haiku|fable)\b)(?:の\s*(low|medium|high|xhigh|max|ultra))?/gi;
  const found = [...visible.matchAll(pattern)];
  for (const match of found) {
    const remainder = visible.slice(match.index + match[0].length);
    if (
      /^の\s*[^\s。、，,「」『』]/u.test(remainder) ||
      (match[role === 'commander' ? 1 : 2] && /^[a-z0-9]/i.test(remainder))
    )
      throw Error('依頼文の推論強度を解釈できません。対応する推論強度を指定してください');
  }
  if (role === 'commander')
    return found.map((match) => ({
      model: match[0]
        .replace(/^指揮官は\s*/, '')
        .replace(/の\s*(low|medium|high|xhigh|max|ultra)$/i, ''),
      ...(match[1] ? { effort: match[1].toLowerCase() } : {}),
    }));
  return found
    .filter((match) => !match[1].trim().endsWith('指揮官'))
    .map((match) => ({
      task: match[1].trim(),
      model: match[0]
        .slice(match[1].length)
        .replace(/^は\s*/, '')
        .replace(/の\s*(low|medium|high|xhigh|max|ultra)$/i, ''),
      ...(match[2] ? { effort: match[2].toLowerCase() } : {}),
    }));
}

export function normalizeSelection(input, instruction) {
  if (
    input !== undefined &&
    (!input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some((key) => !keys.has(key)))
  )
    throw Error('モデル指定の形式が不正です');
  const explicit = input || {};
  const commanderPhrases = parsePhrase(instruction, 'commander');
  const taskPhrases = parsePhrase(instruction, 'task');
  const unquoted = instruction.replace(/「[^」]*」|『[^』]*』|```[\s\S]*?```/g, '');
  if (/指揮官は\s*(?:GPT|Claude|モデル)/i.test(unquoted) && !commanderPhrases.length)
    throw Error('依頼文の指揮官モデル指定を解釈できません。正式なモデルIDを入力してください');
  if (commanderPhrases.length > 1) throw Error('指揮官のモデル指定が複数あります');
  if (
    explicit.commander &&
    commanderPhrases.length &&
    (normalize(explicit.commander.model) !== normalize(commanderPhrases[0].model) ||
      (explicit.commander.effort &&
        commanderPhrases[0].effort &&
        explicit.commander.effort !== commanderPhrases[0].effort))
  )
    throw Error('指揮官の入力欄と依頼文のモデル指定が矛盾しています');
  const commander = explicit.commander
    ? { ...(commanderPhrases[0] || {}), ...explicit.commander }
    : commanderPhrases[0];
  if (
    commander &&
    (typeof commander.model !== 'string' ||
      !commander.model.trim() ||
      (commander.effort !== undefined && typeof commander.effort !== 'string'))
  )
    throw Error('指揮官のモデル指定が不正です');
  const constraints = [...(explicit.constraints || []), ...taskPhrases];
  if (
    (explicit.constraints !== undefined && !Array.isArray(explicit.constraints)) ||
    constraints.some(
      (item) =>
        !item ||
        typeof item !== 'object' ||
        typeof item.model !== 'string' ||
        !item.model.trim() ||
        ((typeof item.task !== 'string' || !item.task.trim()) &&
          (typeof item.roleId !== 'string' || !item.roleId.trim())),
    )
  )
    throw Error('担当のモデル制約が不正です');
  const seen = new Map();
  for (const item of constraints) {
    const key = item.roleId ? `role:${item.roleId}` : `task:${item.task}`;
    if (seen.has(key)) {
      const old = seen.get(key);
      if (
        normalize(old.model) !== normalize(item.model) ||
        (old.effort && item.effort && old.effort !== item.effort)
      )
        throw Error('同じ担当・仕事のモデル指定が矛盾しています');
      seen.set(key, { ...old, ...item, effort: item.effort || old.effort });
    } else seen.set(key, item);
  }
  return {
    ...(commander ? { commander } : {}),
    constraints: [...seen.values()].map((item, index) => ({
      ...item,
      id: `constraint-${index + 1}`,
    })),
  };
}
