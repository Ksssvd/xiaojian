// 用户设置（API Key 等）：Mac 应用里存在用户数据目录的 config.json（仅本人可读），
// 启动时注入 process.env；网页版没有设置文件，继续用 .env。
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA_VERSION = 1;

// 允许在设置页填写的 Key；label 只给界面用
export const SETTING_KEYS = {
  DASHSCOPE_API_KEY: { label: '阿里百炼 API Key' },
  ARK_API_KEY: { label: '火山方舟 API Key' },
};

export function configFile() {
  return process.env.CLIP_CONFIG || null;
}

export function readConfig(file = configFile()) {
  if (!file || !fs.existsSync(file)) return { schema_version: SCHEMA_VERSION, keys: {} };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (data.schema_version !== SCHEMA_VERSION || typeof data.keys !== 'object') throw new Error('格式不对');
    return data;
  } catch {
    // 损坏的配置：留个备份，按空配置启动，用户重新填一次即可
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    return { schema_version: SCHEMA_VERSION, keys: {} };
  }
}

/** 启动时把设置文件里的 Key 注入环境变量（设置文件优先于 .env） */
export function loadSettingsIntoEnv() {
  const { keys } = readConfig();
  for (const name of Object.keys(SETTING_KEYS)) {
    if (keys[name]) process.env[name] = keys[name];
  }
}

/** 保存 Key：空字符串表示清除，undefined 表示不改；先全量校验再统一落盘和更新内存，防止半写不一致 */
export function saveSettings(patch, file = configFile()) {
  if (!file) throw Object.assign(new Error('网页版请在 .env 文件里配置 Key'), { code: 'settings_unavailable' });
  const cfg = readConfig(file);
  const nextKeys = { ...cfg.keys };
  const changes = [];
  for (const [name, value] of Object.entries(patch)) {
    if (!(name in SETTING_KEYS) || value === undefined) continue;
    if (typeof value !== 'string' || value.length > 300 || /\s/.test(value.trim())) {
      throw Object.assign(new Error(`${SETTING_KEYS[name].label} 格式不对`), { code: 'invalid_key' });
    }
    const v = value.trim();
    changes.push([name, v]);
    if (v) nextKeys[name] = v;
    else delete nextKeys[name];
  }
  const nextCfg = { ...cfg, keys: nextKeys };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(nextCfg, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
  for (const [name, v] of changes) {
    if (v) process.env[name] = v;
    else delete process.env[name];
  }
  return publicSettings();
}

export function maskKey(v) {
  if (!v) return '';
  return v.length <= 8 ? '****' : `${v.slice(0, 3)}****${v.slice(-4)}`;
}

/** 给界面看的设置：只返回是否已填 + 脱敏值 */
export function publicSettings() {
  const keys = {};
  for (const [name, meta] of Object.entries(SETTING_KEYS)) {
    keys[name] = { label: meta.label, set: !!process.env[name], masked: maskKey(process.env[name]) };
  }
  return { configurable: !!configFile(), keys };
}
