// 下载随应用打包的 ffmpeg / ffprobe（npm install 时自动运行）。
// 固定版本并核对校验码。只用 GPL 版：带 --enable-nonfree 的版本不能随安装包分发给别人。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1';
const VERSION = '9.1';
const ZIP_SHA256 = {
  ffmpeg: '1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1',
  ffprobe: '6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd',
};
const DIR = path.join(import.meta.dirname, '..', 'vendor', 'ffmpeg');
const STAMP = path.join(DIR, 'version.json');

async function fetchTool(name, tmp) {
  const res = await fetch(`${BASE}/${name}.zip`, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`下载 ${name} 失败：HTTP ${res.status}`);
  const zip = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(zip).digest('hex');
  if (got !== ZIP_SHA256[name]) throw new Error(`${name} 校验码不对，已停止：${got}`);
  const file = path.join(tmp, `${name}.zip`);
  fs.writeFileSync(file, zip);
  execFileSync('/usr/bin/unzip', ['-oq', file, name, '-d', tmp]);
  const bin = path.join(tmp, name);
  fs.chmodSync(bin, 0o755);
  const license = execFileSync(bin, ['-hide_banner', '-L'], { encoding: 'utf8' });
  if (/nonfree|not legally redistributable/i.test(license)) throw new Error(`${name} 声明了不可再分发，不能打进安装包`);
  return bin;
}

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  console.log('内置 ffmpeg 只有 M 系列芯片 Mac 版；其他电脑请自己装 ffmpeg，并在 .env 里填 FFMPEG 和 FFPROBE 的路径。');
} else {
  const want = JSON.stringify({ version: VERSION, zip_sha256: ZIP_SHA256 });
  const ready = ['ffmpeg', 'ffprobe'].every((n) => fs.existsSync(path.join(DIR, n)))
    && fs.existsSync(STAMP) && fs.readFileSync(STAMP, 'utf8') === want;
  if (!ready) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-ffmpeg-'));
    try {
      const bins = await Promise.all(['ffmpeg', 'ffprobe'].map((n) => fetchTool(n, tmp)));
      fs.mkdirSync(DIR, { recursive: true });
      for (const b of bins) fs.copyFileSync(b, path.join(DIR, path.basename(b)));
      fs.writeFileSync(STAMP, want);
      console.log(`ffmpeg ${VERSION} 已就绪`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}
