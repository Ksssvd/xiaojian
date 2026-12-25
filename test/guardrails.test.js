// 可执行门禁测试：把开发规范里能机械化检查的底线固化为代码断言，随 npm test 自动执行
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

// 下载压缩包的人没有 Git 记录，这项查不了，跳过
const inGit = fs.existsSync(path.join(ROOT, '.git'));
test('门禁 1：仓库里无真实密钥、无本机隐私路径，且 .env 已被忽略未入库', { skip: !inGit }, () => {
  const gitignore = read('.gitignore');
  assert.match(gitignore, /^\.env$/m, '.gitignore 必须忽略 .env');

  const trackedEnv = execFileSync('git', ['ls-files', '.env'], { cwd: ROOT, encoding: 'utf-8' }).trim();
  assert.equal(trackedEnv, '', '.env 不得进入 Git 仓库');

  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf-8' })
    .split('\n')
    .filter(Boolean)
    .filter((f) => !f.startsWith('test/') && f !== 'package-lock.json' && !/\.(mp4|png|jpe?g|webp|dmg|ico)$/i.test(f));

  const secretRe = /\b(sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/;
  const personalPathRe = /\/Users\/[a-z][\w.-]*\//i;

  const hits = [];
  for (const rel of tracked) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf-8');
    if (secretRe.test(text)) hits.push(`疑似密钥: ${rel}`);
    if (personalPathRe.test(text)) hits.push(`本机个人路径: ${rel}`);
  }
  assert.deepEqual(hits, [], `发现违规内容：\n${hits.join('\n')}`);
});

test('门禁 2：安装包不打包敏感目录，且版本号在程序与文档里保持一致，网站指向最新版', () => {
  const pkg = JSON.parse(read('package.json'));
  const files = pkg.build?.files || [];
  assert.ok(!files.includes('.env') && !files.includes('workspace/**') && !files.includes('site/**'), '打包清单不得包含敏感或网站目录');
  assert.ok(files.includes('!share-demo.sh') && files.includes('!eval/**'), '打包清单应排除演示脚本与评测目录');

  const ver = pkg.version;
  assert.match(ver, /^\d+\.\d+\.\d+$/, '版本号应符合语义化格式');
  // 网站不写版本号，下载一律指向最新版；写死版本号反而会过期
  const site = read('site/index.html');
  assert.ok(site.includes('https://github.com/Ksssvd/xiaojian/releases/latest'), '网站下载按钮应指向最新版');
  assert.ok(!/\.dmg|v\d+\.\d+\.\d+/.test(site), '网站不应写死版本号或安装包文件名');
  assert.ok(read('docs/安装说明.md').includes(`Xiaojian-${ver}-arm64.dmg`), `安装说明未同步为 ${ver}`);
});

test('门禁 3：敏感接口必须经过 localOnly 鉴权，且错误响应统一走 sendError', () => {
  const src = read('server/index.js');
  for (const [method, route] of [
    ['get', '/api/settings'],
    ['post', '/api/settings'],
    ['post', '/api/settings/check'],
    ['post', '/api/import'],
    ['get', '/api/media/:id'],
    ['post', '/api/export'],
    ['post', '/api/reset'],
  ]) {
    const re = new RegExp(`app\\.${method}\\('${route.replace(/\//g, '\\/')}',\\s*localOnly\\b`);
    assert.match(src, re, `敏感接口 ${method.toUpperCase()} ${route} 必须挂 localOnly 中间件`);
  }
  // 文字稿接口对访客开放上传素材，但必须经过 sourceFor（拦截本机导入的素材）
  for (const m of src.matchAll(/app\.\w+\('\/api\/edits\/[^\n]*\n(?:[^\n]*\n){0,4}/g)) assert.match(m[0], /sourceFor\(req\)/);
  // 禁止在 sendError 之外直接 res.status(4xx/5xx).json(...) 绕过统一错误格式
  const rawErrorRes = src.match(/res\.status\(\s*[45]\d\d\s*\)\.json\(/g) || [];
  assert.deepEqual(rawErrorRes, [], '错误响应必须统一通过 sendError 返回 {"error":{"code","message"}}');
});

test('门禁 4：百炼模型默认关思考，且质检模块不调用收费看图模型', async () => {
  const { extraBodyFor } = await import('../server/providerOptions.js');
  assert.deepEqual(extraBodyFor('bailian:deepseek-v4.1-flash', {}), { enable_thinking: false });
  assert.match(read('server/explainer/llm.js'), /enable_thinking\s*=\s*false/, 'explainer/llm.js 必须默认关闭百炼思考');
  assert.doesNotMatch(read('server/explainer/qa.js'), /qwen3-vl|VL_MODEL/i, 'qa.js 不得调用冗余收费看图模型');
});
