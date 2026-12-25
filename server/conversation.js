// 发给模型之前整理对话（只整理发出去的这一份，存在磁盘上的完整记录不动）：
// 1. 修补：上次强退可能留下"调用了工具却没有结果"的记录，不补齐模型服务会一直报错；
// 2. 长对话：先收起旧的文字稿和工具结果，再不够就把很早的对话合成"用户说过的话"，用户的要求一条不丢。

const blocksOf = (m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }]);
const textOf = (m) => blocksOf(m).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
/** 用户原话，不含界面加的系统备注 */
const saidOf = (m) => [...new Set(blocksOf(m).filter((b) => b.type === 'text').map((b) => b.text.replace(/^(?:\[系统备注[\s\S]*?\n\]\s*)+/, '').trim()))].filter(Boolean).join('\n');
const GAP = { type: 'text', text: '\n\n' }; // 底座会把几段文字直接连起来，不隔开两句话就粘成一句
const isUserTurn = (m) => m.role === 'user' && !blocksOf(m).some((b) => b.type === 'tool_result');

/** 粗略估算长度（token，模型计量文字的单位）：中文一字算 1，其他字符两个算 1，宁可估多 */
export function estimateTokens(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value) || '';
  const cjk = (s.match(/[⺀-鿿豈-﫿＀-￯]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) / 2);
}
const sizeOf = (messages) => messages.reduce((n, m) => n + 4 + estimateTokens(blocksOf(m)), 0);

/** 每个工具调用后面都要跟着它的结果；没有的补一条"没做完"，对不上号的旧结果去掉 */
export function repairToolPairs(messages) {
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const blocks = blocksOf(m);
    if (m.role === 'assistant') {
      if (!blocks.length) continue;
      out.push(m);
      const ids = blocks.filter((b) => b.type === 'tool_use').map((b) => b.id);
      if (!ids.length) continue;
      const next = messages[i + 1]?.role === 'user' ? blocksOf(messages[i + 1]) : [];
      const have = new Map(next.filter((b) => b.type === 'tool_result').map((b) => [b.tool_use_id, b]));
      const results = ids.map((id) => have.get(id) || { type: 'tool_result', tool_use_id: id, is_error: true, content: { ok: false, error: '应用中途退出，这一步没有做完。需要的话重新做' } });
      out.push({ role: 'user', content: results });
      const rest = next.filter((b) => b.type !== 'tool_result');
      if (rest.length) out.push({ ...messages[i + 1], content: rest });
      if (next.length) i++;
      continue;
    }
    const kept = blocks.filter((b) => b.type !== 'tool_result');
    // 上一句没得到回复就失败了：和这一句合成一条，连着两条用户消息有的模型服务不收
    if (kept.length && out.length && isUserTurn(out.at(-1))) {
      out[out.length - 1] = { ...m, content: [...blocksOf(out.at(-1)), GAP, ...kept] };
      continue;
    }
    if (kept.length) out.push(kept.length === blocks.length ? m : { ...m, content: kept });
  }
  return out;
}

const SOFT = 40_000;  // 超过这个长度开始收起旧内容
const HARD = 100_000; // 收起后仍超过，就把很早的对话合成要点
const RECENT_TURNS = 2;
const FOLDED = '（较早的文字稿内容已收起；要用时重新调用 read_transcript）';

