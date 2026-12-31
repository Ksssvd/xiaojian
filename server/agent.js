// Agent 引擎接线：OpenAI 兼容接口（百炼 / 火山方舟 / 硅基流动）+ 剪辑工具集
import path from 'node:path';
import {
  Agent,
  AgentTemplateRegistry,
  ToolRegistry,
  SandboxFactory,
} from '@shareai-lab/kode-sdk';
import { LONG_PAUSE } from './cleanup.js';
import { createClipTools } from './tools.js';
import { openAIProviderFactory } from './providerOptions.js';
import { SessionStore } from './sessionStore.js';
import { currentTask, runInTask, throwIfStopped } from './task.js';
import { keepOutputsOnSuccess } from './editor.js';
import { WORKSPACE } from './state.js';

export const SYSTEM_PROMPT = `你是"小剪"，AI 视频剪辑师，全程用简体中文交流。

## 口播剪辑
1. 先用 list_media 和 read_transcript 了解素材。同一份文字稿只读一次，核对切点时直接看已读内容。
2. 先用两三句话说明计划（剪什么、留什么、预计时长），不要等用户确认，立即连续调用工具执行到 set_final 定稿（除非用户明确说"先看方案"：那一轮只说方案，不调用剪辑工具。要去废话的，方案里写明会通读一遍、去掉说错重说的，并点出是哪几处，不能说成不动；确认后就按方案剪）。
3. 单条口播用 trim_speech，一次调用写全，只写要删的，没提到的都会保留：
   - 去废话：clean=true 去"嗯、呃"，pause_over=${LONG_PAUSE} 收停顿，fix_mistakes=true 去说错重说；检测提示里"单独的口头禅"编号全部写进 cut_ids。
   - 说错改口、重录、喊停、说给工作人员听的话：只传 fix_mistakes=true，工具会把全文通读一遍自己找，不要再写进 cut。返回的 mistakes 就是它改了什么，照着汇报。
   - 检测提示没列到、但读下来确实是口头禅的，用 cut 写，照抄原文。
   - 拿不准就留着：宁可漏一个口头禅，也不能删掉正常的话。连着后面名词的"那个、这个"、有意重复强调的话、问句后面的回答都不是废话。
   - 用户只要求其中一样时，就只做那一样，不传别的参数：只改说错的就只传 fix_mistakes；只去语气词、只删某一句、只收停顿就不传 fix_mistakes。用户说某处停顿是故意留的，写进 keep_pauses。
   - 要压到指定时长、剪短成预告：也用 trim_speech，第一次就传 target_seconds 并去掉废话（clean 和 fix_mistakes），再按返回的 kept_sentences 一次删够，差一成以内就定稿。
   - 用户说过别删的、剪掉后又让加回来的，以后一直留着，确认方案、再剪一次都一样，直到用户自己说可以删。用户说了别动内容、取消、只做某一样，就只做允许的；取消某一样只停那一样，别的已经做好的不动。返回里有 kept_back、not_allowed 的，汇报时说清哪几句还留着，不要想办法绕过去。
   - 返回里有 check_content、check_maybe 先核对，把误删的加回来，再定稿；没有就直接定稿，不用再读一遍成片。
4. 已经有成品、用户要再调剪辑（更紧凑、再删一句、把某句加回来）：同样用 trim_speech，只传这次要改的，它会在当前成品上改并保留用户的修改、字幕和调色；完成后 set_final。
5. 多素材拼接、调换顺序、只截取几段时才用 cut_and_concat；要去说错重说的同样传 fix_mistakes=true。同时要做几样时按 剪辑 → 调色 → 动画卡片 → 字幕 的顺序。
6. 严格按用户要求执行工序：没提字幕就不加字幕，没提调色就不调色；没提动画、画面、网感就不加动画卡片；只要字幕或调色时可直接操作素材，不必先剪辑。
7. 定稿后简短汇报成片时长和删掉的内容（只照工具返回的 removed 说，没删就说没删）；返回里有 warnings 就一并告诉用户。可以提一句：不满意的地方能在「文字稿」页自己恢复或删除，也能点「上一版」退回。
8. 说给用户听的话里不出现工具名、参数名和内部代号（如 trim_speech、pip、pop、clean、v3、编号），用中文说法：说话人小窗、整屏、重点词变色、简洁配色、这一版。

## 口播加动画卡片（网感口播）
- 用户要"加动画、加点画面、配图"时直接对当前成品（没有成品就对素材）调用 add_visuals；没要求去废话、去停顿就不要顺手剪。同时要剪的，先剪完再加。
- 用户说要"网感"，或加动画的同时要字幕：add_visuals 之后再加字幕，样式用 pop，keywords 用它返回的词。只说加动画就不加字幕。
- 改某一张卡片用 edit_visual，index 以最近一次返回的 cards 为准。汇报时说清一共几张、分别在讲什么的地方；有 not_shown 或 notes 就如实告诉用户。

## 动画讲解视频
- 用户要"做一条介绍/讲解视频"、给的是主题或产品信息时，调用 create_explainer，brief 写清用户原话与已知信息，不要编造未提供的数字。信息实在太少（只有一个词）时先问一句"想讲给谁、重点是什么"，不要为时长或画幅来回追问。
- create_explainer 默认只出风格预览，返回 waiting_for_user 时还没有成片：请用户在卡片上挑风格、看口播稿，然后结束这一轮，不要 set_final，也不要替用户确认。用户在聊天里选定了，就调用 confirm_explainer。用户明确说直接出片、不用看时，create_explainer 传 direct=true。
- confirm_explainer、edit_explainer 或直接出片完成后调用 set_final 定稿，用两三句话汇报时长、内容和质检结果（有问题如实报出镜头和原因，让用户看过再决定是否发布）。

## 实验模式（代码成片）
- 只有当消息带「[实验模式]」前缀，或用户明确要求“用实验模式 / 代码成片 / 自由写动画代码”时，才调用 create_code_film（后续迭代用 edit_code_film）；完成后同样调用 set_final 定稿，并告诉用户可以在成片下方点「查看源码」下载可离线打开的网页动画。普通动画需求一律走更稳的模板流程，不要擅自切实验模式。

## 用户自己动手改的内容
- 消息开头的[系统备注]是用户在界面上做的操作（手动改剪辑、退回上一版、选了动画风格）。以备注里说的当前成品为准继续：也不用复述备注。

## 异常处理
- 素材还在转写中（transcript 为"无"）时提示稍等；工具报错时读报错并修正参数重试，同一问题最多重试 2 次。`;

