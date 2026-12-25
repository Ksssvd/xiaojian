// 打对外发布的安装包：苹果签名 + 公证，用户双击就能打开，不用去系统设置里放行。
// 用法：node scripts/release-mac.mjs  → dist/Xiaojian-<版本>-arm64.dmg
// 签名用 Xcode 里登录的开发者账号（云端证书），不需要在这里填密码。
// 前提：Xcode → 设置 → 账号 里登录着付费开发者账号，且钥匙串里有同一团队的 Apple Development 证书。
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const ROOT = path.join(import.meta.dirname, '..');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
const TEAM = process.env.APPLE_TEAM_ID;
if (!TEAM) throw new Error('请先在 .env 里填 APPLE_TEAM_ID（苹果开发者账号的团队编号）');
const OUT = path.join(ROOT, 'dist', 'release');
const { version, build } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const exec = promisify(execFile);
const run = async (cmd, ...args) => {
  try {
    return (await exec(cmd, args, { cwd: ROOT, maxBuffer: 1 << 28 })).stdout;
  } catch (err) {
    throw new Error(`${path.basename(cmd)} 失败：\n${`${err.stdout}\n${err.stderr}`.trim().split('\n').slice(-25).join('\n')}`);
  }
};
const step = (text) => console.log(`${new Date().toLocaleTimeString()} ${text}`);
const plist = (file, data) => {
  fs.writeFileSync(file, JSON.stringify(data));
  execFileSync('plutil', ['-convert', 'xml1', file]);
};

/** 本机同一团队的开发证书，只用来先签一遍（带上权限声明），正式签名由 Xcode 换掉 */
function devIdentity() {
  const ids = new Set(execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }).match(/\b[0-9A-F]{40}\b/g));
  const all = execFileSync('security', ['find-certificate', '-a', '-Z', '-p', '-c', 'Apple Development'], { encoding: 'utf8' });
  for (const [, sha, pem] of all.matchAll(/SHA-1 hash: (\w+)[\s\S]*?(-----BEGIN[\s\S]*?END CERTIFICATE-----)/g)) {
    if (ids.has(sha) && execFileSync('openssl', ['x509', '-noout', '-subject'], { input: pem, encoding: 'utf8' }).includes(TEAM)) return sha;
  }
  throw new Error(`钥匙串里没有团队 ${TEAM} 的 Apple Development 证书`);
}

const isMachO = (file) => {
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(4);
  fs.readSync(fd, b, 0, 4, 0);
  fs.closeSync(fd);
  return ['cffaedfe', 'cafebabe'].includes(b.toString('hex'));
};
const machOs = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).filter(isMachO);

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

step('打包');
await run('npx', 'electron-builder', '--mac', 'dir', '--arm64', `-c.directories.output=${OUT}/app`);
const app = path.join(OUT, 'app', 'mac-arm64', `${build.productName}.app`);

step('本机签名');
const id = devIdentity();
const ent = path.join(ROOT, 'build', 'entitlements.mac.plist');
const sign = (target) => run('codesign', '--force', '--timestamp=none', '--options', 'runtime', '--entitlements', ent, '--sign', id, target);
// 从里到外：先签散落的程序和库，再签框架和辅助应用，最后签整个应用
for (const f of machOs(app)) await sign(f);
const frameworks = path.join(app, 'Contents', 'Frameworks');
for (const n of fs.readdirSync(frameworks)) await sign(path.join(frameworks, n));
await sign(app);

step('换成正式签名并交苹果公证（通常几分钟）');
const archive = path.join(OUT, 'xiaojian.xcarchive');
fs.mkdirSync(path.join(archive, 'Products', 'Applications'), { recursive: true });
await run('ditto', app, path.join(archive, 'Products', 'Applications', path.basename(app)));
plist(path.join(archive, 'Info.plist'), {
  ApplicationProperties: {
    ApplicationPath: `Applications/${path.basename(app)}`, Architectures: ['arm64'], CFBundleIdentifier: build.appId,
    CFBundleShortVersionString: version, CFBundleVersion: version, SigningIdentity: 'Apple Development', Team: TEAM,
  },
  ArchiveVersion: 2, Name: 'Xiaojian', SchemeName: 'Xiaojian',
});
execFileSync('plutil', ['-insert', 'CreationDate', '-date', new Date().toISOString().replace(/\.\d+/, ''), path.join(archive, 'Info.plist')]);
const options = path.join(OUT, 'export.plist');
plist(options, { method: 'developer-id', signingStyle: 'automatic', teamID: TEAM, destination: 'upload' });
await run('xcodebuild', '-exportArchive', '-archivePath', archive, '-exportOptionsPlist', options, '-exportPath', `${OUT}/upload`, '-allowProvisioningUpdates');

const done = path.join(OUT, 'notarized');
for (const end = Date.now() + 60 * 60_000; ; await new Promise((r) => { setTimeout(r, 20_000); })) {
  const err = await run('xcodebuild', '-exportNotarizedApp', '-archivePath', archive, '-exportPath', done).then(() => null, (e) => e);
  if (!err) break;
  if (Date.now() > end || /rejected|invalid/i.test(err.message)) throw err;
}

step('检查');
const final = path.join(done, path.basename(app));
await run('codesign', '--verify', '--deep', '--strict', final);
await run('xcrun', 'stapler', 'validate', final);
for (const f of machOs(final)) {
  const info = execFileSync('/bin/sh', ['-c', 'codesign -dvv "$1" 2>&1', 'sh', f], { encoding: 'utf8' });
  if (!info.includes('Authority=Developer ID Application') || !info.includes(`TeamIdentifier=${TEAM}`)) throw new Error(`没换成正式签名：${f}`);
}
await run('spctl', '--assess', '--type', 'execute', final);

step('做安装包');
await run('npx', 'electron-builder', '--mac', 'dmg', '--arm64', '--prepackaged', final, `-c.directories.output=${OUT}/dmg`);
const dmg = path.join(ROOT, 'dist', `Xiaojian-${version}-arm64.dmg`);
fs.copyFileSync(path.join(OUT, 'dmg', path.basename(dmg)), dmg);
step(`好了：${dmg}`);
