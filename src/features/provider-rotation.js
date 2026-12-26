function rotateAfter(items, index) {
  const start = index + 1;
  return [...items.slice(start), ...items.slice(0, start)];
}

// 每轮从每个接口取一个模型，避免某个接口的多个模型耗尽整张图的尝试次数。
function interleave(groups) {
  const rounds = [];
  for (const group of groups) {
    for (const [index, candidate] of group.entries()) (rounds[index] ??= []).push(candidate);
  }
  return rounds.flat();
}

function modelGroup(provider, previous) {
  const models = [...new Set(provider.models.split(','))];
  return rotateAfter(models, models.indexOf(previous))
    .map((model) => ({ provider, model, key: `${provider.id}:${model}` }));
}

// 平滑加权轮询。每张图只计一次，冷却期间不累积额度，分数相同按轮换顺序选。
function chooseFirst(groups, scores) {
  const first = groups[0][0].provider;
  if (groups.every(([c]) => c.provider.weight === first.weight)) return { id: first.id };
  const next = new Map();
  const samePool = scores?.size === groups.length && groups.every(([c]) =>
    scores.get(c.provider.id)?.weight === c.provider.weight);
  let total = 0n;
  let best;
  for (const [{ provider }] of groups) {
    const weight = BigInt(provider.weight);
    const score = (samePool ? scores.get(provider.id).score : 0n) + weight;
    next.set(provider.id, { score, weight: provider.weight });
    total += weight;
    if (!best || score > best.score) best = { id: provider.id, score };
  }
  next.set(best.id, { ...next.get(best.id), score: best.score - total });
  return { id: best.id, scores: next };
}

function splitGroups(groups, cooling) {
  const ready = groups.map((group) => group.filter((c) => !cooling(c))).filter((g) => g.length);
  const delayed = groups.map((group) => group.filter(cooling)).filter((g) => g.length);
  return ready.length ? { primary: ready, delayed } : { primary: delayed, delayed: [] };
}

function candidatesFor(groups, wanted, cooling) {
  if (!wanted) return { ...splitGroups(groups, cooling), rest: [] };
  // 指定模型时，只有匹配的接口参与首选分配，其他模型仍可用于重试。
  const matches = groups.map((group) => group.filter((c) => c.model === wanted));
  const others = splitGroups(groups.map((group) => group.filter((c) => c.model !== wanted)), cooling);
  const rest = [...interleave(others.primary), ...interleave(others.delayed)];
  return { ...splitGroups(matches, cooling), rest };
}

export function createRotation(cooldown) {
  const rotations = new Map();
  const lastModels = new Map();

  return (providers, model) => {
    if (!providers.length) return [];
    const groups = providers.map((p) => modelGroup(p, lastModels.get(p.id)));
    const available = new Set(groups.flatMap((group) => group.map((c) => c.model)));
    for (const key of rotations.keys()) if (key && !available.has(key)) rotations.delete(key);

    const requested = String(model || '').trim();
    const wanted = requested.toLowerCase() !== 'auto' && available.has(requested) ? requested : '';
    const previous = rotations.get(wanted);
    const index = providers.findIndex((p) => p.id === previous?.id);
    const nowMs = Date.now();
    const cooling = (c) => (cooldown.get(c.key)?.until || 0) > nowMs;
    const { primary, delayed, rest } = candidatesFor(rotateAfter(groups, index), wanted, cooling);
    const chosen = chooseFirst(primary, previous?.scores);
    const winner = primary.findIndex(([c]) => c.provider.id === chosen.id);
    const ready = rotateAfter(primary, winner - 1);

    rotations.set(wanted, chosen);
    if (!wanted) lastModels.set(chosen.id, ready[0][0].model);
    return [...interleave(ready), ...interleave(delayed), ...rest];
  };
}
