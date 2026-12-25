// 动画成片分镜微调台：查看每镜模板/口播/画面文字，零大模型费用直接改字、换主题、换配音，只重画改动镜头。
const { state: app, api, toast, escapeHtml, showTab, setBusy, ensureJobChip, dropJobChip, fillInput } = window.xj;
const root = document.querySelector('#pane-storyboard');

let data = null;
let draft = null; // { theme, voice, sfx, shots: [{ index, narration, textParams }] }
let visible = false;
let loadSeq = 0;

root.innerHTML = `
  <div class="rv-empty" id="sb-empty"></div>
  <div class="rv-main" id="sb-main" hidden>
    <div class="rv-side sb-side">
      <div class="sb-meta">
        <strong id="sb-title"></strong>
        <span class="hint" id="sb-sub"></span>
      </div>
      <div class="sb-qa" id="sb-qa" hidden></div>
      <div class="rv-field" id="sb-themes"><span>视觉风格</span><div class="sb-theme-grid" id="sb-theme-grid"></div></div>
      <div class="rv-field"><span>配音音色</span><div class="seg" id="sb-voice"><button data-voice="female">女声</button><button data-voice="male">男声</button></div></div>
      <div class="rv-field"><span>背景音乐</span><select id="sb-bgm"><option value="auto">自动配乐</option><option value="warm">温暖轻快</option><option value="tech">科技极简</option><option value="corporate">清爽商务</option><option value="upbeat">活力种草</option><option value="off">不要配乐</option></select></div>
      <div class="rv-field"><span>动作音效</span><select id="sb-sfx"><option value="auto">有音效</option><option value="subtle">音效轻一点</option><option value="off">不要音效</option></select></div>
      <div class="rv-foot"><button class="btn black" id="sb-render">重新出片</button><p class="hint" id="sb-hint">只重画改动镜头，不花大模型费用</p></div>
    </div>
    <div class="sb-list" id="sb-list"></div>
  </div>`;

const $ = (s) => root.querySelector(s);
const clock = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

function showEmpty(msg) {
  $('#sb-main').hidden = true;
  $('#sb-empty').hidden = false;
  $('#sb-empty').innerHTML = `<svg><use href="#i-card"/></svg><p>${escapeHtml(msg)}</p>`;
}

function initDraft(d) {
  draft = {
    theme: d.theme,
    voice: d.voice || 'female',
    bgm: d.bgm || 'off',
    sfx: d.sfx || 'auto',
    shots: d.shots.map((s) => ({
      index: s.index,
      narration: s.narration,
      textParams: Object.fromEntries(s.fields.map((f) => [f.key, f.value])),
    })),
  };
}

function isDirty() {
  if (!data || !draft) return false;
  if (draft.theme !== data.theme || draft.voice !== (data.voice || 'female') || draft.bgm !== (data.bgm || 'off') || draft.sfx !== (data.sfx || 'auto')) return true;
  return data.shots.some((s, i) => {
    const cur = draft.shots[i];
    if (!cur || cur.narration.trim() !== s.narration.trim()) return true;
    return s.fields.some((f) => String(cur.textParams[f.key] ?? '').trim() !== String(f.value ?? '').trim());
  });
}

function updateActionState() {
  const btn = $('#sb-render');
  const dirty = isDirty();
  const again = !!data?.sound_note; // 配乐没加上：不改别的也能再出一次
  btn.disabled = app.busy || !app.canRender || !(dirty || again);
  $('#sb-hint').textContent = app.busy
    ? '小剪正在处理中…'
    : !app.canRender ? '网页版不能重新出片，请在小剪 Mac 应用里改'
    : again && !dirty ? '配乐或音效没加上，点「重新出片」再试一次'
    : dirty
      ? '改动已就绪：点击重新出片（不花大模型费用）'
      : '修改任意镜头文字、风格或配音后即可重新出片';
  root.querySelectorAll('textarea, input, select, .sb-theme-btn, #sb-voice button').forEach((el) => {
    el.disabled = app.busy;
  });
}

