// 测试用的假口播：手写一段，或随机拼一段（每个词都知道该不该删）
/** "词 词，(0.8)词" → 词表：空格分词，括号是停顿秒数 */
export function say(text) {
  const words = [];
  let t = 0.3;
  for (const [, gap, w] of text.matchAll(/\(([\d.]+)\)|([^\s()]+)/g)) {
    if (gap) { t += Number(gap); continue; }
    const d = [...w].length * 0.18;
    words.push({ w, s: +t.toFixed(2), e: +(t + d).toFixed(2) });
    t += d + 0.02;
  }
  return { words, duration: +(t + 0.5).toFixed(2) };
}

export function seeded(seed) { let x = seed; return (n) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor((x / 2147483648) * n); }; }
const PLACES = ['北京', '南京', '天津', '苏州', '杭州'];
const NUMS = ['三', '四', '五', '六', '八'];
/** 拼一段话：[词…] 里 !开头的是该删的废话，其余都是正常内容 */
export function compose(rnd) {
  const pick = (list) => list[rnd(list.length)];
  const two = (list) => { const a = pick(list); let b = a; while (b === a) b = pick(list); return [a, b]; };
  const gap = () => `(${pick(['0.35', '0.5', '0.7', '1.1'])})`;
  const end = () => pick(['，', '。']);
  const [p1, p2] = two(PLACES); const [n1, n2] = two(NUMS);
  const kinds = [
    () => `${pick(['那个', '这个'])} ${pick(['方案', '时候', '地方'])} 我们 去年 试过。`,
    () => '这里 就是 我 家。',
    () => `最 难 的 就是 ${pick(['发酵', '选题'])}。`,
    () => `先 洗菜，${gap()} 然后 切 ${n1} 刀。`,
    () => `你 要 ${pick(['哪个？', '哪个，'])}${gap()} ${pick(['这个。', '那个，'])}${gap()} 便宜 一点。`,
    () => `我 说错了 ${pick(['吗？', '吗，'])}${gap()} ${pick(['不是，', '不对，', '没有，'])}${gap()} 我 说 的 是 ${p1}。`,
    () => `你 同意 ${pick(['吗？', '吗，'])}${gap()} 嗯，${gap()} 可以 试试。`,
    () => `有人 ${pick(['说', '觉得', '以为'])} 是 去 ${p1}，${gap()} ${pick(['不是，', '不对，'])}${gap()} 是 去 ${p2}。`,
    () => `今天 下午 去 ${p1}${end()}${gap()} 今天 下午 去 ${p2}。`,
    () => `第一 排 有 ${n1} 个${end()}${gap()} 第二 排 有 ${n2} 个。`,
    () => `我 不 喜欢 ${p1}${end()}${gap()} 我 喜欢 ${p1}。`,
    () => `这 件 事 很 重要，${gap()} 真的 很 重要。`,
    () => `加油 加油，${gap()} 加油 加油。`,
    () => `他 是 ${p1} 人？${gap()} 他 是 ${p1} 人。`,
    () => `!那个，(0.5) 天气 不错。`,
    () => `我 想 !嗯，(0.3) 再 等等。`,
    () => `会议 定 在 !${n1}点，(0.6) !说错了，(0.5) ${n2}点 开始。`,
    () => `!车票 是 去 ${p1} 的，(0.6) !呃 !不对，(0.5) 车票 是 去 ${p2} 的。`.replace(/^!车票 是 去 (\S+) 的，/, '!车票 !是 !去 !$1 !的，'),
    () => `!我们 !一共 !去了，(0.8) 我们 一共 去了 ${n1} 次。`,
    () => `!钥匙 !我 !交给 !${p1} !同事，${gap()} ${pick(['!哎 !串了，', '!这段 !重新来，', '!哎 !念反了，', '!刚才 !那句 !再录 !一遍，', '!哎 !我 !这 !脑子，(0.2) !重来，'])}${gap()} 钥匙 我 交给 ${p2} 同事。`,
    () => `!面团 !歇 !${n1} !分钟 !再 !擀。${gap()} !这句 !再录 !一遍。${gap()} 面团 歇 ${n1} 分钟 再 擀。`,
    () => `我 东西 多。 !就是说， ${pick(['!那个，', '!呃，'])}(0.6) 搬 了 ${n1} 趟。`,
    () => `车子 停在 ${p1} 南门，${gap()} ${pick(['那边 很 堵，', '真 远，', '人 多。'])}${gap()} 车子 停在 ${p2} 东门。`,
    () => `他 喊 我 再来 一遍，${gap()} 我 又 弹了 ${n1} 次。`,
    () => `你 走错了，${gap()} 回来 重走 一遍！`,
    () => `集合 是 ${n1}点，${gap()} ${pick(['不是 ', '而 不是 '])}${n2}点${end()}${gap()} 别 记混。`,
    () => `这家 去 ${p1} 近，${gap()} 再说，(0.3) 这家 也 便宜。`,
  ];
  const parts = Array.from({ length: 6 }, () => pick(kinds)());
  const { words, duration } = say(parts.join('(0.9)'));
  const junk = new Set(words.flatMap((w, i) => (w.w.startsWith('!') ? [i] : [])));
  return { words: words.map((w) => ({ ...w, w: w.w.replace(/^!/, '') })), duration, junk };
}
