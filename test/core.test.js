// 第一层 mock 自动化测试：不调用任何真实模型 / 网络，node --test test/ 运行
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 每次测试用独立的临时工作区和设置文件，不碰真实数据
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
delete process.env.DASHSCOPE_API_KEY;
delete process.env.ARK_API_KEY;

const { remapWords, chunkWords, joinTokens, displayLen, renderSubs } = await import('../server/subs.js');
const { sentencesToWords } = await import('../server/transcribe.js');
const settings = await import('../server/settings.js');
const library = await import('../server/library.js');
const { session } = await import('../server/state.js');

// ---------- 字幕 ----------
test('remapWords 丢弃剪掉的词并平移到成片时间轴', () => {
  const words = [{ w: '大家', s: 0, e: 0.5 }, { w: '嗯', s: 1, e: 1.3 }, { w: '今天', s: 2, e: 2.5 }];
  const segs = [{ start: 0, end: 0.6, out_start: 0 }, { start: 1.9, end: 3, out_start: 0.6 }];
  const out = remapWords(words, segs).map((w) => ({ ...w, s: +w.s.toFixed(3), e: +w.e.toFixed(3) }));
  assert.deepEqual(out, [{ w: '大家', s: 0, e: 0.5 }, { w: '今天', s: 0.7, e: 1.2 }]);
});

test('chunkWords 按字数和停顿分条，且每条至少显示 0.3s', () => {
  const words = '一二三四五六七八九十甲乙'.split('').map((w, i) => ({ w, s: i * 0.2, e: i * 0.2 + 0.1 }));
  const chunks = chunkWords(words, 10, 0.6);
  assert.equal(chunks.length, 2);
  // 一行放不下时各行尽量一样长，不再出现"十个字 + 两个字尾巴"
  assert.equal(chunks[0].text, '一二三四五六');
  assert.equal(chunks[1].text, '七八九十甲乙');
  assert.ok(chunks[1].e - chunks[1].s >= 0.3);
  const gapped = chunkWords([{ w: '甲', s: 0, e: 0.1 }, { w: '乙', s: 1.5, e: 1.6 }], 10, 0.6);
  assert.equal(gapped.length, 2);
});

test('joinTokens 中文直连、英文加空格；displayLen 英文词算 2', () => {
  assert.equal(joinTokens(['AI', 'Agent', '很强']), 'AI Agent很强');
  assert.equal(displayLen('Agent'), 2);
  assert.equal(displayLen('剪辑'), 2);
});

test('renderSubs 生成 PNG 和 ffconcat 时间轴（不依赖 Python）', async () => {
  const out = path.join(TMP, 'subs');
  const r = await renderSubs({
    words: [{ w: '你好', s: 0.2, e: 0.6 }, { w: '世界', s: 2, e: 2.4 }],
    segments: [{ start: 0, end: 3, out_start: 0 }],
    duration: 3, video_w: 320, video_h: 180, out_dir: out, style: {},
  });
  assert.equal(r.chunks, 2);
  const concat = fs.readFileSync(r.ffconcat, 'utf-8');
  assert.match(concat, /^ffconcat version 1\.0/);
  assert.ok(fs.existsSync(path.join(out, 'c0000.png')));
  assert.ok(fs.statSync(path.join(out, 'c0000.png')).size > 200);
});

// ---------- 云端转写结果解析 ----------
test('sentencesToWords：毫秒转秒、标点并入词、空词丢弃', () => {
  const words = sentencesToWords([
    { words: [{ text: '大家', begin_time: 120, end_time: 480, punctuation: '' }, { text: '好', begin_time: 480, end_time: 840, punctuation: '，' }] },
    { words: [{ text: '', begin_time: 900, end_time: 950, punctuation: '' }, { text: '嗯', begin_time: 1520, end_time: 1840, punctuation: '。' }] },
  ]);
  assert.deepEqual(words, [
    { w: '大家', s: 0.12, e: 0.48 }, { w: '好，', s: 0.48, e: 0.84 }, { w: '嗯。', s: 1.52, e: 1.84 },
  ]);
});

