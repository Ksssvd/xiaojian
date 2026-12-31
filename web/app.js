/* 小剪前端：SSE 驱动的聊天 + 素材管理 */
const $ = (sel) => document.querySelector(sel);

const TOOL_LABELS = {
  list_media: '查看素材',
  read_transcript: '阅读文字稿',
  cut_and_concat: '剪辑拼接',
  trim_speech: '剪辑口播',
  burn_subtitles: '烧录字幕',
  color_grade: '调色',
  add_visuals: '加动画卡片',
  edit_visual: '改动画卡片',
  set_final: '输出成品',
  create_explainer: '写稿并出风格预览',
  confirm_explainer: '生成动画视频',
  edit_explainer: '修改动画视频',
  create_code_film: '实验·编写代码动画',
  edit_code_film: '实验·修改代码动画',
};

const ICON = (id) => `<svg><use href="#i-${id}"/></svg>`;
const state = { videos: new Map(), busy: false, historyShown: false, guest: false, experimental: false };
// Mac 应用里由 preload 注入 window.xiaojian；网页版没有
const desktop = window.xiaojian || null;
if (desktop) document.body.classList.add('is-app');

/** 统一错误结构 {"error":{"code","message"}} → 文字 */
function errMsg(data, fallback) {
  return data?.error?.message || (typeof data?.error === 'string' ? data.error : fallback);
}
/** 和小剪的服务通信；连不上时说人话，不把浏览器的英文报错给用户 */
const request = (...args) => fetch(...args).catch(() => { throw new Error('连不上小剪，可能已经关掉了，请重新打开再试'); });
let currentTurn = null; // 当前 agent 回合的容器
let currentText = null; // 当前正在流式追加的文本块

// ---------- SSE ----------
let es;
let missed = false; // 断过线：中间的对话可能漏了，等这一轮做完按服务端的记录重画
function connect() {
  es?.close();
  es = new EventSource('/api/events');
  es.onmessage = (e) => handleEvent(JSON.parse(e.data));
  es.onerror = () => { missed = state.historyShown; toast('与服务器的连接断开，正在重连…'); };
}
connect();

function handleEvent(ev) {
  handleEventNow(ev);
  // 文字稿页（review.js）也需要知道素材、忙碌和成品的变化
  document.dispatchEvent(new CustomEvent('xj', { detail: ev }));
}

function handleEventNow(ev) {
  switch (ev.type) {
    case 'upload_progress':
      if (!uploads.has(ev.id)) break; // 别人在传
      Object.assign(uploads.get(ev.id), { got: ev.got, total: ev.total });
      for (const el of document.querySelectorAll('[data-upload]')) el.textContent = uploadText(); // 只改文字，不重画素材列表
      break;
    case 'snapshot':
      state.videos = new Map(ev.videos.map((v) => [v.id, v]));
      state.guest = ev.guest;
      state.canRender = ev.canRender;
      for (const el of document.querySelectorAll('[data-needs-app]')) el.hidden = !ev.canRender;
      $('#reset-btn').hidden = ev.guest;
      if (ev.guest) {
        $('#hello-sub').textContent = '拖入视频，用一句话说清楚想怎么剪。体验链接网速有限，视频最好在 30 MB 以内；内容是共用的，别传私密视频';
        $('#drop-hint').textContent = '视频最好在 30 MB 以内；体验链接是共用的，别传私密视频';
      } else if (ev.sharing) {
        $('#drop-hint').textContent = '演示中：放进来的内容，拿到链接的人都能看到';
      }
      state.sharing = ev.sharing;
      $('#share-note').hidden = !ev.sharing || ev.guest;
      setBusy(ev.busy, ev.busyBy);
      renderSources();
      showVersions(ev.versions);
      if (ev.final) showFinal(ev.final);
      else hideFinal();
      if (!state.historyShown) {
        state.replaying = true;
        renderHistory(ev.chat || []);
        state.replaying = false;
        if ((ev.chat || []).length || ev.final) showView('work');
      } else if (missed && !ev.busy) {
        missed = false;
        redrawChat(ev.chat || []);
      }
      syncErrors(ev.chat || []);
      showExplainerDraft(ev.explainerDraft);
      if (ev.final) finalCard();
      break;
    case 'video_added':
    case 'video_updated':
      state.videos.set(ev.video.id, ev.video);
      renderSources();
      break;
    case 'video_removed':
      state.videos.delete(ev.id);
      renderSources();
      break;
    case 'transcribe_progress': {
      for (const bar of document.querySelectorAll(`[data-bar="${ev.id}"]`)) if (ev.duration) bar.style.width = `${Math.min(99, (ev.sec / ev.duration) * 100)}%`;
      break;
    }
    case 'busy':
      setBusy(ev.busy, ev.by);
      break;
    case 'status': {
      // 长任务的进度（配音 3/7、渲染 45%…），显示在正在执行的工具卡片上
      $('#job-status').textContent = ev.text || '';
      $('#job-status').hidden = !ev.text;
      const chip = [...document.querySelectorAll('.tool-chip:not(.done):not(.error)')].pop();
      if (chip && ev.text) { chip.querySelector('.t-label').textContent = `${TOOL_LABELS[chip.dataset.name] || '处理中'}：${ev.text}`; sumSteps(chip.closest('.steps')); }
      break;
    }
    case 'text': {
      const jc = jobChip();
      if (jc) handleToolEvent({ id: 'job', name: jc.dataset.name, phase: 'end' });
      appendAgentText(ev.delta);
      break;
    }
    case 'job_stopped': {
      const jc = jobChip();
      if (jc) handleToolEvent({ id: 'job', name: jc.dataset.name, phase: 'error', error: '用户点了停止' });
      break;
    }
    case 'tool':
      handleToolEvent(ev);
      break;
    case 'explainer_draft':
      showExplainerDraft(ev.draft);
      break;
    case 'turn_done':
      $('#job-status').hidden = true;
      dropJobChip(); // 还没出结果就结束了：失败，原因已经提示过
      document.querySelectorAll('.steps').forEach(sumSteps);
      if (state.newFinal) { state.newFinal = false; finalCard(); }
      currentTurn = null;
      currentText = null;
      setBusy(false);
      if (missed) connect(); // 重新取一份完整的对话
      break;
    case 'reset':
      $('#messages').innerHTML = '';
      currentTurn = null;
      currentText = null;
      showVersions(null);
      hideFinal();
      showExplainerDraft(null);
      {
        const div = document.createElement('div');
        div.className = 'sys-note';
        div.textContent = '—— 会话已重置 ——';
        $('#messages').appendChild(div);
      }
      showView('home');
      break;
    case 'final':
      showVersions(ev.versions);
      showFinal(ev);
      showTab('final');
      if (state.busy) state.newFinal = true; else finalCard();
      break;
    case 'error':
      // 只提示，不解除忙碌：某个素材转写失败时，小剪可能还在干别的活。忙完由 turn_done 通知
      toast(ev.message);
      if (ev.item) addError(ev.item);
      break;
    case 'error_settled':
      for (const id of ev.ids) settleError(id);
      break;
  }
}

