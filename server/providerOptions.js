// Agent 主链路和评测共用的模型连接层。在 kode-sdk 的 OpenAIProvider 上补齐四件事：
// 对话整理（见 conversation.js）、临时出错自动重试、没有响应时的超时、「停止」。
// 百炼上的 DeepSeek / 千问默认开"思考"，剪辑决策用不上，一轮能多出上万个隐藏 token
// （实测 4 分多钟的口播两轮思考占了 379 秒），这里默认关掉；XIAOJIAN_THINKING=1 时不关。
import { OpenAIProvider } from '@shareai-lab/kode-sdk';
import { estimateTokens, prepareMessages } from './conversation.js';
import { explainApiError, errorFields } from './apiErrors.js';
import { sleep } from './task.js';

/** 请求体额外字段（没有就返回 undefined） */
export function extraBodyFor(spec, env = process.env) {
  if (!spec?.startsWith('bailian:')) return undefined;
  if (env.XIAOJIAN_THINKING === '1') return undefined;
  return { enable_thinking: false };
}

export function providerName(spec = '') {
  if (spec.startsWith('bailian:')) return '阿里百炼';
  if (spec.startsWith('ark:')) return '火山方舟';
  return '硅基流动';
}

const RETRY_WAIT = [1000, 3000]; // 最多再试两次
const IDLE_MS = 90_000;          // 这么久一个字都没回，就当连接断了
const STOPPED_TEXT = '好，已经停下了。';

const transient = (message) => Object.assign(new Error(message), { transient: true });

export class XiaojianProvider extends OpenAIProvider {
  constructor(cfg, { spec, extraBody, getSignal, retryWait = RETRY_WAIT, idleMs = IDLE_MS } = {}) {
    super(cfg.apiKey, cfg.model, cfg.baseUrl, undefined, extraBody ? { extraBody } : undefined);
    Object.assign(this, { spec, getSignal, retryWait, idleMs });
  }

  /** 会被 kode-sdk 写进会话文件：不能带 Key */
  toConfig() {
    const { apiKey, ...rest } = super.toConfig();
    return rest;
  }

