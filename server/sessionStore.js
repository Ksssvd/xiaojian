// 对话记录的存取。kode-sdk 恢复旧对话时会照搬当时存下的模型、Key 和工具清单，
// 换了 Key、升级加了新工具都不生效；这里让旧对话一律用现在的配置，并且不把 Key 写进文件。
import fs from 'node:fs';
import path from 'node:path';
import { JSONStore } from '@shareai-lab/kode-sdk';

export class SessionStore extends JSONStore {
  /** tools：当前全部工具的描述；context：对话压缩设置 */
  constructor(dir, { tools, context }) {
    super(dir);
    this.now = { tools, context };
  }

  async loadInfo(agentId) {
    const info = await super.loadInfo(agentId);
    if (!info?.metadata) return info;
    return { ...info, metadata: { ...info.metadata, ...this.now, modelConfig: { provider: 'openai' } } };
  }

  async saveInfo(agentId, info) {
    const { apiKey, ...modelConfig } = info?.metadata?.modelConfig || {};
    return super.saveInfo(agentId, { ...info, metadata: { ...info.metadata, modelConfig } });
  }
}

/** 0.3.0 及以前把 Key 存进了对话记录：启动时清掉，不等下一次对话 */
export function scrubSavedKeys(dir) {
  for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const file = path.join(dir, id, 'meta.json');
    try {
      const info = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const withKey = [info.metadata?.modelConfig, info.modelConfig].filter((c) => c?.apiKey);
      if (!withKey.length) continue;
      for (const c of withKey) delete c.apiKey;
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(info, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    } catch { /* 没有这个文件或已损坏：恢复对话时自会处理 */ }
  }
}