// ---------- 聊天渲染 ----------
/** 重启/刷新后回显之前的对话（只做一次） */
function renderHistory(chat) {
  state.historyShown = true;
  if (!chat.length) return;
  for (const item of chat) {
    if (item.role === 'user') addUserMsg(item.text);
    else if (item.role === 'agent') appendAgentText(item.text);
    else if (item.role === 'tool') {
      handleToolEvent({ id: `h${Math.random()}`, name: item.name, phase: 'start' });
      const last = [...currentTurn.querySelectorAll('.tool-chip')].pop();
      handleToolEvent({ id: last.dataset.call, name: item.name, phase: item.phase, error: item.text });
    } else if (item.role === 'error') {
      addError(item);
    } else if (item.role === 'note') {
      currentTurn = null;
      currentText = null;
    }
  }
  currentTurn = null;
  currentText = null;
}

/** 断线期间漏掉了一部分：按服务端的记录整个重画，没确认的风格卡片原样留着 */
function redrawChat(chat) {
  const card = $('#explainer-card');
  for (const el of [...$('#messages').children]) if (el !== card && !(el.matches('.sys-note') && !chat.length)) el.remove();
  $('#job-status').hidden = true;
  state.newFinal = false;
  currentTurn = null;
  currentText = null;
  state.replaying = true;
  renderHistory(chat);
  state.replaying = false;
  if (card) $('#messages').appendChild(card);
}

function ensureTurn() {
  if (!currentTurn) {
    currentTurn = document.createElement('div');
    currentTurn.className = 'msg agent';
    $('#messages').appendChild(currentTurn);
  }
  return currentTurn;
}

function appendAgentText(delta) {
  const turn = ensureTurn();
  if (!currentText) {
    currentText = document.createElement('div');
    currentText.className = 'msg-text';
    turn.appendChild(currentText);
  }
  currentText.dataset.raw = (currentText.dataset.raw || '') + delta;
  currentText.innerHTML = renderMd(currentText.dataset.raw);
  scrollBottom();
}

