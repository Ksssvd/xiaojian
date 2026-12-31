// 动画视频项目文件：workspace/explainers/<pid>/project.json（schema 版本 + 原子写入 + 损坏备份）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WORKSPACE } from '../state.js';
import { spent, syncCost } from './cost.js';

export const SCHEMA_VERSION = 1;
// 状态流转：preview（出了风格预览，等用户选）→ draft（可以开工）→ voiced（配音完成）→ rendered（成片）→ checked（已质检）
export const STATUSES = ['preview', 'draft', 'voiced', 'rendered', 'checked'];

export const explainersDir = () => path.join(WORKSPACE, 'explainers');
export const projectDir = (pid) => path.join(explainersDir(), pid);

export function newProjectId() {
  return `e${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

export function saveProject(p) {
  const dir = projectDir(p.id);
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
  syncCost(dir, p);
  const file = path.join(dir, 'project.json');
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...p, schema_version: SCHEMA_VERSION, updatedAt: new Date().toISOString() }, null, 1));
  fs.renameSync(tmp, file);
  return p;
}

export function loadProject(pid) {
  if (!/^[a-z0-9]+$/i.test(String(pid))) throw new Error(`项目编号不对：${pid}`);
  const file = path.join(projectDir(pid), 'project.json');
  if (!fs.existsSync(file)) throw new Error(`找不到动画项目 ${pid}`);
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (p.schema_version !== SCHEMA_VERSION || !Array.isArray(p.shots)) throw new Error('schema 不符');
    p.cost = spent(projectDir(pid), p);
    return p;
  } catch {
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    throw new Error(`动画项目 ${pid} 的文件损坏了，已备份，请重新生成`);
  }
}

/** 成品退回旧版时，把动画项目也放回那一版，之后的修改才会接着那一版改 */
export function restoreSnapshot(snapshot) {
  return saveProject(structuredClone(snapshot));
}

export function listProjects() {
  if (!fs.existsSync(explainersDir())) return [];
  return fs.readdirSync(explainersDir()).filter((d) => fs.existsSync(path.join(explainersDir(), d, 'project.json')));
}
