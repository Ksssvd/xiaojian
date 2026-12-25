// 正在干的这一轮活：用户点「停止」时，凭这里的信号让 ffmpeg、模型请求、配音、逐帧渲染一起停下。
// 同一时间只有一件活（和 session.busy 同进退）；转写、量音量是后台常驻的，不归这里管。
import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage();
let current = null;

export const STOP_MSG = '用户点了停止，这一步没有做完';

export function stoppedError() {
  return Object.assign(new Error(STOP_MSG), { stopped: true, fatal: true });
}

/** 开始一轮活。guest：是不是演示链接访客发起的 */
export function beginTask({ guest = false } = {}) {
  current = { ctrl: new AbortController(), guest };
  return current;
}
export function endTask() {
  current = null;
}
export const currentTask = () => current;

/** 停下当前这轮活；没有在干活返回 false */
export function stopTask() {
  if (!current) return false;
  if (!current.ctrl.signal.aborted) current.ctrl.abort(stoppedError());
  return true;
}

/** 让 fn 里启动的所有子步骤都听当前这轮活的停止信号 */
export function runInTask(fn, task = current) {
  return task ? scope.run(task, fn) : fn();
}
/** 让 fn 不受停止影响（量音量这类结果要长期复用的活，半路停掉会存下一个错误结果） */
export function outsideTask(fn) {
  return scope.exit(fn);
}

/** 当前代码所在的这轮活的停止信号；不在任何一轮里时是 undefined */
export const taskSignal = () => scope.getStore()?.ctrl.signal;

/** 把调用方自带的信号和「停止」合在一起 */
export function withTaskSignal(signal) {
  const own = taskSignal();
  if (!own || signal === own) return signal;
  return signal ? AbortSignal.any([signal, own]) : own;
}

export function throwIfStopped(signal = taskSignal()) {
  if (signal?.aborted) throw signal.reason?.stopped ? signal.reason : stoppedError();
}

/** 等一个停不下来的步骤：用户点停止就不等了，那个步骤自己在后台收尾 */
export function untilStopped(promise, signal = taskSignal()) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason?.stopped ? signal.reason : stoppedError());
    if (signal.aborted) { promise.catch(() => {}); return stop(); }
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** 可以被「停止」打断的等待 */
export function sleep(ms, signal = taskSignal()) {
  let timer;
  return untilStopped(new Promise((r) => { timer = setTimeout(r, ms); }), signal).finally(() => clearTimeout(timer));
}
