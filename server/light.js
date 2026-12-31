// 演示链接的线路很慢（cpolar 免费版 1 Mbps）：访客在线看小画面版，下载给原画质。
// 访客能随便发请求，所以排队、耗时、占的硬盘都有上限；超了就给原片，不报错。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { takeRoom } from './guestDisk.js';
import { lightVideo } from './media.js';
import { WORKSPACE } from './state.js';
import { runInTask } from './task.js';

const DIR = path.join(WORKSPACE, 'cache', 'light');
const MB = 1024 ** 2;
/** queue：正在做的加排队的最多几个；ms：一个最多做多久；grace：看的人都走了再等多久才停（浏览器常会断开重连）；each / total：一份、全部加起来最多多大 */
export const LIGHT = { queue: 4, ms: 120_000, grace: 10_000, each: 200 * MB, total: 600 * MB };
const FORGET = 10 * 60_000; // 做不成的，过这么久才再试

const jobs = new Map(); // key -> { promise, ctrl }
const users = new Map(); // key -> 有几个请求在等它、读它
const failed = new Map(); // key -> 什么时候没做成
let queue = Promise.resolve();

/** 按文件本身认，不按名字认：Mac 上大小写、编码写法不同的名字是同一个文件 */
function keyOf(file) {
  const st = fs.statSync(file, { bigint: true });
  if (!st.isFile()) throw new Error('不是文件');
  return crypto.createHash('sha1').update([st.dev, st.ino, st.size, st.mtimeNs].join('|')).digest('hex');
}

/** 删最久没用的，直到不超过 limit；正在看的不删。腾不出来返回 false */
function trim(limit) {
  const files = fs.readdirSync(DIR).map((f) => { const file = path.join(DIR, f); const st = fs.statSync(file); return { file, size: st.size, used: st.mtimeMs }; }).sort((a, b) => a.used - b.used);
  let sum = files.reduce((n, f) => n + f.size, 0);
  for (const f of files) {
    if (sum <= limit) break;
    if (users.has(path.basename(f.file, '.mp4'))) continue;
    fs.rmSync(f.file, { force: true });
    sum -= f.size;
  }
  return sum <= limit;
}

async function build(file, key, out, ctrl) {
  fs.mkdirSync(DIR, { recursive: true });
  if (!trim(LIGHT.total - LIGHT.each)) throw new Error('缓存满了，都有人在看'); // 先腾出一份的位置，做的时候也不会超
  const release = takeRoom(LIGHT.each);
  if (!release) throw new Error('剩余空间不够');
  const tmp = `${out}.tmp`;
  const timer = setTimeout(() => ctrl.abort(), LIGHT.ms);
  try {
    await runInTask(() => lightVideo(file, tmp, LIGHT.each), { ctrl });
    if (fs.statSync(tmp).size > LIGHT.each * 0.9) throw new Error('太大了'); // 到上限就被截断了，不完整
    fs.renameSync(tmp, out);
  } catch (err) {
    if (users.has(key)) failed.set(key, Date.now()); // 人走了才停的不算没做成
    throw err;
  } finally {
    clearTimeout(timer);
    release(); // 先还空间额度：下面删文件万一报错，也不会一直占着
    fs.rmSync(tmp, { force: true });
  }
}

/** 记下这个请求在用它，到请求结束为止。没人用了，过一会儿还没人来就停下正在做的 */
function use(key, res) {
  users.set(key, (users.get(key) || 0) + 1);
  res.once('close', () => {
    const left = users.get(key) - 1;
    if (left) return users.set(key, left);
    users.delete(key);
    const job = jobs.get(key);
    if (job) setTimeout(() => {
      if (users.has(key) || jobs.get(key) !== job) return;
      jobs.delete(key); // 停下的这会儿又有人来，就重新排
      job.ctrl.abort();
    }, LIGHT.grace);
  });
}

/**
 * 小画面版的路径，没有就先做一份。同一个文件只做一次，一个一个来，不抢电脑性能。
 * 做不了、排不上就抛错，由调用方给原片。res：要看它的那个请求，结束前这一份不会被清掉
 */
export async function lightCopy(file, res) {
  if (res.destroyed) throw new Error('要看的人已经走了');
  const key = keyOf(file);
  const out = path.join(DIR, `${key}.mp4`);
  use(key, res);
  if (fs.existsSync(out)) {
    const now = new Date();
    fs.utimesSync(out, now, now); // 记下刚用过
    return out;
  }
  for (const [k, at] of failed) if (Date.now() - at > FORGET) failed.delete(k);
  if (failed.has(key)) throw new Error('刚才没做成');
  let job = jobs.get(key);
  if (!job) {
    if (jobs.size >= LIGHT.queue) throw new Error('排队的太多了');
    job = { ctrl: new AbortController() };
    job.promise = queue.then(async () => {
      if (!users.has(key)) throw new Error('要看的人已经走了');
      await build(file, key, out, job.ctrl);
      return out;
    }).finally(() => { if (jobs.get(key) === job) jobs.delete(key); });
    jobs.set(key, job);
    queue = job.promise.catch(() => {});
  }
  return job.promise;
}
