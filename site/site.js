const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
const still=matchMedia('(prefers-reduced-motion:reduce)').matches;
// 手机、平板竖屏。同样的条件写在 style.css 里，要改一起改
const tall=matchMedia('(max-width:900px) and (max-aspect-ratio:1/1)');
const mix=(a,b,t)=>a+(b-a)*t,cl=t=>Math.max(0,Math.min(1,t)),ease=t=>t*t*(3-2*t);

// 玻璃剪刀：打开页面时剪一下，往下滚时慢慢合上
const glass=$('.glass');let intro=still?1:0;
const snip=t=>t<.42?mix(30,5,ease(t/.42)):mix(5,23,ease((t-.42)/.58));
function blades(){const p=cl(scrollY/innerHeight);glass.style.setProperty('--a',mix(snip(intro),4,ease(p))+'deg');glass.style.transform=`translate(${-p*14}vw,${p*10}vh) rotate(${-34-p*20}deg)`}

// 真实界面：镜头从输入框拉远，再依次换到剪辑中、剪完
const demo=$('.demo'),cam=$('.cam'),[a,b,c]=cam.children,caps=$$('.caps h2'),film=$('#cut'),foot=$('.foot'),stick=$('.stick');
function scene(){
  const r=demo.getBoundingClientRect(),p=cl(-r.top/(r.height-stick.offsetHeight));
  cam.style.transform=`scale(${mix(tall.matches?1.06:1.72,1,ease(cl((p-.1)/.24)))})`;
  b.style.opacity=cl((p-.36)/.05);c.style.opacity=cl((p-.66)/.05);
  const k=p<.36?0:p<.66?1:2;caps.forEach((h,i)=>{h.classList.toggle('on',i===k);h.ariaHidden=i!==k});
  const show=p>.66&&r.bottom>innerHeight*.35;foot.classList.toggle('on',p>.66);
  if(show&&film.paused)film.play().catch(()=>{});else if(!show&&!film.paused)film.pause();
}

// 玻璃片段：49 帧实时跟着滚动走，往回滚就倒回去
const FR=49,hold=$('.hold'),strip=$('#strip'),ink=strip.getContext('2d'),cutout=$('.cut'),lines=$$('#lines h2'),tags=$('#tags');let shown=-1,frames=[];
function paint(){const r=cutout.getBoundingClientRect(),p=still?1:cl((-r.top/(r.height-hold.offsetHeight)-.1)/.72);
  let i=Math.round(p*(FR-1));while(i>0&&!frames[i]?.ok)i--;if(i!==shown&&frames[i]?.ok){ink.drawImage(frames[i],0,0);shown=i}
  const k=p<.1?0:p<.64?1:2;lines.forEach((h,n)=>{h.classList.toggle('on',n===k);h.ariaHidden=n!==k});tags.classList.toggle('on',p>.34&&p<.6)}
// 电脑用横构图，手机用竖构图；被剪掉的原话跟着玻璃的位置走
const SPOT={wide:[[21,80.5],[42.3,81.5],[62.8,75.5],[85,75.5]],tall:[[40,80],[66,64],[84,49],[90,39.5]]};
function load(){const w=tall.matches?'tall':'wide';strip.width=tall.matches?780:1760;strip.height=tall.matches?1040:990;shown=-1;
  [...tags.children].forEach((li,i)=>{[li.style.left,li.style.top]=SPOT[w][i].map(v=>v+'%')});
  const set=frames=[];for(let i=0;i<FR;i++){const im=new Image();im.onload=()=>im.decode().then(()=>{im.ok=1;if(set===frames)ask()},()=>{});im.src=`assets/${tall.matches?'tall':'strip'}/${String(i).padStart(2,'0')}.webp`;set.push(im)}}
let queued=false;const draw=()=>{queued=false;blades();paint();scene()};
const ask=()=>{if(!queued){queued=true;requestAnimationFrame(draw)}};
load();tall.addEventListener('change',()=>{load();ask()});
addEventListener('scroll',ask,{passive:true});addEventListener('resize',ask);draw();
if(!still)Promise.all($$('.glass img').map(i=>i.decode().catch(()=>{}))).then(()=>{let s;const f=t=>{s??=t+250;intro=cl((t-s)/1700);blades();if(intro<1)requestAnimationFrame(f)};requestAnimationFrame(f)});

// 声音：同一时间只响一个
const vids=[film,...$$('#reel video')],snd=$('#snd');
function hear(v){vids.forEach(o=>o.muted=o!==v||!o.muted);snd.textContent=film.muted?'听成片的声音':'关掉声音';if(v===film&&!film.muted)film.currentTime=0}
snd.onclick=()=>hear(film);
const slates=$$('#reel button'),turn=k=>slates.forEach(o=>o.classList.toggle('face',o===k));turn(slates[1]);
slates.forEach(k=>k.onclick=()=>{const v=k.firstElementChild;turn(k);if(tall.matches)k.scrollIntoView({inline:'center',block:'nearest',behavior:'smooth'});hear(v);if(!v.muted)v.currentTime=0;v.play().catch(()=>{})});
const io=new IntersectionObserver(es=>es.forEach(e=>{const v=e.target;if(e.isIntersecting){if(!still)v.play().catch(()=>{})}else{v.pause();v.muted=true}}),{threshold:.25});
$$('#reel video').forEach(v=>io.observe(v));

// 小剪只能装在 Mac 上：用手机打开时，按钮改成把网址发过去
const get=$('#get');if(tall.matches&&matchMedia('(pointer:coarse)').matches){get.textContent='把网址发到 Mac';get.onclick=async e=>{e.preventDefault();const url=location.href.split('#')[0];
  try{if(navigator.share)await navigator.share({title:document.title,url});else{await navigator.clipboard.writeText(url);get.textContent='网址已复制'}}catch(x){if(x.name!=='AbortError')location.href=get.href}}}