/** 收起旧的工具结果。每份文字稿只留最近读的一次；from 之后的消息不动 */
function foldResults(messages, from) {
  const calls = new Map();
  for (const m of messages) for (const b of blocksOf(m)) if (b.type === 'tool_use') calls.set(b.id, b);
  const seen = new Set();
  const out = [...messages];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!blocksOf(messages[i]).some((b) => b.type === 'tool_result')) continue;
    out[i] = {
      ...messages[i],
      content: blocksOf(messages[i]).map((b) => {
        if (b.type !== 'tool_result') return b;
        const call = calls.get(b.tool_use_id);
        if (call?.name === 'read_transcript') {
          const { source_id: id = '*', start = '', end = '' } = call.input || {};
          const key = `${id}|${start}|${end}`;
          const stale = seen.has(key) || seen.has('*||');
          if (!b.is_error) seen.add(key);
          return stale ? { ...b, content: FOLDED } : b;
        }
        if (i >= from) return b;
        const s = typeof b.content === 'string' ? b.content : JSON.stringify(b.content) || '';
        return s.length > 600 ? { ...b, content: `${s.slice(0, 400)}…（较早的结果，后面省略）` } : b;
      }),
    };
  }
  return out;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, Math.ceil(n * 0.7))}…${s.slice(-Math.floor(n * 0.3))}` : s);

/** 很早的对话 → 一条要点：用户原话全部列出，后说的为准 */
function digest(messages, budget) {
  const said = messages.flatMap((m) => {
    // 之前合并过的、界面操作备注里的旧状态都不再重复
    const t = isUserTurn(m) ? saidOf(m) : '';
    return t ? [t] : [];
  });
  const lines = [];
  let used = 0;
  // 放得下就一字不删；放不下先缩很长的那几条
  const max = [Infinity, 2500, 800].find((n) => said.reduce((sum, t) => sum + estimateTokens(clip(t, n)), 0) <= budget) ?? 800;
  for (let i = said.length - 1; i >= 0; i--) {
    const line = clip(said[i], max);
    used += estimateTokens(line);
    if (used > budget) { lines.unshift(`（更早还有 ${i + 1} 条，太久远已省略）`); break; }
    lines.unshift(`${i + 1}. ${line}`);
  }
  // 拼在最近一轮用户消息前面：连着两条用户消息，有的模型服务不收
  return [{ type: 'text', text: `[对话太长，更早的部分只保留用户说过的话。这些要求仍然有效，互相矛盾时以后说的为准：\n${lines.join('\n')}\n当前有哪些素材、成片和动画项目请用 list_media 查看；文字稿要用时重新 read_transcript。]` }, GAP];
}

/** 整理成发给模型的消息。soft / hard 是长度上限 */
export function prepareMessages(messages, { soft = SOFT, hard = HARD } = {}) {
  const fixed = repairToolPairs(messages);
  if (sizeOf(fixed) <= soft) return fixed;
  const starts = fixed.flatMap((m, i) => (isUserTurn(m) ? [i] : []));
  const folded = foldResults(fixed, starts.at(-RECENT_TURNS) ?? 0);
  if (sizeOf(folded) <= hard) return folded;
  // 从最近一轮往回留，留到放不下为止；至少留下当前这一轮
  let from = starts.at(-1) ?? 0;
  for (let k = starts.length - 2; k >= 0 && sizeOf(folded.slice(starts[k])) <= hard * 0.6; k--) from = starts[k];
  const recent = folded.slice(from);
  // 用户说过的话优先：剩下多少地方都先给它；当前这一轮自己就很长时也留一半，不够的从工具记录里省
  const room = Math.max(hard * 0.5, hard - sizeOf(recent) - 300);
  const view = from > 0 ? [{ ...recent[0], content: [...digest(folded.slice(0, from), room), ...blocksOf(recent[0])] }, ...recent.slice(1)] : recent;
  if (sizeOf(view) <= hard) return view;
  const isBig = (b) => b.type === 'tool_result' && estimateTokens(b.content) > Math.min(2000, hard / 20);
  // 当前这一轮自己就太长（连着读了好几份长文字稿）：只完整保留最近几步
  const out = foldResults(view, Math.max(0, view.length - 4)).map((m, i, all) => (i >= all.length - 4 ? m : {
    ...m, content: blocksOf(m).map((b) => (isBig(b) ? { ...b, content: FOLDED } : b)),
  }));
  // 最近几步自己也放不下：每份平分剩下的地方，只给前面一部分
  const big = out.flatMap((m) => blocksOf(m).filter(isBig));
  const over = sizeOf(out) - hard;
  if (over <= 0) return out;
  const each = big.length ? Math.max(200, Math.floor((big.reduce((n, b) => n + estimateTokens(b.content), 0) - over) / big.length) - 60) : 0;
  const cut = out.map((m) => ({ ...m, content: blocksOf(m).map((b) => {
    if (!isBig(b)) return b;
    const s = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
    return estimateTokens(s) <= each ? b : { ...b, content: `${s.slice(0, each)}…（内容太长，后面没给全；用 read_transcript 的 start 从这里接着读）` };
  }) }));
  return dropSteps(cut, hard);
}

/** 还是放不下（一轮里做了很多步）：从最早的一步开始整步去掉，用户的话和最近两步不动 */
function dropSteps(messages, hard) {
  const out = [...messages];
  let dropped = 0;
  for (let i = 1; sizeOf(out) > hard && i < out.length - 4;) {
    if (isUserTurn(out[i])) { i++; continue; }
    const n = blocksOf(out[i]).some((b) => b.type === 'tool_use') ? 2 : 1; // 工具调用和它的结果一起去掉
    if (i + n > out.length - 4) break;
    out.splice(i, n);
    dropped++;
  }
  if (!dropped) return messages;
  const at = out.findIndex(isUserTurn);
  if (at >= 0) out[at] = { ...out[at], content: [...blocksOf(out[at]), GAP, { type: 'text', text: `[这一轮较早的 ${dropped} 步操作记录太长已省略，它们都已经做过了，不要重做；当前有哪些成片用 list_media 查看]` }] };
  return out;
}