/** 模型回复里只处理最常见的 **加粗**，其余原样显示（先转义，防止注入） */
function renderMd(raw) {
  return escapeHtml(raw).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

function handleToolEvent(ev) {
  const turn = ensureTurn();
  const callId = String(ev.id ?? '');
  let chip = [...turn.querySelectorAll('.tool-chip')].find((el) => el.dataset.call === callId);
  const label = TOOL_LABELS[ev.name] || ev.name;
  if (!chip) {
    // 连续的步骤收进同一行，点开才看细节
    let box = turn.lastElementChild;
    if (!box?.classList.contains('steps')) {
      box = document.createElement('details');
      box.className = 'steps';
      box.dataset.from = state.replaying ? '' : Date.now(); // 重放的旧对话没有用时
      box.innerHTML = `<summary><span class="spinner"></span><span class="s-text"></span>${ICON('right')}</summary><div class="step-list"></div>`;
      turn.appendChild(box);
    }
    chip = document.createElement('div');
    chip.className = 'tool-chip';
    chip.dataset.call = callId;
    chip.dataset.name = ev.name;
    chip.innerHTML = '<i class="dot"></i><span class="t-label"></span>';
    box.lastElementChild.appendChild(chip);
  }
  currentText = null; // 步骤之后的文字另起一块
  const labelEl = chip.querySelector('.t-label');
  if (ev.phase === 'start') labelEl.textContent = `${label}…`;
  if (ev.phase === 'end' && !chip.classList.contains('error') && !chip.dataset.stopped) {
    chip.classList.add('done');
    labelEl.textContent = label;
  }
  if (ev.phase === 'error') {
    const stopped = (ev.error || '').startsWith('用户点了停止');
    if (stopped) chip.dataset.stopped = '1';
    chip.classList.add(stopped ? 'done' : 'error');
    labelEl.textContent = stopped ? `${label}：已停下，没有做完` : `${label} 出错：${(ev.error || '').slice(0, 120)}`;
  }
  sumSteps(chip.closest('.steps'));
  scrollBottom();
}

/** 把一组步骤概括成一行：进行中显示当前步骤，做完显示步数和用时 */
function sumSteps(box) {
  if (!box) return;
  const chips = [...box.querySelectorAll('.tool-chip')];
  if (!chips.length) return box.remove();
  const doing = chips.filter((c) => !c.matches('.done, .error')).pop();
  box.classList.toggle('running', !!doing);
  if (!doing && box.dataset.from && !box.dataset.used) box.dataset.used = Math.max(1, Math.round((Date.now() - box.dataset.from) / 1000));
  if (doing) delete box.dataset.used;
  const used = box.dataset.used ? ` · ${fmtDur(+box.dataset.used)}` : '';
  const bad = chips.filter((c) => c.matches('.error')).length;
  const good = chips.length - bad;
  box.querySelector('.s-text').textContent = doing ? doing.querySelector('.t-label').textContent
    : chips.some((c) => c.dataset.stopped) ? '已停下，没有做完' : `${[good && `已完成 ${good} 步`, bad && `${bad} 步出错`].filter(Boolean).join('，')}${used}`;
}

/** 对话末尾的成片卡片 + 语境相关的推荐下一步（点选仅填入输入框，防误触花钱） */
function finalCard() {
  document.querySelector('.final-card')?.remove();
  document.querySelector('.next-chips')?.remove();
  const v = state.versions?.list?.[state.versions.index];
  if (!state.final) return;
  const anim = v?.label === '动画视频';
  const codefilm = v?.label === '实验·代码成片';
  const div = document.createElement('div');
  div.className = 'final-card';
  div.innerHTML = `<span class="file-ico">${ICON('film')}</span><span class="f-name"></span><span class="f-len"></span><button aria-label="保存视频" title="保存视频">${ICON('down')}</button>`;
  div.querySelector('.f-name').textContent = `成片${v ? ` · ${v.label}` : ''}`;
  div.querySelector('.f-len').textContent = state.final.duration ? fmtDur(state.final.duration) : '';
  div.addEventListener('click', (e) => {
    if (e.target.closest('button')) return (desktop ? $('#export-btn') : $('#download-btn')).click();
    showView('work');
    showTab('final');
    if (matchMedia('(max-width: 720px)').matches) document.body.classList.add('folded'); // 手机上一次只放得下一边
  });
  const anchor = $('#explainer-card');
  $('#messages').insertBefore(div, anchor); // 还没确认的风格选择始终在最下面

  const nextList = codefilm
    ? [
      ['调整配色光效', '修改这个代码动画：换成更高级的配色和粒子光效'],
      ['换一首配乐', '给这个代码动画换成科技极简背景音乐'],
      ['改文案节奏', '修改这个代码动画：【写你想改的标题、节奏或画面元素】'],
    ]
    : anim
      ? [
        ['换暗夜风格', '整片换成暗夜科技风'],
        ['换男声配音', '整片换成男声配音'],
        ['改第 1 镜', '把第 1 个镜头改成：【写你想换成的开头或模板】'],
      ]
      : [
        ['加动画卡片', '给这条成片加动画卡片，更有网感'],
        ['爆款高亮字幕', '换成爆款重点词高亮字幕'],
        ['暖色电影感', '给这条成片调成暖色电影感'],
      ];
  // 这里做不了动画：不给点了要花模型钱、最后才报错的入口
  const list = state.canRender ? nextList : anim || codefilm ? [] : nextList.filter(([label]) => label !== '加动画卡片');
  if (!list.length) return scrollBottom();
  const next = document.createElement('div');
  next.className = 'next-chips';
  next.innerHTML = `<span class="nc-label">继续微调：</span>${list.map(([label, say]) => `<button type="button" data-fill="${escapeAttr(say)}">${escapeHtml(label)}</button>`).join('')}`;
  next.addEventListener('click', (e) => {
    const say = e.target.closest('[data-fill]')?.dataset.fill;
    if (say) fillInput(say);
  });
  $('#messages').insertBefore(next, anchor);
  scrollBottom();
}

/** 失败提示：原因留在对话里，带上能直接点的下一步 */
const TAB_NAMES = { review: '文字稿', storyboard: '分镜' };
function addError(item) {
  const div = document.createElement('div');
  div.className = 'msg err-note';
  div.dataset.error = item.id;
  div.innerHTML = `<b>没有做完</b><p></p><div class="err-act">
    ${item.settings ? '<button class="btn" data-act="settings">去设置</button>' : ''}
    ${item.tab ? `<button class="btn" data-act="tab">去「${TAB_NAMES[item.tab]}」页</button>` : ''}
    ${item.retry ? '<button class="btn black" data-act="retry">重试</button>' : ''}</div>`;
  div.querySelector('p').textContent = item.text;
  div.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'settings') openSettings();
    if (act === 'tab') {
      if ($(`#tab-${item.tab}`).hidden) return toast('当前成品已经换了，这一页打不开');
      showTab(item.tab);
      if (matchMedia('(max-width: 720px)').matches) document.body.classList.add('folded');
    }
    if (act === 'retry') {
      e.target.disabled = true;
      try {
        // 和发消息一样，先把刚改的存好，免得 AI 按旧内容做
        if (item.retry.kind === 'chat') {
          if (!(await window.xj.saveReview())) { e.target.disabled = false; return; }
          await saveDraftCard();
        }
        await api('POST', '/api/retry', { id: item.id });
      } catch (err) {
        toast(err.message);
        e.target.disabled = false;
      }
    }
  });
  $('#messages').appendChild(div); // 放最下面，用户一眼看到。不动 currentTurn：素材转写失败时，AI 可能正做到一半
  scrollBottom();
}
const errorEl = (id) => document.querySelector(`[data-error="${id}"]`);
const settleError = (id) => errorEl(id)?.querySelector('[data-act="retry"]')?.remove();
/** 断线重连：补上断开期间的失败提示 */
function syncErrors(chat) {
  for (const c of chat) {
    if (c.role !== 'error') continue;
    if (!errorEl(c.id)) addError(c);
    else if (!c.retry) settleError(c.id);
  }
}

function addUserMsg(text) {
  const div = document.createElement('div');
  div.className = 'msg user';
  div.textContent = text;
  $('#messages').appendChild(div);
  scrollBottom();
  return div;
}

function scrollBottom() {
  const box = $('#messages');
  box.scrollTop = box.scrollHeight;
}