// ---------- 设置（Key 存储） ----------
test('saveSettings 写入设置文件、脱敏展示、可清除；文件仅本人可读', () => {
  const view = settings.saveSettings({ DASHSCOPE_API_KEY: 'sk-abcdefghijklmnop' });
  assert.equal(view.keys.DASHSCOPE_API_KEY.set, true);
  assert.equal(view.keys.DASHSCOPE_API_KEY.masked, 'sk-****mnop');
  assert.ok(!JSON.stringify(view).includes('abcdefghijkl'));
  assert.equal((fs.statSync(process.env.CLIP_CONFIG).mode & 0o777).toString(8), '600');
  delete process.env.DASHSCOPE_API_KEY;
  settings.loadSettingsIntoEnv();
  assert.equal(process.env.DASHSCOPE_API_KEY, 'sk-abcdefghijklmnop');
  settings.saveSettings({ DASHSCOPE_API_KEY: '' });
  assert.equal(process.env.DASHSCOPE_API_KEY, undefined);
});

test('saveSettings 拒绝带空格的 Key、忽略未知字段', () => {
  assert.throws(() => settings.saveSettings({ ARK_API_KEY: 'a b c' }), /格式不对/);
  const view = settings.saveSettings({ EVIL: 'x' });
  assert.equal(view.keys.EVIL, undefined);
});

test('设置文件损坏时备份并按空配置启动', () => {
  fs.writeFileSync(process.env.CLIP_CONFIG, '{坏掉的');
  const cfg = settings.readConfig();
  assert.deepEqual(cfg.keys, {});
  assert.ok(fs.readdirSync(TMP).some((f) => f.startsWith('config.json.corrupt-')));
});

// ---------- 会话持久化 ----------
test('library 保存后重启可恢复素材、产物、定稿和聊天；丢失的文件被跳过', () => {
  const ws = process.env.CLIP_WORKSPACE;
  fs.mkdirSync(path.join(ws, 'edit'), { recursive: true });
  const media = path.join(TMP, 'a.mp4');
  fs.writeFileSync(media, 'x');
  const out = path.join(ws, 'edit', 'v1_cut.mp4');
  fs.writeFileSync(out, 'x');
  fs.writeFileSync(path.join(ws, 'edit', 'final.mp4'), 'x');
  session.videos.set('s1', { id: 's1', kind: 'source', origin: 'import', name: 'a.mp4', path: media, hasAudio: true, status: 'ready', words: [{ w: '好', s: 0, e: 1 }] });
  session.videos.set('s2', { id: 's2', kind: 'source', origin: 'import', name: 'gone.mp4', path: path.join(TMP, 'gone.mp4'), hasAudio: true });
  session.videos.set('v1', { id: 'v1', kind: 'output', name: 'v1_cut.mp4', path: out, map: [{ source_id: 's1', start: 0, end: 1, out_start: 0 }] });
  session.final = { videoId: 'v1', url: '/files/edit/final.mp4', duration: 1 };
  session.chat = [{ role: 'user', text: '剪一下' }];
  session.srcCount = 2;
  session.outCount = 1;
  library.saveLibrary();
  const saved = JSON.parse(fs.readFileSync(library.libraryFile(), 'utf-8'));
  assert.equal(saved.schema_version, library.SCHEMA_VERSION);
  assert.equal(saved.videos[0].words, undefined); // 文字稿不重复存

  session.videos.clear();
  session.final = null;
  session.chat = [];
  const toTranscribe = library.applyLibrary(library.readLibrary());
  assert.deepEqual([...session.videos.keys()], ['s1', 'v1']);
  assert.equal(toTranscribe.length, 1);
  assert.equal(session.final.videoId, 'v1');
  assert.equal(session.chat[0].text, '剪一下');
  assert.equal(session.outCount, 1);
});

test('library 文件损坏时备份并返回 null', () => {
  fs.writeFileSync(library.libraryFile(), 'not json');
  assert.equal(library.readLibrary(), null);
  assert.ok(fs.readdirSync(process.env.CLIP_WORKSPACE).some((f) => f.startsWith('library.json.corrupt-')));
});

test('模型报错翻译：额度用完不再误报成 Key 无效', async () => {
  const { explainApiError, errorFields, QUOTA_MSG, BAD_KEY_MSG } = await import('../server/apiErrors.js');
  const quota = { code: 'AllocationQuota.FreeTierOnly', message: 'Free quota exhausted. To continue accessing the model on a paid basis...' };
  assert.equal(explainApiError(403, quota.code, quota.message).message, QUOTA_MSG);
  assert.equal(explainApiError(403, ...Object.values(errorFields({ error: { code: quota.code, message: quota.message } }))).message, QUOTA_MSG);
  assert.equal(explainApiError(401).message, BAD_KEY_MSG);
  assert.equal(explainApiError(0, 'InvalidApiKey', '').message, BAD_KEY_MSG);
  assert.equal(explainApiError(429).fatal, false);
  assert.match(explainApiError(500, 'InternalError', 'boom').message, /InternalError/);
});