function renderPanel() {
  if (!data) return;
  $('#sb-empty').hidden = true;
  $('#sb-main').hidden = false;
  $('#sb-title').textContent = data.title || '动画视频';
  $('#sb-sub').textContent = `${data.aspect} · ${Math.round(data.duration || 0)} 秒 · ${data.shots.length} 个镜头`;

  const qaBox = $('#sb-qa');
  if (data.qa) {
    qaBox.hidden = false;
    qaBox.className = `sb-qa ${data.qa.passed ? 'ok' : 'warn'}`;
    qaBox.textContent = data.qa.passed
      ? '✓ 自动质检通过（时长、音轨、版面均正常）'
      : `⚠ 自动质检提醒：${data.qa.issues.map((x) => `第 ${x.shot} 镜${x.problems.join('/')}`).join('；') || '请复查成片'}`;
  } else {
    qaBox.hidden = true;
  }
  if (data.sound_note) {
    qaBox.textContent = `⚠ ${data.sound_note}${data.qa ? ` ${qaBox.textContent}` : ''}`;
    qaBox.className = 'sb-qa warn';
    qaBox.hidden = false;
  }

  $('#sb-theme-grid').innerHTML = data.themes.map((t) =>
    `<button type="button" class="sb-theme-btn${draft.theme === t.id ? ' on' : ''}" data-theme="${t.id}" title="${escapeHtml(t.desc)}">${escapeHtml(t.name)}</button>`,
  ).join('');
  root.querySelectorAll('#sb-voice button').forEach((b) => b.classList.toggle('on', b.dataset.voice === draft.voice));
  $('#sb-bgm').value = draft.bgm;
  $('#sb-sfx').value = draft.sfx;

  $('#sb-list').innerHTML = data.shots.map((s, i) => `
    <article class="sb-card${s.issue ? ' has-issue' : ''}" data-shot="${i}">
      <header class="sb-card-head">
        <span class="sb-no">镜头 ${s.index}</span>
        <span class="sb-tpl">${escapeHtml(s.templateName)}</span>
        <button type="button" class="sb-time" data-seek="${s.start}" title="跳到成片这里看画面">${clock(s.start)} – ${clock(s.end)}</button>
        ${s.issue ? `<span class="sb-warn">${escapeHtml(s.issue.problems.join('、'))}</span>` : ''}
        <i class="bar-gap"></i>
        ${app.canRender ? `<button type="button" class="sb-ai" data-ai="${s.index}">让 AI 重做</button>` : ''}
      </header>
      <label class="sb-field">
        <span>口播词</span>
        <textarea rows="2" maxlength="120" data-nar="${i}">${escapeHtml(draft.shots[i].narration)}</textarea>
      </label>
      ${s.fields.length ? `<div class="sb-fields">${s.fields.map((f) => `
        <label class="sb-field inline">
          <span>${escapeHtml(f.label)}<em>≤${f.max}字</em></span>
          <input type="text" maxlength="${f.max}" data-param-shot="${i}" data-param-key="${escapeHtml(f.key)}" value="${escapeHtml(draft.shots[i].textParams[f.key] ?? '')}" placeholder="${f.required ? '必填' : '选填，留空不显示'}" />
        </label>`).join('')}</div>` : ''}
    </article>`).join('');

  updateActionState();
}

async function load() {
  const seq = ++loadSeq;
  try {
    const res = await api('GET', '/api/explainer/current');
    if (seq !== loadSeq) return;
    if (!res.active) {
      data = null;
      draft = null;
      showEmpty('当前成片不是动画视频，生成动画后就能在这里逐镜微调。');
      return;
    }
    // 成品没变、手上有没出片的改动（切走又回来、上次出片失败）：留着，不用重填
    const keep = isDirty() && JSON.stringify(res) === JSON.stringify(data);
    data = res;
    if (!keep) initDraft(res);
    renderPanel();
  } catch (err) {
    if (seq !== loadSeq) return;
    data = null;
    draft = null;
    showEmpty(err.message);
  }
}