// ---------- 素材列表 ----------
let uploading = 0; // 网页版正在上传的文件数
const uploads = new Map(); // 每一批的进度：编号 -> { got, total, since }。小剪还没报进度时，total 先用文件大小
/** 传了多少、还要多久。按小剪实际收到的算：中转线路会先把文件整个收下再慢慢送，浏览器自己看到的进度不准 */
function uploadText() {
  const list = [...uploads.values()];
  if (!list.some((u) => u.got)) return '传完会自动转写';
  const [got, total] = ['got', 'total'].map((k) => list.reduce((n, u) => n + u[k], 0));
  if (got >= total) return '传完了，正在处理…';
  const spent = (Date.now() - Math.min(...list.map((u) => u.since))) / 1000;
  const left = spent > 4 && got ? (spent / got) * (total - got) : 0;
  return `已传 ${Math.floor((got / total) * 100)}%${left ? `，约还要 ${left > 90 ? `${Math.round(left / 60)} 分钟` : `${Math.max(1, Math.round(left))} 秒`}` : ''}`;
}
function renderSources() {
  const sources = [...state.videos.values()].filter((v) => v.kind === 'source');
  $('#media-count').textContent = sources.length || '';
  $('#source-list').hidden = !sources.length && !uploading;
  // 放在最前面：素材多时列表要横着滑，放最后看不到
  const card = (big) => (uploading ? `<div class="source-item${big ? ' big' : ''}"><div class="s-main"><div class="name">正在上传 ${uploading} 个文件…</div><div class="meta" data-upload>${uploadText()}</div></div></div>` : '') + sources.map((v) => sourceCard(v, big)).join('');
  $('#source-list').innerHTML = card(false);
  $('#media-grid').innerHTML = card(true);
  showSource();
}
function sourceCard(v, big) {
  let status;
  if (v.status === 'transcribing') status = '<span>转写中…</span>';
  else if (v.status === 'error') status = `<span class="status-err" title="${escapeAttr(v.error || '')}">${/没听到有人说话/.test(v.error || '') ? '没有人声，换口播视频' : '转写失败'}</span>`;
  else if (v.wordCount) status = big ? `<span class="status-ok">文字稿 ${v.wordCount} 词</span>` : '';
  else status = `<span>${v.isImage ? '图片' : '无人声'}</span>`;
  const size = big && v.width ? `${v.width}×${v.height}` : '';
  const pic = big && v.width ? (v.isImage ? `<img src="${escapeAttr(v.url)}" alt="" />` : `<video src="${escapeAttr(v.url)}#t=1" muted preload="metadata"></video>`) : `<span class="file-ico">${ICON('film')}</span>`;
  return `<div class="source-item${big ? ' big' : ''}">${pic}<div class="s-main">
      <div class="name" title="${escapeAttr(v.name)}">${escapeHtml(v.name)}</div>
      <div class="meta">${[`<span>${v.id}</span>`, v.isImage ? '' : `<span>${fmtDur(v.duration)}</span>`, size && `<span>${size}</span>`, status].filter(Boolean).join('')}</div>
      ${v.status === 'transcribing' ? `<div class="progress-bar"><div data-bar="${v.id}"></div></div>` : ''}</div></div>`;
}

