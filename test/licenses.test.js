// 分发时要带上依赖的版权和许可声明：依赖换了版本、多了新的，这里会提醒补
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const LICENSE = /^(licen[cs]e|copying|notice)/i;

test('每个随应用分发的依赖都有许可原文：自己带的，或放在 licenses/依赖 里、版本对得上', () => {
  const kept = new Set(fs.readdirSync(path.join(ROOT, 'licenses/依赖')));
  const missing = [];
  for (const [dir, p] of Object.entries(read('package-lock.json').packages)) {
    if (!dir || p.dev || !fs.existsSync(path.join(ROOT, dir))) continue; // 别的系统才装的可选依赖不在包里
    const file = `${dir.split('node_modules/').at(-1).replace('/', '+')}@${p.version}.txt`;
    if (!kept.delete(file) && !fs.readdirSync(path.join(ROOT, dir)).some((f) => LICENSE.test(f))) missing.push(file);
  }
  assert.deepEqual(missing, []);
  assert.deepEqual([...kept], [], '依赖已经换了版本或不再使用');
});

test('画图组件换了版本，要重新整理它内置组件的声明；打包规则不能把许可文件排除掉', () => {
  assert.ok(fs.readFileSync(path.join(ROOT, 'licenses/canvas内置组件.txt'), 'utf8').includes(`@napi-rs/canvas ${read('node_modules/@napi-rs/canvas/package.json').version} `));
  const { files, extraResources } = read('package.json').build;
  for (const f of ['LICENSE.md', 'license.md', 'LICENCE.md', 'NOTICE.md']) assert.ok(!files.filter((p) => p.startsWith('!')).some((p) => path.matchesGlob(`node_modules/x/${f}`, p.slice(1))), f);
  assert.ok(files.some((p) => p.startsWith('!') && path.matchesGlob('node_modules/x/README.md', p.slice(1))));
  assert.ok(extraResources.some((r) => r.to === 'licenses/electron'));
});
