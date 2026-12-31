// 已经花掉的钱单独记在项目文件夹的 cost.json 里：改动失败、点停止、退回上一版时，项目内容会退回去，花掉的钱不会。
import fs from 'node:fs';
import path from 'node:path';

const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } };
const unsaved = new Map(); // 项目文件夹 → 还没写进硬盘的费用
const ledger = (dir) => path.join(dir, 'cost.json');
/** 还没有这份记录的旧项目，从项目文件里已有的费用接着记 */
export const spent = (dir, p) => ({ llm: 0, tts: 0, ...(unsaved.get(dir) || read(ledger(dir)) || read(path.join(dir, 'project.json'))?.cost || p.cost) });

/** 花了钱却存不进硬盘：换成大白话，并且不许自动重试（再试就是再花一次钱） */
export function diskError(err) {
  const why = err.code === 'ENOSPC' || err.code === 'EDQUOT' ? '硬盘空间不够了，腾出空间后再试' : '小剪的数据文件夹写不进去，请检查硬盘空间和文件夹权限后再试';
  return Object.assign(new Error(`刚生成的内容没存下来：${why}`), { fatal: true });
}

/** 先记在内存里再写硬盘，写不进去也不会忘 */
function write(dir, cost) {
  unsaved.set(dir, cost);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${ledger(dir)}.tmp`, JSON.stringify(cost));
    fs.renameSync(`${ledger(dir)}.tmp`, ledger(dir));
  } catch (err) { throw diskError(err); }
  unsaved.delete(dir);
}

/** 每次花钱之前调用：补记以前没写进去的；还是写不进去就报错，先不花新的钱 */
export function settle() {
  for (const [dir, cost] of [...unsaved]) write(dir, cost);
}

/** 花了一笔就马上记 */
export function addCost(dir, p, kind, yuan) {
  if (!yuan) return;
  const cost = spent(dir, p);
  cost[kind] = Math.round(((cost[kind] || 0) + yuan) * 1e6) / 1e6;
  p.cost = cost;
  write(dir, cost);
}

/** 写项目时，费用一律以这份记录为准（读的时候用 spent，不写盘）。没写进去的留在内存里，不耽误项目退回 */
export function syncCost(dir, p) {
  p.cost = spent(dir, p);
  if (unsaved.has(dir) || !fs.existsSync(ledger(dir))) try { write(dir, p.cost); } catch { /* 下次花钱前再补记 */ }
}
