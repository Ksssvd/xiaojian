// 打对外发布的安装包：苹果签名 + 公证，用户双击就能打开，不用去系统设置里放行。
// 用法：node scripts/release-mac.mjs  → dist/Xiaojian-<版本>-arm64.dmg
// 签名用 Xcode 里登录的开发者账号（云端证书），公证用钥匙串里存好的专用密码，都不需要在这里填密码。
// 前提：Xcode → 设置 → 账号 里登录着付费开发者账号，钥匙串里有同一团队的 Apple Development 证书，
// 并用 xcrun notarytool store-credentials <名称> 存过公证专用密码。
// 屏幕锁着时读不到钥匙串：签名会失败，还可能把 Xcode 里的账号弄丢；公证的上传开头和查结果会停下等解锁。
// 所以最好全程别锁屏。
// .env 里填 APPLE_TEAM_ID；APPLE_NOTARY_PROFILE 填上面存密码时起的名称；再填 APPLE_DEVELOPER_ID_SHA1（正式证书的 SHA-1 指纹）就只认那一张，换成别的证书会停下。
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const ROOT = path.join(import.meta.dirname, '..');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
const TEAM = process.env.APPLE_TEAM_ID;
if (!TEAM) throw new Error('请先在 .env 里填 APPLE_TEAM_ID（苹果开发者账号的团队编号）');
const PROFILE = process.env.APPLE_NOTARY_PROFILE;
if (!PROFILE) throw new Error('请先在 .env 里填 APPLE_NOTARY_PROFILE（notarytool store-credentials 时起的名称）');
const CERT = (process.env.APPLE_DEVELOPER_ID_SHA1 || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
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
const locked = () => /ScreenIsLocked<\/key>\s*<true/.test(execFileSync('ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8' }));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const unlocked = async () => { if (locked()) step('屏幕锁着，等解锁'); while (locked()) await sleep(5000); };
const step = (text) => console.log(`${new Date().toLocaleTimeString()} ${text}`);
const plist = (file, data) => {
  fs.writeFileSync(file, JSON.stringify(data));
  execFileSync('plutil', ['-convert', 'xml1', file]);
};