  /** 一次请求。把文字边收边交出来；工具调用收完整了才给，断在半路不会执行半截指令 */
  async *#once(body, signal) {
    const idle = new AbortController();
    let timer;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(transient('模型服务很久没有响应')), this.idleMs); };
    alive();
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
      });
      if (!res.ok) {
        const raw = await res.text().catch(() => '');
        let data = null;
        try { data = JSON.parse(raw); } catch { /* 不是 JSON 就只看状态码 */ }
        const { code, message } = errorFields(data);
        const e = explainApiError(res.status, code, message, providerName(this.spec));
        throw Object.assign(new Error(e.message), {
          fatal: e.fatal, // 欠费、Key 无效这类：调用方要马上停下说清楚，不能当成"没答上来"
          transient: !e.fatal && (res.status === 429 || res.status >= 500),
          tooLong: [400, 413, 422].includes(res.status) && isTooLong(code, message),
        });
      }
      const calls = new Map();
      const decoder = new TextDecoder();
      let buffer = '';
      let finished = false;
      let broken = false; // 有一段数据坏了
      let cutOff = false; // 说得太长，被模型服务截断
      let wantsTool = false;
      let ended = false;
      let usage = null;
      // 最后一行可能没带换行，读完再补一个，不然会把说完了当成断线
      const parts = async function* () { for await (const part of res.body) yield decoder.decode(part, { stream: true }); yield `${decoder.decode()}\n`; };
      for await (const part of parts()) {
        buffer += part;
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const data = line.trim().startsWith('data:') ? line.trim().slice(5).trim() : '';
          if (!data) continue;
          if (data === '[DONE]') { finished = ended = true; break; }
          let ev;
          try { ev = JSON.parse(data); } catch { broken = true; continue; }
          if (ev.error) {
            const { code, message } = errorFields(ev);
            const e = explainApiError(Number(ev.error.status) || 500, code, message, providerName(this.spec));
            throw Object.assign(new Error(e.message), { fatal: e.fatal, transient: !e.fatal && !isTooLong(code, message), tooLong: isTooLong(code, message) });
          }
          if (ev.usage) usage = ev.usage; // 用量在最后一块里给，那一块没有 choices
          const choice = ev.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) { finished = true; cutOff = choice.finish_reason === 'length'; wantsTool = choice.finish_reason === 'tool_calls'; }
          const d = choice.delta || {};
          if (d.content || d.reasoning_content || d.reasoning || d.tool_calls?.length || choice.finish_reason) alive(); // 只有真内容才算有进展，保持连接用的空消息不算
          if (typeof d.content === 'string' && d.content) yield { text: d.content };
          for (const [n, c] of (Array.isArray(d.tool_calls) ? d.tool_calls : []).entries()) {
            const at = typeof c.index === 'number' ? c.index : n;
            const cur = calls.get(at) || { args: '' };
            if (c.id) cur.id = c.id;
            if (c.function?.name) cur.name = c.function.name;
            if (typeof c.function?.arguments === 'string') cur.args += c.function.arguments;
            calls.set(at, cur);
          }
        }
        if (ended) break; // 已经说完了，不等对方关连接
      }
      if (!finished) throw transient('模型回复到一半断开了');
      // 坏掉的那一段可能正好是"第几张"这种关键内容，剩下的拼起来仍像完整指令：不能照着做
      if (broken && (calls.size || wantsTool)) throw transient('模型给出的操作指令不完整');
      // 说得太长被截断时，工具参数只有半截：底座会当成空参数照样执行，所以在这里拦下重来
      for (const c of calls.values()) {
        let args = c.args || '{}';
        try { args = JSON.parse(args); } catch { args = null; }
        if (!c.name || !args || typeof args !== 'object' || Array.isArray(args) || (cutOff && !c.args)) throw transient('模型给出的操作指令不完整');
      }
      yield { calls: [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c), usage };
    } catch (err) {
      if (idle.signal.aborted && !signal?.aborted) throw idle.signal.reason;
      if (err instanceof TypeError) throw transient('连不上模型服务，请检查网络'); // fetch 的网络错误都是 TypeError
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async *stream(messages, opts = {}) {
    const signal = this.getSignal?.();
    const fixed = estimateTokens(opts.system || '') + (opts.tools?.length ? estimateTokens(this.buildOpenAITools(opts.tools)) : 0); // 固定说明和工具清单也占地方
    const within = (soft, total) => ({ soft, hard: Math.max(8_000, total - fixed) });
    let limits = {};
    const tighter = [within(15_000, 40_000), within(6_000, 20_000)]; // 模型说太长时，一档一档收紧
    let said = ''; // 这一步已经说出去的话：断线重试时带上，让模型接着说，不从头重复
    const resume = () => (said ? [{ role: 'assistant', content: said }, { role: 'user', content: '[系统备注：网络断了一下，你上面的话只传到这里。接着做下一步，已经说过的内容不要再说一遍]' }] : []);
    const request = () => ({
      ...(this.extraBody || {}),
      model: this.model,
      messages: [...this.buildOpenAIMessages(prepareMessages(messages, limits), opts.system, this.reasoningTransport), ...resume()],
      ...(opts.tools?.length ? { tools: this.buildOpenAITools(opts.tools) } : {}),
      stream: true,
      stream_options: { include_usage: true },
    });
    let open = false; // 文字块开了没有
    const say = function* (text) {
      if (!open) { open = true; yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }; }
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
    };
    const close = function* () { if (open) yield { type: 'content_block_stop', index: 0 }; };

    for (let attempt = 0; ; attempt++) {
      try {
        if (signal?.aborted) throw signal.reason;
        let held = said ? '' : null; // 重试时先攒开头几个字，和已经说出去的比对，重复的不再说一遍
        for await (const piece of this.#once(request(), signal)) {
          if (piece.text) {
            if (held !== null) { held += piece.text; if (mayRepeat(said, held)) continue; }
            const text = held === null ? piece.text : fresh(said, held);
            held = null;
            said += text;
            yield* say(text);
            continue;
          }
          if (held) { const text = fresh(said, held); held = null; said += text; if (text) yield* say(text); }
          yield* close();
          let index = open ? 1 : 0;
          for (const c of piece.calls) {
            yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: c.id ?? `toolcall-${Date.now()}-${index}`, name: c.name ?? 'tool', input: {} } };
            if (c.args) yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: c.args } };
            yield { type: 'content_block_stop', index };
            index++;
          }
          yield { type: 'message_delta', usage: { input_tokens: piece.usage?.prompt_tokens ?? 0, output_tokens: piece.usage?.completion_tokens ?? 0 } };
        }
        return;
      } catch (err) {
        if (signal?.aborted) {
          // 用户点了停止：正常收尾，不带任何工具调用，对话记录仍然完整，下一句可以接着说
          yield* say(open ? `\n\n${STOPPED_TEXT}` : STOPPED_TEXT);
          yield* close();
          return;
        }
        if (err.tooLong && tighter.length) { limits = tighter.shift(); attempt--; continue; } // 不占用断线重试的次数
        if (!err.transient || attempt >= this.retryWait.length) {
          throw err.transient ? new Error(`${err.message}。已经自动重试了 ${attempt} 次，请稍后再发一次`) : err;
        }
        await sleep(this.retryWait[attempt], signal).catch(() => {}); // 等待时点了停止，回到循环开头统一收尾
      }
    }
  }
}

/** 重试后的开头还可能是在重复已经说过的话，再等几个字 */
const mayRepeat = (said, held) => said.startsWith(held) || (held.length < 24 && !said.startsWith(held.slice(0, 8)));
/** 去掉重试后重复说的部分；没有重复就另起一段 */
function fresh(said, held) {
  if (said.startsWith(held)) return '';
  let same = 0;
  while (same < said.length && said[same] === held[same]) same++;
  if (same === said.length || same >= 8) return held.slice(same); // 从头又说了一遍
  for (let n = Math.min(said.length, held.length); n >= 4; n--) if (said.endsWith(held.slice(0, n))) return held.slice(n); // 从最后半句重说
  return `…\n\n${held}`;
}

const isTooLong = (code, message) => /context|input.?length|too (long|large)|maximum.*token|上下文|过长|超[过出].*(长度|限制)/i.test(`${code} ${message}`);

/** 给 kode-sdk 的 modelFactory 用：(cfg) => Provider。getSignal 返回当前这轮活的停止信号 */
export function openAIProviderFactory(spec, env = process.env, opts = {}) {
  return (cfg) => new XiaojianProvider(cfg, { spec, extraBody: extraBodyFor(spec, env), ...opts });
}