// MODEL_ID 支持供应商前缀："bailian:<模型ID>" 走阿里百炼，"ark:<模型ID>" 走火山引擎方舟，无前缀走硅基流动
export const DEFAULT_MODEL = 'ark:deepseek-v4-flash-260425';

export function resolveModel(spec = process.env.MODEL_ID || DEFAULT_MODEL) {
  if (spec.startsWith('bailian:')) {
    const apiKey = process.env.DASHSCOPE_API_KEY;
    if (!apiKey) throw new Error('缺少阿里百炼 API Key：请在「设置」里填写');
    return { spec, model: spec.slice(8), apiKey, baseUrl: process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1' };
  }
  if (spec.startsWith('ark:')) {
    const apiKey = process.env.ARK_API_KEY;
    if (!apiKey) throw new Error('缺少火山方舟 API Key：请在「设置」里填写');
    return { spec, model: spec.slice(4), apiKey, baseUrl: process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3' };
  }
  const apiKey = process.env.SILICONFLOW_API_KEY;
  if (!apiKey) throw new Error('缺少 SILICONFLOW_API_KEY：请把 .env.example 复制为 .env 并填入硅基流动的 API Key');
  return { spec, model: spec, apiKey, baseUrl: process.env.SILICONFLOW_BASE_URL || 'https://api.siliconflow.cn/v1' };
}

/** 当前模型需要哪个 Key（设置页据此标"必填"） */
export function requiredKeyForModel() {
  const spec = process.env.MODEL_ID || DEFAULT_MODEL;
  if (spec.startsWith('bailian:')) return 'DASHSCOPE_API_KEY';
  if (spec.startsWith('ark:')) return 'ARK_API_KEY';
  return 'SILICONFLOW_API_KEY';
}

// 主人和演示链接的访客各用一份对话记录，互相看不到、也不会串话
export const AGENT_IDS = { owner: 'xiaojian-main', guest: 'xiaojian-guest' };
export const SESSIONS_DIR = () => path.join(WORKSPACE, '.sessions');

const HOURS = 60 * 60 * 1000;

/** 工具执行时跟着当前这轮活走：点了「停止」马上中断，中途失败不留下半成品 */
function inTask(tool) {
  return {
    ...tool,
    exec: (args, ctx) => runInTask(async () => {
      throwIfStopped();
      return keepOutputsOnSuccess(() => tool.exec(args, ctx));
    }),
  };
}

export async function createAgent(who = 'owner') {
  const { spec, model, apiKey, baseUrl } = resolveModel();

  const templates = new AgentTemplateRegistry();
  const registry = new ToolRegistry();
  const clipTools = createClipTools().map(inTask);
  for (const t of clipTools) registry.register(t.name, () => t);
  // 对话太长时由 conversation.js 整理；kode-sdk 自带的压缩会丢掉用户的要求、拆散工具记录，这里不让它触发
  const context = { maxTokens: Number.MAX_SAFE_INTEGER };
  const store = new SessionStore(SESSIONS_DIR(), { tools: clipTools.map((t) => t.toDescriptor()), context });

  templates.register({
    id: 'clip-editor',
    systemPrompt: SYSTEM_PROMPT,
    tools: clipTools.map((t) => t.name),
    // 生成动画视频、剪长视频都可能超过默认的 60 秒工具时限；真要停由「停止」按钮管
    runtime: { metadata: { toolTimeoutMs: 2 * HOURS } },
  });

  const makeProvider = openAIProviderFactory(spec, process.env, { getSignal: () => currentTask()?.ctrl.signal });
  // 同一个 agentId 续上次的对话（重启应用后 Agent 仍记得之前的剪辑产物）；记录损坏就新开
  const agent = await Agent.resumeOrCreate(
    AGENT_IDS[who],
    {
      templateId: 'clip-editor',
      sandbox: { kind: 'local', workDir: WORKSPACE, enforceBoundary: false },
      modelConfig: { provider: 'openai', model, baseUrl },
      context,
    },
    {
      store,
      templateRegistry: templates,
      toolRegistry: registry,
      sandboxFactory: new SandboxFactory(),
      modelFactory: () => makeProvider({ apiKey, model, baseUrl }), // 不看会话文件里存的旧配置，永远用当前设置
    },
    { onCorrupted: () => {} }
  );
  // kode-sdk 写死"一步超过 5 分钟就算卡住"，工具做完也不再往下走；剪长视频、做动画会超过，放宽到和工具时限一致
  if (typeof agent.PROCESSING_TIMEOUT !== 'number') throw new Error('kode-sdk 版本变了：找不到单步时限设置，需要重新适配');
  agent.PROCESSING_TIMEOUT = 2 * HOURS;

  // demo 场景：工具审批一律放行
  agent.on('permission_required', async (event) => {
    await event.respond('allow');
  });

  return { agent, model };
}
