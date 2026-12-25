/* 成片播放器：画面、播放控制、带缩略图的时间线 */
window.player = (() => {
  const $ = (s) => document.querySelector(s);
  const video = $('#final-video');
  const scroll = $('#tl-scroll');
  const inner = $('#tl-inner');
  const icon = (id) => `<svg><use href="#i-${id}"/></svg>`;
  let duration = 0;
  let thumbs = null; // { url, frames: [canvas] }
  let job = 0;

  const clock = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const fine = (t) => `${clock(t)}.${String(Math.floor((t % 1) * 100)).padStart(2, '0')}`;

  /** 换一条视频；url 为空表示没有可放的 */
  function load({ url, title = '', label = '', length = 0 } = {}) {
    $('#canvas-empty').hidden = !!url;
    $('#timeline').hidden = !url;
    video.hidden = !url;
    $('#final-title').textContent = title;
    $('#strip-label').textContent = label;
    $('#strip-label').hidden = !label;
    if (!url) { video.removeAttribute('src'); video.load(); thumbs = null; duration = 0; return; }
    if (video.getAttribute('src') === url) return;
    video.src = url;
    duration = length;
    thumbs = null;
    layout();
    makeThumbs(url);
  }

  video.addEventListener('loadedmetadata', () => { duration = video.duration || duration; layout(); });
  video.addEventListener('play', () => { $('#play-btn').innerHTML = icon('pause'); $('#play-btn').setAttribute('aria-label', '暂停'); });
  // 正在播时换了一条视频，浏览器只报 emptied、不报 pause
  for (const ev of ['pause', 'emptied']) video.addEventListener(ev, () => { $('#play-btn').innerHTML = icon('play'); $('#play-btn').setAttribute('aria-label', '播放'); });
  video.addEventListener('click', toggle);
  function toggle() { if (video.paused) video.play().catch(() => {}); else video.pause(); }
  const seek = (t) => { video.currentTime = Math.max(0, Math.min(duration, t)); };
  $('#play-btn').addEventListener('click', toggle);
  $('#to-start').addEventListener('click', () => seek(0));
  $('#to-end').addEventListener('click', () => seek(duration));

  // ---------- 时间线 ----------
  const zoom = $('#zoom');
  const setZoom = (v) => { zoom.value = v; layout(); };
  zoom.addEventListener('input', layout);
  $('#zoom-out').addEventListener('click', () => setZoom(+zoom.value - 0.5));
  $('#zoom-in').addEventListener('click', () => setZoom(+zoom.value + 0.5));
  $('#zoom-fit').addEventListener('click', () => setZoom(1));
  new ResizeObserver(() => layout()).observe(scroll);

  function layout() {
    const w = Math.round((scroll.clientWidth - 24) * zoom.value);
    if (!duration || w <= 0) return;
    inner.style.width = `${w}px`;
    // 刻度：每格至少 70 像素
    const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => (s / duration) * w >= 70) || 1200;
    let html = '';
    for (let t = 0; t <= duration; t += step) html += `<span style="left:${(t / duration) * 100}%">${clock(t)}</span>`;
    $('#ruler').innerHTML = html;
    draw(w);
    move();
  }

  function draw(w) {
    const c = $('#strip');
    const h = 48;
    c.width = w * 2; c.height = h * 2;
    c.style.width = `${w}px`;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#d9dadd';
    ctx.fillRect(0, 0, c.width, c.height);
    if (!thumbs?.frames.length) return;
    const f0 = thumbs.frames[0];
    const tw = Math.max(20, (f0.width / f0.height) * c.height);
    for (let x = 0; x < c.width; x += tw) {
      const i = Math.min(thumbs.frames.length - 1, Math.floor(((x + tw / 2) / c.width) * thumbs.total));
      ctx.drawImage(thumbs.frames[Math.min(i, thumbs.frames.length - 1)], x, 0, tw, c.height);
    }
  }

  // 抽画面一律排队，同一时间只开一个看不见的播放器：开多了会互相抢，抽不出来
  let queue = Promise.resolve();
  const inLine = (fn) => (queue = queue.then(fn, fn));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 从视频里按时间抽画面。times 收到总时长，返回要抽的时间点；each 每抽到一张调用一次，返回 false 就停 */
  async function grab(url, times, each) {
    const v = document.createElement('video');
    const once = (ev) => new Promise((ok, no) => {
      const t = setTimeout(() => no(new Error('等太久')), 8000);
      v.addEventListener(ev, () => { clearTimeout(t); ok(); }, { once: true });
      v.addEventListener('error', () => { clearTimeout(t); no(new Error('读不出画面')); }, { once: true });
    });
    try {
      const ready = once('loadeddata');
      v.muted = true; v.preload = 'auto'; v.src = url;
      await ready;
      for (const at of times(v.duration)) {
        const seeked = once('seeked');
        v.currentTime = Math.max(0, Math.min(v.duration - 0.05, at));
        await seeked;
        const c = document.createElement('canvas');
        c.height = 96; c.width = Math.round((v.videoWidth / v.videoHeight) * 96) || 54;
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        if (each(c) === false) return;
      }
    } finally { v.removeAttribute('src'); v.load(); }
  }

  /** 时间线缩略图：边抽边画，失败隔一会儿再试，最多三次 */
  function makeThumbs(url) {
    const me = ++job;
    return inLine(async () => {
      for (let tries = 0; tries < 3 && me === job; tries++) {
        try {
          const t = { frames: [], total: 1 };
          await grab(url, (len) => {
            t.total = Math.min(36, Math.max(10, Math.ceil(len)));
            return Array.from({ length: t.total }, (_, i) => ((i + 0.5) / t.total) * len);
          }, (c) => {
            if (me !== job) return false;
            thumbs = t;
            t.frames.push(c);
            if (t.frames.length % 4 === 0 || t.frames.length === t.total) draw(inner.clientWidth);
          });
          return;
        } catch { await pause(800); }
      }
    });
  }

  function move() {
    const t = video.currentTime || 0;
    $('#t-now').textContent = fine(t);
    $('#t-all').textContent = fine(duration);
    $('#head').style.left = `${duration ? (t / duration) * 100 : 0}%`;
  }
  (function tick() {
    if (!video.paused) {
      move();
      const x = $('#head').offsetLeft;
      if (x < scroll.scrollLeft || x > scroll.scrollLeft + scroll.clientWidth - 40) scroll.scrollLeft = x - 40;
    }
    requestAnimationFrame(tick);
  })();
  video.addEventListener('seeked', move);
  video.addEventListener('timeupdate', move);

  let dragging = false;
  const at = (e) => { const r = inner.getBoundingClientRect(); seek(((e.clientX - r.left) / r.width) * duration); move(); };
  inner.addEventListener('pointerdown', (e) => { dragging = true; inner.setPointerCapture(e.pointerId); at(e); });
  inner.addEventListener('pointermove', (e) => { if (dragging) at(e); });
  inner.addEventListener('pointerup', () => { dragging = false; });
  inner.addEventListener('pointercancel', () => { dragging = false; });

  return { load, seek, pause: () => video.pause() };
})();