function escapeHtml(t) {
  return String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
const escapeAttr = escapeHtml;

function fmtDur(sec) {
  if (!sec) return '?s';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m ? `${m}分${s}秒` : `${s}秒`;
}

// ---------- 成品 ----------
const titleOf = () => ([...state.videos.values()].find((v) => v.kind === 'source')?.name || '小剪作品').replace(/\.[^.]+$/, '');
function showFinal(fin) {
  state.final = fin;
  $('#export-wrap').hidden = false;
  $('#final-duration').textContent = fin.duration ? fmtDur(fin.duration) : '';
  const v = state.versions?.list?.[state.versions.index];
  const anim = v?.label === '动画视频';
  const codefilm = v?.label === '实验·代码成片';
  $('#dock').hidden = anim || codefilm; // 这三个入口改的是口播，和动画/代码成片无关
  $('#anim-dock').hidden = !anim;
  $('#code-dock').hidden = !codefilm;
  $('#tab-storyboard').hidden = !anim;
  if (!anim && tab === 'storyboard') showTab('final');
  window.player.load({ url: fin.url, title: codefilm ? '实验·代码成片' : anim ? '动画视频' : titleOf(), label: v?.label || '成片', length: fin.duration });
}
/** 还没有成片时，先把第一条素材放出来看 */
function showSource() {
  if (state.final) return;
  const v = [...state.videos.values()].find((x) => x.kind === 'source' && !x.isImage && x.width);
  $('#final-duration').textContent = v ? `原片 · ${fmtDur(v.duration)}` : '';
  window.player.load(v ? { url: v.url, title: titleOf(), label: '原片', length: v.duration } : {});
}

/** 成品的上一版 / 下一版 */
function showVersions(v) {
  const list = v?.list || [];
  state.versions = v || { list: [], index: -1 };
  $('#version-bar').hidden = list.length < 2;
  if (list.length < 2) return;
  $('#version-label').textContent = `第 ${v.index + 1}/${list.length} 版`;
  updateVersionButtons();
}
function updateVersionButtons() {
  const { list, index } = state.versions || { list: [], index: -1 };
  $('#undo-btn').disabled = state.busy || index <= 0;
  $('#redo-btn').disabled = state.busy || index >= list.length - 1;
}
/** 调接口：成功返回数据，失败按统一错误结构抛出 */
async function api(method, url, body, { keepalive = false } = {}) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  // keepalive：关了页面也会送到。浏览器限制总共 64KB，超了会直接失败，太大的按普通请求发
  const res = await request(url, { method, headers: { 'Content-Type': 'application/json' }, body: text, ...(keepalive && new Blob([text]).size < 60_000 ? { keepalive } : {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(errMsg(data, '操作失败，请重试')), { status: res.status, code: data?.error?.code });
  return data;
}
for (const [id, name] of [['#undo-btn', 'undo'], ['#redo-btn', 'redo']]) {
  $(id).addEventListener('click', async () => {
    $(id).disabled = true;
    try {
      if (!(await window.xj.saveReview())) return updateVersionButtons();
      await api('POST', `/api/versions/${name}`);
    } catch (err) {
      toast(err.message);
      updateVersionButtons();
    }
  });
}

$('#srt-btn').addEventListener('click', async () => {
  try {
    if (desktop) {
      const { path } = await api('POST', '/api/export', { kind: 'srt' });
      toast(`已保存到「下载」：${path.split('/').pop()}`, 'info');
      desktop.reveal(path);
      return;
    }
    const res = await request('/api/subtitles.srt');
    if (!res.ok) throw new Error(errMsg(await res.json().catch(() => null), '保存失败'));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = '小剪字幕.srt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  } catch (err) {
    toast(err.message);
  }
});

// ---------- 动画：挑风格、选配音、改口播，确认后才开始生成 ----------
const SFX_OPTIONS = [['auto', '有音效'], ['subtle', '音效轻一点'], ['off', '不要音效']];
const BGM_OPTIONS = [['auto', '自动配乐'], ['warm', '温暖轻快'], ['tech', '科技极简'], ['corporate', '清爽商务'], ['upbeat', '活力种草'], ['off', '不要配乐']];
const VOICE_OPTIONS = [['female', '女声配音'], ['male', '男声配音']];
let saveDraftCard = async () => {};
function showExplainerDraft(draft) {
  const old = $('#explainer-card');
  // 断线重连会重发同一份预览：用户正在改的内容不能被冲掉
  if (draft && old?.dataset.id === draft.id) return;
  old?.remove();
  if (!draft) return;
  const card = document.createElement('div');
  card.id = 'explainer-card';
  card.className = 'msg agent explainer-card';
  card.dataset.id = draft.id;
  card.innerHTML = `
    <div class="ec-head"><strong>${escapeHtml(draft.title || '动画视频')}</strong><span>约 ${draft.seconds} 秒 · ${draft.shots.length} 个镜头</span></div>
    <div class="ec-themes ${draft.aspect === '16:9' ? 'wide' : ''}" role="radiogroup" aria-label="选择风格">
      ${draft.previews.map((p) => `
        <button class="ec-theme" role="radio" data-theme="${p.theme}">
          <img src="${escapeAttr(p.url)}" alt="${escapeAttr(p.name)}" />
          <span class="ec-name">${escapeHtml(p.name)}${p.theme === draft.theme ? '<em>推荐</em>' : ''}</span>
        </button>`).join('')}
    </div>
    <details class="ec-script"><summary>看口播稿，可以直接改（${draft.shots.length} 句）</summary>
      ${draft.shots.map((s, i) => `
        <label><span>${i + 1}. ${escapeHtml(s.scene)}</span><textarea rows="2" maxlength="120">${escapeHtml(s.narration)}</textarea></label>`).join('')}
    </details>
    <div class="ec-actions">
      <div class="ec-opts">
        <select data-field="voice" aria-label="配音音色">${VOICE_OPTIONS.map(([v, t]) => `<option value="${v}" ${v === (draft.voice || 'female') ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <select data-field="bgm" aria-label="背景音乐">${BGM_OPTIONS.map(([v, t]) => `<option value="${v}" ${v === (draft.bgm || 'auto') ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <select data-field="sfx" aria-label="音效">${SFX_OPTIONS.map(([v, t]) => `<option value="${v}" ${v === draft.sfx ? 'selected' : ''}>${t}</option>`).join('')}</select>
      </div>
      <button class="btn black"></button>
    </div>`;
  const go = card.querySelector('.ec-actions .btn');
  const voiceEl = card.querySelector('select[data-field="voice"]');
  const bgmEl = card.querySelector('select[data-field="bgm"]');
  const sfxEl = card.querySelector('select[data-field="sfx"]');
  let theme = draft.theme;
  // 改了就存：之后无论点按钮还是在聊天里说"开始吧"，用的都是改过的内容
  let savingCard = null;
  saveDraftCard = async () => {
    while (savingCard) await savingCard.catch(() => {}); // 没存上的话 dirty 还在，下面会再存一次
    if (!card.isConnected || card.dataset.dirty !== '1') return;
    card.dataset.dirty = ''; // 先清掉：保存途中又改的会重新标上，不会漏存
    savingCard = api('PUT', `/api/explainers/${draft.id}/draft`, { theme, voice: voiceEl.value, bgm: bgmEl.value, sfx: sfxEl.value, narrations: [...card.querySelectorAll('textarea')].map((t) => t.value) })
      .catch((err) => { card.dataset.dirty = '1'; throw err; })
      .finally(() => { savingCard = null; });
    await savingCard;
  };
  const touched = () => { card.dataset.dirty = '1'; clearTimeout(card.timer); card.timer = setTimeout(() => saveDraftCard().catch(() => {}), 600); };
  card.addEventListener('input', touched);
  const pick = (t) => {
    theme = t;
    card.querySelectorAll('.ec-theme').forEach((b) => {
      b.classList.toggle('on', b.dataset.theme === t);
      b.setAttribute('aria-checked', String(b.dataset.theme === t));
    });
    go.textContent = `用「${draft.previews.find((p) => p.theme === t)?.name || t}」开始生成`;
  };
  card.querySelectorAll('.ec-theme').forEach((b) => b.addEventListener('click', () => { pick(b.dataset.theme); touched(); }));
  pick(theme);
  go.addEventListener('click', async () => {
    const narrations = [...card.querySelectorAll('textarea')].map((t) => t.value.trim());
    const empty = narrations.findIndex((t) => !t);
    if (empty >= 0) {
      card.querySelector('details').open = true;
      return toast(`第 ${empty + 1} 句口播是空的，写一句再开始`);
    }
    setBusy(true);
    ensureJobChip(); // 先放进度条再发请求：一开始就失败时，结束的通知可能比回复先到
    try {
      await api('POST', `/api/explainers/${draft.id}/confirm`, { theme, voice: voiceEl.value, bgm: bgmEl.value, sfx: sfxEl.value, narrations });
    } catch (err) {
      dropJobChip();
      toast(err.message);
      if (err.code !== 'busy') setBusy(false);
    }
  });
  $('#messages').appendChild(card);
  lockCard(state.busy);
  scrollBottom();
}
/** 干活期间整张卡片不能改：这时改的不会进成片，还会随卡片一起消失 */
function lockCard(busy) {
  document.querySelectorAll('#explainer-card :is(button, textarea, select)').forEach((el) => { el.disabled = busy; });
}

/** 界面按钮触发的长任务没有工具卡片，补一张用来显示进度 */
const jobChip = () => document.querySelector('.tool-chip[data-call="job"]:not(.done)');
function ensureJobChip(name = 'confirm_explainer') {
  currentTurn = null;
  handleToolEvent({ id: 'job', name, phase: 'start' });
}
/** 任务没做成：收掉进度条，不留空行 */
function dropJobChip() {
  const chip = jobChip();
  if (!chip) return;
  const turn = chip.closest('.msg');
  const box = chip.closest('.steps');
  chip.remove();
  sumSteps(box);
  if (!turn.children.length) { turn.remove(); currentTurn = null; }
}

// Mac 应用：成品另存到「下载」文件夹并在访达里显示
if (desktop) {
  $('#download-btn').hidden = true;
  $('#export-btn').hidden = false;
  $('#export-btn').addEventListener('click', async () => {
    try {
      const res = await request('/api/export', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(errMsg(data, '保存失败'));
      toast(`已保存到「下载」：${data.path.split('/').pop()}`, 'info');
      desktop.reveal(data.path);
    } catch (err) {
      toast(err.message);
    }
  });
}
function hideFinal() {
  state.final = null;
  $('#export-wrap').hidden = true;
  $('#dock').hidden = true;
  $('#anim-dock').hidden = true;
  $('#code-dock').hidden = true;
  $('#tab-storyboard').hidden = true;
  if (tab === 'storyboard') showTab('final');
  document.querySelector('.final-card')?.remove();
  document.querySelector('.next-chips')?.remove();
  showSource();
}
// 导出菜单
$('#export-menu-btn').addEventListener('click', () => { $('#export-menu').hidden = !$('#export-menu').hidden; });
document.addEventListener('click', (e) => { if (!e.target.closest('#export-wrap') || e.target.closest('#export-menu')) $('#export-menu').hidden = true; });

// ---------- 上传 ----------
const dropzone = $('#dropzone');
const fileInput = $('#file-input');
dropzone.addEventListener('click', () => fileInput.click());
$('#add-btn').addEventListener('click', () => fileInput.click());
document.addEventListener('click', (e) => { if (e.target.closest('[data-pick]')) fileInput.click(); });
fileInput.addEventListener('change', () => addFiles(fileInput.files));
['dragover', 'dragleave', 'drop'].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.toggle('dragover', evt === 'dragover');
    if (evt === 'drop') addFiles(e.dataTransfer.files);
  })
);

if (desktop) $('#drop-hint').textContent = '直接读取原文件，不会复制；自动转写文字稿';
// 拖到窗口任何位置都算导入，避免文件被当成网页打开
document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) $('#drop-cover').hidden = false; });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('#drop-cover').hidden = true; });
document.addEventListener('drop', () => { $('#drop-cover').hidden = true; }, true);
['dragover', 'drop'].forEach((evt) => document.addEventListener(evt, (e) => e.preventDefault()));
document.addEventListener('drop', (e) => {
  if (!dropzone.contains(e.target) && e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});

function addFiles(files) {
  if (!files?.length) return;
  if (desktop && !state.sharing) return importFiles(files); // 演示时主人也和访客一样上传
  return uploadFiles(files);
}

async function importFiles(files) {
  const paths = [...files].map((f) => desktop.pathForFile(f)).filter(Boolean);
  try {
    const res = await request('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(errMsg(data, '导入失败'));
    if (data.skipped?.length) toast(data.skipped.map((s) => `${s.name}：${s.reason}`).join('；'));
  } catch (err) {
    toast(err.message);
  } finally {
    fileInput.value = '';
  }
}

async function uploadFiles(files) {
  if (!files?.length) return;
  const fd = new FormData();
  for (const f of files) fd.append('files', f);
  const n = files.length;
  const id = Math.random().toString(36).slice(2);
  uploads.set(id, { got: 0, total: [...files].reduce((sum, f) => sum + f.size, 0), since: Date.now() });
  uploading += n;
  renderSources();
  try {
    const res = await request(`/api/upload?id=${id}`, { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(errMsg(data, '上传失败'));
    if (data.skipped?.length) toast(data.skipped.map((s) => `${s.name}：${s.reason}`).join('；'));
  } catch (err) {
    toast(err.message);
  } finally {
    uploads.delete(id);
    uploading -= n;
    renderSources();
    fileInput.value = '';
  }
}

// ---------- 发送 ----------
const input = $('#chat-input');
const sendBtn = $('#send-btn');

async function send(text) {
  const raw = (text ?? input.value).trim();
  if (!raw || state.busy) return;
  // 点快捷短语（text）改的是当前成片：不套实验模式，也不动输入框里写到一半的话
  const message = text === undefined && state.experimental && !raw.startsWith('[实验模式]') ? `[实验模式] ${raw}` : raw;
  setBusy(true);
  // 文字稿和动画卡片上刚改的先存好，AI 才看得到；存不上就不发，免得按旧内容做
  try {
    if (!(await window.xj.saveReview())) return setBusy(false);
    await saveDraftCard();
  } catch (err) {
    toast(`刚才的修改没存上，消息没有发出：${err.message}`);
    return setBusy(false);
  }
  showView('work');
  const bubble = addUserMsg(message);
  if (text === undefined) { input.value = ''; grow(); }
  try {
    const res = await request('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(errMsg(data, '发送失败')), { busy: res.status === 409 });
  } catch (err) {
    // 没发出去：那句话放回输入框，不用重打
    toast(err.message);
    bubble.remove();
    if (!input.value) { input.value = raw; grow(); updateBoxHint(); }
    if (!err.busy && (state.busyBy === 'guest') === state.guest) setBusy(false); // 对方正在用：等它做完的通知再解锁
  }
}

sendBtn.addEventListener('click', () => (!state.busy ? send() : justStarted() ? null : stop()));
/** 刚开始的半秒内不当成要停：多半是手快双击了 */
const justStarted = () => Date.now() - state.busyAt < 500;
/** 停止正在干的这一轮。真正停下由 turn_done 通知 */
async function stop() {
  sendBtn.disabled = true;
  sendBtn.title = '停止中…';
  try {
    await api('POST', '/api/stop');
  } catch (err) {
    toast(err.message);
    setBusy(state.busy, state.busyBy);
  }
}
/** 找出输入框里所有【待填槽位】并按 Tab 依次选中，方便新手改几个字就能发 */
const SLOT_RE = /【[^】]+】/g;
function selectNextSlot(fromPos = 0) {
  const val = input.value;
  const slots = [...val.matchAll(SLOT_RE)].map((m) => [m.index, m.index + m[0].length]);
  if (!slots.length) return false;
  const next = slots.find(([s]) => s >= fromPos) || slots[0];
  input.focus();
  input.setSelectionRange(next[0], next[1]);
  return true;
}
function updateBoxHint() {
  const hint = $('.box-hint');
  if (!hint) return;
  hint.textContent = SLOT_RE.test(input.value) ? 'Tab 跳到下一处填空，↵ 发送' : 'Shift + ↵ 换行，↵ 发送';
  SLOT_RE.lastIndex = 0;
}
let filled = ''; // 上一次点推荐填进去的话：还原样在末尾就换掉
function fillInput(say) {
  document.body.classList.remove('folded');
  let mine = input.value;
  if (filled && (mine === filled || mine.endsWith(`\n${filled}`))) mine = mine.slice(0, -filled.length);
  mine = mine.trim() ? `${mine.trimEnd()}\n` : ''; // 用户自己写的留着，接在后面
  input.value = mine + say;
  filled = say;
  grow();
  updateBoxHint();
  if (!selectNextSlot(mine.length)) input.focus();
}

input.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    if (e.shiftKey) return;
    // 最后一处已经选中了就放行，不然只用键盘的人出不了输入框
    const slots = [...input.value.matchAll(SLOT_RE)];
    const last = slots.at(-1);
    const done = last && input.selectionStart === last.index && input.selectionEnd === last.index + last[0].length;
    if (!done && selectNextSlot(input.selectionEnd || 0)) {
      e.preventDefault();
      return;
    }
    if (!input.value.trim() && document.body.dataset.view === 'home') {
      const sample = $('#ideas button[data-say*="【"]')?.dataset.say;
      if (sample) {
        e.preventDefault();
        fillInput(sample);
      }
    }
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { // 输入法选字时的回车不算发送
    e.preventDefault();
    send();
  }
});
// 首页点推荐只填进输入框（带【填空】的自动选中第一空），还能改；剪辑页点无填空的快捷短语直接发
for (const box of ['#chips', '#ideas']) $(box).addEventListener('click', (e) => {
  const say = e.target.closest('[data-say]')?.dataset.say;
  if (!say) return;
  if (document.body.dataset.view === 'work' && !say.includes('【')) return send(say);
  fillInput(say);
});
/** 输入框跟着内容长高 */
function grow() { input.style.height = 'auto'; input.style.height = `${Math.min(160, input.scrollHeight)}px`; }
input.addEventListener('input', () => { grow(); updateBoxHint(); });

/** by：这一轮是谁发起的（owner 主人 / guest 演示链接的访客）。不传就是自己 */
function setBusy(busy, by = state.guest ? 'guest' : 'owner') {
  if (busy && !state.busy) state.busyAt = Date.now();
  state.busy = busy;
  state.busyBy = by;
  const mine = (by === 'guest') === state.guest;
  const canStop = busy && (mine || !state.guest); // 访客不能停主人的任务
  sendBtn.innerHTML = ICON(canStop ? 'stop' : 'send');
  sendBtn.title = canStop ? '停止' : busy ? '等待中' : '发送';
  sendBtn.setAttribute('aria-label', sendBtn.title);
  sendBtn.classList.toggle('stop', canStop);
  sendBtn.disabled = busy && !canStop;
  $('#reset-btn').disabled = busy;
  $('#busy-dot').hidden = !busy;
  updateVersionButtons();
  lockCard(busy);
  input.placeholder = !busy
    ? (state.experimental ? '实验模式已开启：描述你想让 AI 写代码生成的动效视频…' : '告诉小剪你想怎么剪…')
    : mine ? '小剪正在干活…' : state.guest ? '主人正在用小剪，等一下再发…' : '演示链接的访客正在用小剪…';
}

// ---------- 实验模式开关 + 代码成片源码查看 ----------
function setExperimental(on) {
  state.experimental = !!on;
  const btn = $('#exp-toggle');
  btn.classList.toggle('on', state.experimental);
  btn.setAttribute('aria-pressed', String(state.experimental));
  $('#exp-bar').hidden = !state.experimental;
  if (!state.busy) input.placeholder = state.experimental ? '实验模式已开启：描述你想让 AI 写代码生成的动效视频…' : '告诉小剪你想怎么剪…';
}
$('#exp-toggle').addEventListener('click', () => setExperimental(!state.experimental));
$('#exp-sample').addEventListener('click', () => fillInput('做一条 12 秒竖屏动态粒子与几何光效动画，主题：【如：AI 产品发布会开场】，核心卖点：【卖点1、卖点2】，深色科技感'));

let currentCodeFilm = null;
$('#code-view-btn').addEventListener('click', async () => {
  try {
    const res = await api('GET', '/api/codefilm/current');
    if (!res.active) return toast('当前成片不是代码成片');
    currentCodeFilm = res;
    $('#code-modal-title').textContent = `实验模式 · ${res.title || '动画源码'}`;
    $('#code-modal-meta').textContent = `${res.aspect} · ${Math.round(res.duration || 0)} 秒 · 双击下载的 HTML 文件即可离线在浏览器里播放`;
    $('#code-modal-pre').textContent = res.code || '';
    $('#code-modal').hidden = false;
  } catch (err) {
    toast(err.message);
  }
});
$('#code-modal-x').addEventListener('click', () => ($('#code-modal').hidden = true));
$('#code-copy-btn').addEventListener('click', async () => {
  if (!currentCodeFilm?.code) return;
  try {
    await navigator.clipboard.writeText(currentCodeFilm.code);
    toast('源码已复制到剪贴板', 'info');
  } catch {
    toast('复制失败，请手动选中复制');
  }
});
$('#code-download-btn').addEventListener('click', () => {
  if (!currentCodeFilm?.html) return;
  const blob = new Blob([currentCodeFilm.html], { type: 'text/html;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(currentCodeFilm.title || '小剪代码成片').replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.html`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
});
$('#code-edit-btn').addEventListener('click', () => fillInput('修改这个代码动画：【写你想调整的配色、动效节奏或文字】'));

// ---------- 重置 ----------
$('#reset-btn').addEventListener('click', () => {
  if (state.busy) return toast('小剪正在干活，等这一轮完成后再重置');
  $('#reset-modal').hidden = false;
  $('#reset-no').focus();
});
$('#reset-no').addEventListener('click', () => ($('#reset-modal').hidden = true));
$('#reset-yes').addEventListener('click', async () => {
  $('#reset-modal').hidden = true;
  try {
    if (!(await window.xj.saveReview())) return; // 文字稿上刚改的先存好，重置后还在
    const res = await request('/api/reset', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(errMsg(data, '重置失败'));
  } catch (err) {
    toast(err.message);
  }
});

// ---------- 设置（Mac 应用填 Key） ----------
const KEY_HELP = {
  DASHSCOPE_API_KEY: '用于语音转写和剪辑决策。获取：<a href="https://bailian.console.aliyun.com/?tab=model#/api-key" target="_blank">阿里云百炼控制台 → API Key</a>',
  ARK_API_KEY: '当前模型走火山方舟时需要。获取：<a href="https://console.volcengine.com/ark" target="_blank">火山方舟控制台 → API Key 管理</a>',
};
let settingsData = null;

async function loadSettings() {
  try {
    const res = await request('/api/settings');
    if (!res.ok) {
      settingsData = { configurable: false, keys: {}, requiredKeys: [] };
      return settingsData;
    }
    settingsData = await res.json();
    return settingsData;
  } catch {
    settingsData = { configurable: false, keys: {}, requiredKeys: [] };
    return settingsData;
  }
}

function renderSettingsFields() {
  const box = $('#settings-fields');
  box.innerHTML = '';
  for (const [name, info] of Object.entries(settingsData.keys)) {
    const required = settingsData.requiredKeys.includes(name);
    if (!required && !info.set) continue; // 用不到的 Key 不打扰用户
    const div = document.createElement('div');
    div.className = 'field';
    div.innerHTML = `
      <label for="f-${name}"><span>${info.label}</span>${required ? '<span class="badge-req">必填</span>' : '<span>选填</span>'}</label>
      <input id="f-${name}" data-key="${name}" type="password" autocomplete="off" spellcheck="false"
        placeholder="${info.set ? `已填写（${escapeAttr(info.masked)}），留空不修改` : '粘贴 Key'}" />
      <div class="help">${KEY_HELP[name] || ''}</div>`;
    box.appendChild(div);
  }
  $('#settings-status').innerHTML = '';
}

async function openSettings() {
  await loadSettings();
  renderSettingsFields();
  $('#settings-modal').hidden = false;
}

$('#settings-btn').addEventListener('click', openSettings);
for (const b of ['#settings-cancel', '#settings-x']) $(b).addEventListener('click', () => ($('#settings-modal').hidden = true));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }); });
$('#settings-save').addEventListener('click', async () => {
  const patch = {};
  for (const input of document.querySelectorAll('#settings-fields input')) {
    if (input.value.trim()) patch[input.dataset.key] = input.value.trim();
  }
  try {
    const res = await request('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(errMsg(data, '保存失败'));
    settingsData = data;
    renderSettingsFields();
    await checkKeys();
  } catch (err) {
    $('#settings-status').innerHTML = `<span class="bad">${escapeHtml(err.message)}</span>`;
  }
});
$('#settings-check').addEventListener('click', checkKeys);

async function checkKeys() {
  $('#settings-status').textContent = '检测中…';
  try {
    const res = await request('/api/settings/check', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(errMsg(data, '检测失败'));
    const { checks } = data;
    $('#settings-status').innerHTML = Object.entries(checks || {})
      .filter(([name]) => settingsData.requiredKeys.includes(name) || settingsData.keys[name]?.set)
      .map(([name, r]) => `<div class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✗'} ${escapeHtml(settingsData.keys[name].label)}：${escapeHtml(r.message)}</div>`)
      .join('');
  } catch (err) {
    $('#settings-status').innerHTML = `<span class="bad">${escapeHtml(err.message)}</span>`;
  }
}

// 外部链接（获取 Key 的控制台）用系统浏览器打开
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[target="_blank"]');
  if (a && desktop) {
    e.preventDefault();
    desktop.openExternal(a.href);
  }
});

(async () => {
  const s = await loadSettings();
  if (!s.configurable) return;
  $('#settings-btn').hidden = false;
  $('#source-btn').hidden = true; // 有「设置」的地方，源代码链接放在设置里
  // 第一次打开、必填 Key 没填：直接弹设置
  if (s.requiredKeys.some((k) => !s.keys[k]?.set)) openSettings();
})();

// ---------- 首页 / 剪辑台，成片 / 文字稿 / 素材 ----------
const hour = new Date().getHours();
$('#hello').textContent = `${hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : '晚上好'}，今天想剪点什么？`;
let tab = 'final';
function showView(name) {
  document.body.dataset.view = name;
  $('#nav-home').classList.toggle('on', name === 'home');
  $('#nav-work').classList.toggle('on', name === 'work');
  if (name === 'home') window.player.pause();
  tellTab();
  scrollBottom();
}
function showTab(name) {
  tab = name;
  for (const [t, pane] of [['final', '#pane-final'], ['review', '#review-view'], ['storyboard', '#pane-storyboard'], ['media', '#pane-media']]) {
    $(`#tab-${t}`).classList.toggle('active', t === name);
    $(`#tab-${t}`).setAttribute('aria-selected', String(t === name));
    $(pane).hidden = t !== name;
  }
  if (name !== 'final') window.player.pause();
  tellTab();
}
/** 文字稿页要知道自己是不是正显示着 */
function tellTab() {
  document.dispatchEvent(new CustomEvent('xj', { detail: { type: 'tab', name: document.body.dataset.view === 'work' ? tab : 'home' } }));
}
$('#nav-home').addEventListener('click', () => showView('home'));
$('#nav-work').addEventListener('click', () => showView('work'));
for (const t of ['final', 'review', 'storyboard', 'media']) $(`#tab-${t}`).addEventListener('click', () => showTab(t));
$('#fold-btn').addEventListener('click', () => document.body.classList.toggle('folded'));
$('#to-stage').addEventListener('click', () => document.body.classList.add('folded'));
// 画面下面的三个快捷入口：都到文字稿页，直接滚到对应的地方
$('#dock').addEventListener('click', (e) => {
  const go = e.target.closest('[data-go]')?.dataset.go;
  if (!go) return;
  showTab('review');
  document.dispatchEvent(new CustomEvent('xj', { detail: { type: 'review_final' } })); // 换到当前成片用的那条素材
  if (go !== 'text') setTimeout(() => document.querySelector(go === 'styles' ? '#rv-sub' : '#rv-cards-box')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 250);
});
// 动画成片下面的快捷入口：打开分镜微调台
$('#anim-dock').addEventListener('click', (e) => {
  const go = e.target.closest('[data-anim-go]')?.dataset.animGo;
  if (!go) return;
  showTab('storyboard');
  if (go === 'style') setTimeout(() => document.querySelector('#sb-themes')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 150);
});

// 给 review.js / storyboard.js 用
window.xj = { justStarted, state, api, toast, fmtDur, escapeHtml, showTab, setBusy, ensureJobChip, dropJobChip, fillInput };

// ---------- 提示 ----------
let toastTimer;
function toast(msg, kind) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${kind ? ` ${kind}` : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 5000);
}