/** 本机同一团队的开发证书，只用来先签一遍（带上权限声明），正式签名由 Xcode 换掉。已吊销、过期的不用：它们照样列在 -v 的结果里，只是行尾带着 CSSMERR_… */
function devIdentity() {
  const ids = new Set(execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
    .split('\n').filter((l) => !l.includes('CSSMERR')).flatMap((l) => l.match(/\b[0-9A-F]{40}\b/g) || []));
  const all = execFileSync('security', ['find-certificate', '-a', '-Z', '-p', '-c', 'Apple Development'], { encoding: 'utf8' });
  for (const [, sha, pem] of all.matchAll(/SHA-1 hash: (\w+)[\s\S]*?(-----BEGIN[\s\S]*?END CERTIFICATE-----)/g)) {
    if (ids.has(sha) && execFileSync('openssl', ['x509', '-noout', '-subject'], { input: pem, encoding: 'utf8' }).includes(TEAM)) return sha;
  }
  throw new Error(`钥匙串里没有团队 ${TEAM} 的可用 Apple Development 证书（已吊销的不算）`);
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

step('换成正式签名');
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
plist(options, { method: 'developer-id', signingStyle: 'automatic', teamID: TEAM, destination: 'export' });
const signed = path.join(OUT, 'signed');
await unlocked();
await run('xcodebuild', '-exportArchive', '-archivePath', archive, '-exportOptionsPlist', options, '-exportPath', signed);
const final = path.join(signed, path.basename(app));
await run('codesign', '--verify', '--deep', '--strict', final);
for (const f of machOs(final)) {
  const info = execFileSync('/bin/sh', ['-c', 'codesign -dvv "$1" 2>&1', 'sh', f], { encoding: 'utf8' });
  if (!info.includes('Authority=Developer ID Application') || !info.includes(`TeamIdentifier=${TEAM}`)) throw new Error(`没换成正式签名：${f}`);
}
await run('codesign', '-d', `--extract-certificates=${OUT}/cert`, final);
const sha = createHash('sha1').update(fs.readFileSync(`${OUT}/cert0`)).digest('hex').toUpperCase();
if (CERT && sha !== CERT) throw new Error(`正式签名用的是另一张证书：${sha}`);
step(`正式证书：${sha}`);

const notarytool = (...args) => run('xcrun', 'notarytool', ...args, '--keychain-profile', PROFILE);
/** 等苹果给结果，最多 minutes 分钟（锁屏的时间不算）。通过返回 true，没通过报错，到时还没结果返回 false。查询偶尔会失败，接着查。 */
async function accepted(id, minutes) {
  for (let left = minutes * 3; left > 0; left--) {
    await unlocked();
    const { status } = JSON.parse(await notarytool('info', id, '--output-format', 'json').catch(() => '{}'));
    if (status === 'Accepted') return true;
    if (status === 'Invalid' || status === 'Rejected') throw new Error(`公证没通过：\n${await notarytool('log', id)}`);
    await sleep(20_000);
  }
  return false;
}
/** 交苹果公证并把票据附在 target 上，最多传 3 次。notarytool 会在传完后自己崩溃，所以失败了先查这次的状态，苹果已收下就不重传。上传时不让 Mac 睡眠。 */
async function notarize(file, target) {
  for (let n = 1; ; n++) {
    await unlocked();
    step(`上传公证 ${path.basename(file)}（第 ${n} 次）`);
    const since = Date.now() - 60_000;
    // 默认的加速通道传大文件时，notarytool 遇到断线会崩溃（Bus error），改走普通通道
    const text = await exec('caffeinate', ['-is', 'xcrun', 'notarytool', 'submit', file, '--no-progress', '--no-s3-acceleration', '--keychain-profile', PROFILE])
      .then((r) => r.stdout, (e) => `${e.stdout}\n${e.stderr}\n${e.signal || e.code}`);
    const sent = text.includes('Successfully uploaded');
    step(sent ? '传完了，等苹果结果' : `上传中断：${text.trim().split('\n').slice(-3).join(' ')}`);
    let id = text.match(/id: ([0-9a-f-]{36})/)?.[1];
    if (!id) { // 崩溃时编号来不及打印，从记录里找
      await unlocked();
      const { history = [] } = JSON.parse(await notarytool('history', '--output-format', 'json').catch(() => '{}'));
      id = history.find((h) => h.name === path.basename(file) && Date.parse(h.createdDate) > since)?.id;
    }
    if (id && await accepted(id, sent ? 180 : 5)) break;
    if (sent) throw new Error(`苹果还没给结果，过会儿查：${id}`);
    if (n === 3) throw new Error(`上传 3 次都失败：\n${text.trim()}`);
  }
  for (let n = 1; ; n++) { // 票据有时晚几秒才能取到
    const err = await run('xcrun', 'stapler', 'staple', target).then(() => null, (e) => e);
    if (!err) break;
    if (n === 10) throw err;
    await sleep(15_000);
  }
  await run('xcrun', 'stapler', 'validate', target);
}

// 先把应用压成映像送去公证，票据附在应用上；再用它做安装包，安装包也公证一次
const pack = path.join(OUT, 'xiaojian-app.dmg');
await run('hdiutil', 'create', '-volname', build.productName, '-srcfolder', signed, '-format', 'ULMO', '-ov', pack);
await notarize(pack, final);
await run('spctl', '--assess', '--type', 'execute', final);

step('做安装包');
await run('npx', 'electron-builder', '--mac', 'dmg', '--arm64', '--prepackaged', final, `-c.directories.output=${OUT}/dmg`);
const dmg = path.join(ROOT, 'dist', `Xiaojian-${version}-arm64.dmg`);
fs.rmSync(dmg, { force: true });
await run('hdiutil', 'convert', path.join(OUT, 'dmg', path.basename(dmg)), '-format', 'ULMO', '-o', dmg); // 内容不变，压得更紧，能小四分之一
await notarize(dmg, dmg);
step(`好了：${dmg}`);