$('#sb-theme-grid').addEventListener('click', (e) => {
  const t = e.target.closest('[data-theme]')?.dataset.theme;
  if (!t || !draft || app.busy) return;
  draft.theme = t;
  root.querySelectorAll('.sb-theme-btn').forEach((b) => b.classList.toggle('on', b.dataset.theme === t));
  updateActionState();
});

$('#sb-voice').addEventListener('click', (e) => {
  const v = e.target.closest('[data-voice]')?.dataset.voice;
  if (!v || !draft || app.busy) return;
  draft.voice = v;
  root.querySelectorAll('#sb-voice button').forEach((b) => b.classList.toggle('on', b.dataset.voice === v));
  updateActionState();
});

$('#sb-bgm').addEventListener('change', (e) => {
  if (!draft) return;
  draft.bgm = e.target.value;
  updateActionState();
});

$('#sb-sfx').addEventListener('change', (e) => {
  if (!draft) return;
  draft.sfx = e.target.value;
  updateActionState();
});

$('#sb-list').addEventListener('input', (e) => {
  if (!draft) return;
  const narIdx = e.target.dataset.nar;
  if (narIdx !== undefined) {
    draft.shots[Number(narIdx)].narration = e.target.value;
    updateActionState();
    return;
  }
  const pShot = e.target.dataset.paramShot;
  const pKey = e.target.dataset.paramKey;
  if (pShot !== undefined && pKey) {
    draft.shots[Number(pShot)].textParams[pKey] = e.target.value;
    updateActionState();
  }
});

$('#sb-list').addEventListener('click', (e) => {
  const seekBtn = e.target.closest('[data-seek]');
  if (seekBtn) {
    const t = Number(seekBtn.dataset.seek) || 0;
    showTab('final');
    window.player.seek(t + 0.35);
    return;
  }
  const aiBtn = e.target.closest('[data-ai]');
  if (aiBtn) {
    const idx = aiBtn.dataset.ai;
    fillInput(`把第 ${idx} 个镜头改成：【写你想换成的表达或画面模板】`);
  }
});

$('#sb-render').addEventListener('click', async () => {
  if (!data || !draft || app.busy) return;
  const changedShots = [];
  for (let i = 0; i < data.shots.length; i++) {
    const orig = data.shots[i];
    const cur = draft.shots[i];
    const nar = cur.narration.trim();
    if (!nar) return toast(`第 ${orig.index} 个镜头的口播不能为空`);
    const patch = { index: orig.index };
    let shotChanged = false;
    if (nar !== orig.narration.trim()) {
      patch.narration = nar;
      shotChanged = true;
    }
    const textParams = {};
    let paramsChanged = false;
    for (const f of orig.fields) {
      const val = String(cur.textParams[f.key] ?? '').trim();
      if (f.required && !val) return toast(`第 ${orig.index} 个镜头的「${f.label}」不能为空`);
      if (val !== String(f.value ?? '').trim()) {
        textParams[f.key] = val;
        paramsChanged = true;
      }
    }
    if (paramsChanged) {
      patch.textParams = textParams;
      shotChanged = true;
    }
    if (shotChanged) changedShots.push(patch);
  }
  setBusy(true);
  ensureJobChip('edit_explainer'); // 先放进度条再发请求：一开始就失败时，结束的通知可能比回复先到
  try {
    await api('POST', '/api/explainer/quick-edit', {
      project_id: data.project_id,
      theme: draft.theme,
      voice: draft.voice,
      bgm: draft.bgm,
      sfx: draft.sfx,
      shots: changedShots,
    });
    showTab('final');
  } catch (err) {
    dropJobChip();
    toast(err.message);
    if (err.code !== 'busy') setBusy(false);
  }
});

document.addEventListener('xj', ({ detail: ev }) => {
  if (ev.type === 'tab') {
    visible = ev.name === 'storyboard';
    if (visible) load();
  } else if (ev.type === 'final' || ev.type === 'snapshot') {
    if (visible) load();
  } else if (ev.type === 'reset') {
    data = null;
    draft = null;
    if (visible) showEmpty('还没有动画成片');
  } else if (ev.type === 'busy' || ev.type === 'turn_done') {
    if (data) updateActionState();
  }
});
