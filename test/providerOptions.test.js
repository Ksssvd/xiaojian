// 百炼关思考：检查 enable_thinking 真的进了发给模型的请求体（拦截 fetch，不联网）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extraBodyFor, openAIProviderFactory } from '../server/providerOptions.js';

async function captureBody(spec, env) {
  const realFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (_url, init) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const provider = openAIProviderFactory(spec, env)({ apiKey: 'test', model: 'm', baseUrl: 'http://127.0.0.1:9' });
    await provider.complete([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  } finally {
    globalThis.fetch = realFetch;
  }
  return sent;
}

test('百炼模型默认关思考，XIAOJIAN_THINKING=1 时不关，其他供应商不加字段', () => {
  assert.deepEqual(extraBodyFor('bailian:deepseek-v4.1-flash', {}), { enable_thinking: false });
  assert.equal(extraBodyFor('bailian:deepseek-v4.1-flash', { XIAOJIAN_THINKING: '1' }), undefined);
  assert.equal(extraBodyFor('ark:deepseek-v4-flash-260425', {}), undefined);
  assert.equal(extraBodyFor('deepseek-ai/DeepSeek-V3.2', {}), undefined);
});

test('enable_thinking 实际写进请求体', async () => {
  assert.equal((await captureBody('bailian:x', {})).enable_thinking, false);
  assert.equal('enable_thinking' in (await captureBody('bailian:x', { XIAOJIAN_THINKING: '1' })), false);
  assert.equal('enable_thinking' in (await captureBody('ark:x', {})), false);
});
