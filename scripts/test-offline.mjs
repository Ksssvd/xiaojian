// 自动测试一律不联网：谁往外连就当场拦下，并让那个测试文件算失败。
// npm test 会先加载它；测试结果不该靠网络好坏，也不该花钱
import net from 'node:net';

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0|::)$/i;
const tried = [];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const opt = first && typeof first === 'object' ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  if (opt.path || !opt.host || LOCAL.test(opt.host)) return connect.apply(this, args);
  tried.push(`${opt.host}:${opt.port}`);
  process.nextTick(() => this.destroy(Object.assign(new Error(`测试里不能联网：${opt.host}`), { code: 'ENOTFOUND' })));
  return this;
};
process.on('exit', () => {
  if (!tried.length) return;
  console.error(`这个测试想联网：${[...new Set(tried)].join('、')}`);
  process.exitCode = 1;
});
