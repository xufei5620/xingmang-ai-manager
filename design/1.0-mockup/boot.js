const $=(q,e=document)=>e.querySelector(q),stage=$('#stage');stage.innerHTML='<div id="app"></div>';const app=$('#app');let tm
function theme(){return S.theme=='auto'?(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light'):S.theme}
// 只改变了的地方才动：左侧栏一直是同一个，页面之间淡入淡出，不整屏重画
const calm=matchMedia('(prefers-reduced-motion:reduce)')
function swap(a,b){a.after(b);const ms=a.classList?.contains('bgi')?760:170;if(calm.matches||!a.classList?.contains('x')||!b.classList?.contains('x')){a.remove();return}a.classList.add('out');a.querySelectorAll('[id]').forEach(e=>e.removeAttribute('id'));a.setAttribute('aria-hidden','true');a.inert=true;setTimeout(()=>a.remove(),ms)}
function morph(a,b){if(a.isEqualNode(b))return
 if(a.nodeType!=b.nodeType||a.nodeName!=b.nodeName||(a.dataset?.k||'')!=(b.dataset?.k||''))return swap(a,b)
 if(a.nodeType!=1){if(a.data!=b.data)a.data=b.data;return}
 if(a.id=='wx'||a.id=='pk')return;if(a.id=='pals')return a.dataset.n==b.dataset.n?0:a.replaceWith(b)
 for(const {name} of [...a.attributes])if(!b.hasAttribute(name))a.removeAttribute(name)
 for(const {name,value} of [...b.attributes])if(a.getAttribute(name)!=value){a.setAttribute(name,value);if(name=='value'&&a!=document.activeElement)a.value=value}
 if(a.nodeName=='TEXTAREA'){if(a.defaultValue!=b.defaultValue||(a.id=='ask'&&a.value!=b.defaultValue)){a.defaultValue=b.defaultValue;a.value=b.defaultValue}return}
 if(a.nodeName=='svg'){if(a.innerHTML!=b.innerHTML)a.replaceWith(b);return}
 kids(a,b)}
function kids(a,b){if(b.dataset?.kd){// 按名字对：谁的位置变了，就让它自己滑过去
  const M=new Map([...a.children].filter(e=>!e.classList.contains('out')).map(e=>[e.dataset.k,e])),B=[...b.children],keep=new Set(B.map(n=>n.dataset.k));for(const [k,e] of M)if(!keep.has(k))e.remove();[...a.childNodes].forEach(n=>n.nodeType!=1&&n.remove());let at=null;for(const n of B){const e=M.get(n.dataset.k);if(e){morph(e,n);at=e}else{at?at.after(n):a.prepend(n);at=n}}return}
 const A=[...a.childNodes],B=[...b.childNodes];B.forEach((n,i)=>i<A.length?morph(A[i],n):a.append(n));A.slice(B.length).forEach(n=>n.remove())}
// 对话一直停在最新那一句，除非自己往上翻
const RSZ=new ResizeObserver(L=>L.forEach(({target:e})=>{if(e._b)e.scrollTop=1e6}))
function layer(k,h){return h?`<div class="ly" data-k="${k}">${h}</div>`:NO}
function draw(){app.querySelectorAll('.out').forEach(e=>e.remove());const t=S.theme;stage.dataset.t=theme();stage.dataset.rl=apk(S.page)?1:0;tipx();S.theme=theme();const ds=S.set;let h=P[S.page]();if(S.page=='login')h=`<div class="ly" data-k="login">${h}</div>`
 S.theme=t;const T0=S.theme;let d='';if(ds){const y=setdlg(ds);d=y}
 const pop=S.pop?(MODP.test(S.pop)?'':'<div class="dim cl" data-close></div>')+O[S.pop]():''
 const box=document.createElement('div');box.innerHTML=(h+layer('set',d)+S.ps.map(x=>under(x)).join('')+layer('pop-'+S.pop,pop)+layer('ann',S.ann?ann():'')+layer('upc',upc())+layer('dd',S.dd?ddp():'')+layer('alt',!window.NOALT&&!S.pop&&(/^(pc|kbd)$/.test(S.set)||!S.set&&/^(p-cu|deskcu)$/.test(S.page))?cualt():!window.NOALT&&S.fresh&&!S.pop&&!S.set&&(S.page=='home'||S.page=='p-new'&&S.nw?.q)?f1alt()+(S.page=='home'?hmalt():''):!window.NOALT&&S.set=='fp'&&!S.pop?fpalt():!window.NOALT&&S.page=='broke'&&!S.pop?bkalt():!window.NOALT&&S.page=='p-chat'&&!S.set&&!S.pop?chalt():!window.NOALT&&S.page=='p-new'&&S.nw&&!S.nw.tm&&!S.set&&!S.pop?qalt():!window.NOALT&&S.page=='p-new'&&S.nw?.tm&&!S.set&&!/^(tbot|search|new)$/.test(S.pop)?tmdm():!window.NOALT&&S.pop=='pay'?pyalt():!window.NOALT&&S.page=='gen'&&!S.pop&&!S.set?gnalt():!window.NOALT&&S.set=='ver'&&!S.pop?veralt():!window.NOALT&&S.page=='invite'&&!S.pop&&!S.set?ivalt():!window.NOALT&&S.page=='help'&&!S.pop&&!S.set?svalt():!window.NOALT&&/^home$/.test(S.page)&&!S.set&&!S.ann&&!MODP.test(S.pop)?hmalt():/^(use|bill)$/.test(S.set)&&!S.pop&&!window.NOALT?altu():S.set=='sub'&&!window.NOALT?altp():S.page=='c-tao'&&!S.cc&&!S.set&&!S.pop&&!window.NOALT?demo():S.page=='p-price'&&!S.set&&!S.pop&&!window.NOALT?calt():S.page=='login'&&!S.pop&&!window.NOALT?sialt():S.page=='gc'&&!S.set&&!window.NOALT?galt():S.page=='apps'&&!S.set&&!S.pop&&!window.NOALT?apalt():/^mail/.test(S.page)&&!S.set&&!S.pop&&!window.NOALT?mlalt():apk(S.page)=='bt'&&!S.set&&!S.pop&&!window.NOALT?btalt():S.page=='auto'&&!S.set&&!S.pop&&!window.NOALT?auqalt():S.page=='project'&&!S.set&&!S.pop&&!window.NOALT?pjalt():'')).replace(/<textarea[^]*?<\/textarea>|<[^>]*>|“([^”<"]*)”/g,(m,t)=>t==null?m:`<span class="cq">“${t}”</span>`)
 for(const e of box.querySelectorAll('[data-tip]:not([aria-label])'))e.setAttribute('aria-label',e.dataset.tip);const lg0=$('#log'),n0=lg0?.childElementCount,k0=S.page;kids(app,box);for(const e of app.querySelectorAll('.btm')){if(!e._o){e._o=1;e._b=1;RSZ.observe(e)}if(e._n!=e.childElementCount){e._n=e.childElementCount;e._b=1}if(e._b)e.scrollTop=1e6}const l=$('#log');if(l&&(l!=lg0||l.childElementCount!=n0))l.scrollTop=1e6
 {const e=$('#c6');if(e&&e.value!=S.c6)e.value=S.c6}
 rfo();wxOn();if(S.page=='login')palsOn();pkOn();if(S.fo){const e=$(S.fo);S.fo='';if(e){e.focus();try{e.setSelectionRange(1e4,1e4)}catch{}}}}
// 首页的几种情况，不是软件的一部分
// 菜单的右边不超出它所在的输入框
const ddr=el=>{const b=el.closest('.big,.cbx,.cvi'),o=stage.getBoundingClientRect();return b?Math.min(1428,(b.getBoundingClientRect().right-o.left)/(o.width/1440)):1428}
function alt(){return `<div class="alt hm"><span>DeepSeek</span>${['有','未上架','未安装'].map((t,k)=>`<button class="${k==(S.dsn?1:S.miss=='ds'?2:0)?'on':''}" style="width:auto;padding:0 10px" ${act('dst:'+k)}>${t}</button>`).join('')}<span style="margin-left:12px">Grok</span>${['有','不可用'].map((t,k)=>`<button class="${k==(S.na?1:0)?'on':''}" style="width:auto;padding:0 10px" ${act('nas:'+k)}>${t}</button>`).join('')}</div>`}
// 站点还未上架套餐时的样子，也不是软件的一部分
function altp(){return `<div class="alt" style="left:480px;top:auto;bottom:6px;z-index:40"><span>订阅</span>${[['nopl:0','未订阅',S.sub==null&&!S.nopl],['sbs:on','使用中',S.sub!=null&&!S.sbs],['sbs:soon','即将到期',S.sbs=='soon'],['sbs:out','额度用完',S.sbs=='out'],['sbs:end','已到期',S.sbs=='end'],['nopl:1','暂无套餐',S.nopl]].map(([a,t,on])=>`<button class="${on?'on':''}" style="width:auto;padding:0 11px" ${act(a)}>${t}</button>`).join('')}</div>`}
function toast(t){clearTimeout(tm);$('.toast')?.remove();const [a,b]=t.split('|'),d=document.createElement('div');d.className='toast'+(/^c-/.test(S.page)&&!S.set?' lo':'');d.setAttribute('role','status');d.innerHTML=`<span></span>${b?'<button></button>':'<i style="width:10px"></i>'}`;d.firstChild.textContent=a;const back=S.back;S.back=null;if(b){d.lastChild.textContent=b;d.lastChild.onclick=()=>{d.remove();if(typeof back=='function'){back();draw()}}}stage.append(d);tm=setTimeout(()=>d.remove(),4200)}
// 在命令行里打一句，它就接着做
function tin(e){const k=e.dataset.tin,v=e.value.trim().replace(/[<&]/g,'');if(!v)return;S.cs[k]=[...(S.cs[k]||[]),v];e.value='';draw();hauto(k,v);const t=app.querySelector(`[data-tin="${k}"]`);t?.focus();const s=t?.closest('.c')?.querySelector('.scr')||t?.closest('.c');s?.scrollTo?.(0,1e6)}
function doit(a){if(chAct(a)||qAct(a)||f1Act(a)||pcAct(a)||rpAct(a)||edAct(a)||tmAct(a)||fpAct(a)||flowAct(a)||invAct(a)||helpAct(a)||bgAct(a)||billAct(a)||meAct(a)||apAct(a)||btAct(a)||mlAct(a)||cutAct(a)||gcAct(a)||codAct(a)||aiAct(a)||genAct(a)||setAct(a)||plugAct(a)||inspAct(a))return;const [v,id,n]=a.split(':')
 if(a=='menu'||a=='bell'||a=='search'){S.pop=S.pop==a?'':a;if(a=='bell'&&S.pop)S.read=true;if(a=='search')S.fo='#cmd';return draw()}
 if(a=='new'){S.fo='#ask';if(!/^home/.test(S.page)||S.set){S.pop='new'}else S.pop='';S.set='';return draw()}
 if(v=='theme'){S.theme=id;return draw()}
 if(a=='ann'){S.ann=true;S.pop='';return draw()} if(a=='annx'||a=='annok'){S.ann=false;if(a=='annok')S.fo='#ask';return draw()}
 if(a=='yes'||a=='no'){S.asked=a;S.read=true;draw();S.back=()=>S.asked=false;return toast(a=='yes'?'已允许安装|撤销':'已拒绝安装|撤销')}
 if(v=='pause'||v=='stop'||v=='run'){const o=S.ov[id];S.said[id]='';S.ov[id]=v=='run'?(id=='price'?'run':''):v;draw();S.back=()=>S.ov[id]=o;return toast(v=='run'?`${PD[id].t}已继续|撤销`:v=='pause'?'已暂停|继续':'已停止|继续')}
 if(a=='alltl'){S.all=!S.all;return draw()}
 if(v=='edm'){S.sg.edm=+id;S.ed.cd=null;return draw()} if(v=='kitx'){S.tg['kit'+id]=!(S.tg['kit'+id]??id!='详情图');return draw()}
 if(v=='im'){const o=S.tg['im'+id]??id=='飞书';S.tg['im'+id]=!o;draw();S.back=()=>S.tg['im'+id]=o;return toast(o?'已断开|撤销':'请在'+id+'中完成授权|撤销')}
 if(a=='dsin'){S.dsok=1;draw();return toast('已安装并完成配置')}
 if(v=='fi'){S.fi[id]=+n;return draw()}
 if(v=='seen'){const f=S.fi[id]||0,L=PD[id].f.length;S.seen[id+f]=1;const nx=[...Array(L).keys()].find(k=>!S.seen[id+k]);if(nx!=null)S.fi[id]=nx;draw();return toast(nx!=null?'已标为已读':'全部已读')}
 if(a=='ph'){S.ph=!S.ph;return draw()} if(a=='subs')return to('set-sub'); if(a=='donelist'){to('project');S.sg.pf=3;return draw()}
 if(a=='say'){const e=S.el?.closest('.fo')?.querySelector('input')||$('#say'),v=e.value.trim();if(v&&e.dataset.tin)return tin(e);if(!v)return e.focus();const m=S.page.match(/^p-(\w+)$/);if(m){S.said[m[1]]=v.replace(/[<&]/g,'');e.value='';if(m[1]!='new'&&sta(m[1]).k=='ok')S.ov[m[1]]='';return draw()}e.value='';return toast('已发送')}
 if(a=='allread'){S.read=true;S.pop='';draw();return toast('已全部标为已读')}
 toast(T[a]||'已完成')}
stage.addEventListener('click',e=>{const el=e.target.closest('[data-act],[data-go],[data-close],[data-ddx],[data-dd],[data-ddv],[data-sw],[data-idea],[data-amt],[data-pay],[data-tool],.seg button');if(!el||el.disabled)return;const d=el.dataset
 if('close' in d)return shut();if('ddx' in d){S.dd=null;return draw()}
 if(d.dd){const r=el.getBoundingClientRect(),o=stage.getBoundingClientRect(),z=o.width/1440,y=(r.top-o.top)/z;S.dd={k:d.dd,x:VX[d.dd.split(':')[0]]?(r.left-o.left)/z-4:Math.min((r.left-o.left)/z-4,1190),y,u:y>520,r:ddr(el)};return draw()}
 if(d.ddv){const k=S.dd.k,v=d.ddv;if(plugPick(k,v))return;if(v=='选择其他文件夹'){S.dd=null;draw();return toast(T.folder)}if(k.startsWith('give:')){const x=S.tk[k.slice(5)],o={...x};x.k='run';x.a=v;S.dd=null;draw();S.back=()=>{x.k=o.k;x.a=o.a};return toast(NM[v]+' 开始执行|撤销')}else{S.pk[k]=v;S.dd=null}return draw()}
 if('sw' in d){S.tg[d.sw]=!el.classList.contains('on');return draw()}
 if(d.idea){S.mk='';S.txt=IDEA[d.idea][2];if(S.fresh)at('home').m=F1S[tmof(S.txt)]?.[0]||'';S.fo='#ask';draw();$('#hs')?.scrollTo({top:0,behavior:calm.matches?'auto':'smooth'});return} if(d.amt){S.amt=d.amt;return draw()} if(d.pay){S.pw=d.pay;return draw()}
 if('tool' in d){for(const b of el.parentNode.querySelectorAll('[data-tool]')){const on=b==el;b.style.background=on?'var(--sel)':'';b.style.color=on?'var(--blue)':'var(--ink2)'}return}
 S.el=el;if(d.act||d.go){S.sd=el.closest('.side')?1:0;try{d.act?doit(d.act):to(d.go)}finally{S.sd=0}return}
 const s=el.closest('.seg');if(s?.dataset.seg){S.sg[s.dataset.seg]=[...s.children].indexOf(el);draw()}})
stage.addEventListener('scroll',e=>{const t=e.target;if(t._o)t._b=t.scrollHeight-t.scrollTop-t.clientHeight<40;if(e.target.id=='hs')stage.dataset.sc=e.target.scrollTop>20?1:0},true)
// AI 群聊：几张网页一起滚，滚一张，别的跟到同一段，方便对着看
let GSR=null
for(const t of ['wheel','pointerdown','pointermove','keydown'])stage.addEventListener(t,e=>{const x=e.target.closest?.('.gpv');if(x)GSR=x},{passive:true,capture:true})
stage.addEventListener('scroll',e=>{const a=e.target;if(a!=GSR||S.page!='gc')return;const r=a.scrollTop/Math.max(1,a.scrollHeight-a.clientHeight);for(const b of stage.querySelectorAll('.gpv'))if(b!=a)b.scrollTop=r*(b.scrollHeight-b.clientHeight)},true)
// 左右两块中间能拖，双击放回正中间
const dvx=(id,x)=>{S.wd[id]=(S.cc?1364:1164)-14-5-x}
stage.addEventListener('pointerdown',e=>{const h=e.target.closest('[data-dv]');if(!h)return;e.preventDefault();h.focus();h.setPointerCapture(e.pointerId);const id=h.dataset.dv;let q=0;stage.classList.add('drg');const mv=m=>{const o=stage.getBoundingClientRect();dvx(id,(m.clientX-o.left)/(o.width/1440)-68-(S.cc?0:200));if(!q)q=requestAnimationFrame(()=>{q=0;draw()})},up=()=>{stage.classList.remove('drg');h.removeEventListener('pointermove',mv)};h.addEventListener('pointermove',mv);h.addEventListener('lostpointercapture',up,{once:true})})
// 按住标题栏拖到别的格子，两格换位置；点哪一格就选中哪一格
stage.addEventListener('pointerdown',e=>{const g=e.target.closest('[data-tl]');if(!g||!S.page.startsWith('c-'))return;const id=S.page.slice(2),t=g.dataset.tl,hd=e.target.closest('.pnh');if(fct(id)!=t&&!e.target.closest('button')){S.pf[id]=t;draw()}if(!hd||e.target.closest('button')||tbs(id).length<2)return;const x0=e.clientX,y0=e.clientY;let gh=null,ov=null;const at=m=>document.elementsFromPoint(m.clientX,m.clientY).map(n=>n.closest?.('[data-tl]')).find(n=>n&&n.dataset.tl!=t)||null,mv=m=>{if(!gh){if(Math.hypot(m.clientX-x0,m.clientY-y0)<7)return;gh=document.createElement('div');gh.className='gho';gh.innerHTML=tic2(t,24)+'<span>'+tnm(t)+'</span>';stage.append(gh);stage.classList.add('drt')}const o=stage.getBoundingClientRect(),z=o.width/1440;gh.style.left=(m.clientX-o.left)/z+12+'px';gh.style.top=(m.clientY-o.top)/z+8+'px';const n=at(m);if(n!=ov){ov?.classList.remove('dro');n?.classList.add('dro');ov=n}},up=()=>{removeEventListener('pointermove',mv);removeEventListener('pointerup',up);removeEventListener('pointercancel',up);if(!gh)return;gh.remove();stage.classList.remove('drt');ov?.classList.remove('dro');if(ov){swap2(id,t,ov.dataset.tl);S.pf[id]=t;draw()}};addEventListener('pointermove',mv);addEventListener('pointerup',up);addEventListener('pointercancel',up)})
stage.addEventListener('dblclick',e=>{const p=e.target.closest('.pnh[data-hd]');if(p&&!e.target.closest('button'))return doit(`mx:${S.page.slice(2)}:${p.dataset.hd}`);const h=e.target.closest('[data-dv]');if(h){delete S.wd[h.dataset.dv];draw()}})
stage.addEventListener('submit',e=>{e.preventDefault();e.target.closest('[data-pwf]')?pwSubmit():lgSubmit()})
addEventListener('pointermove',e=>{if(S.page!='login'&&!$('#pk'))return;const o=stage.getBoundingClientRect(),z=o.width/1440;PV.x=(e.clientX-o.left)/z;PV.y=(e.clientY-o.top)/z})
stage.addEventListener('input',e=>{const i=e.target.id;helpIn(e);flowIn(e);meInput(e);if(i=='ask'){S.txt=e.target.value;$('#start').disabled=!S.txt.trim()}const iv=e.target.dataset.iv;if(iv!=null){const x=igo(S.ig),v=e.target.value.replace(/[<"&]/g,''),d=[...x[4].matchAll(/\[([^\]]*)\]/g)].map(m=>m[1]);(S.iv[S.ig]??=d)[iv]=v;e.target.style.width=wid(v||'　')+'px'}if(i=='find'&&S.page=='inspo'){S.fq=e.target.value.trim();$('#igrid').innerHTML=igrid()}const ae=e.target.dataset.ae;if(ae){S.ae[ae]=e.target.value.replace(/[<"&]/g,'');S.ae.dirt=1}if(i=='find'&&S.page=='skill'){S.fq=e.target.value.trim();$('#sgrid').innerHTML=sgrid()}if(i=='find'&&S.page=='tools'){S.fq=e.target.value.trim();$('#tgrid').innerHTML=tgrid()}if(i=='spr'){S.sp=+e.target.value;$('#spl').style.left=S.sp+'%';$('#lowq').style.clipPath=`inset(0 ${100-S.sp}% 0 0)`}if(i=='setq'){S.q=e.target.value.trim();$('#setnav').innerHTML=setnav(S.set)}if(i=='cmd'){S.cq=e.target.value;$('#cmdl').innerHTML=cmdl()}})
addEventListener('keydown',e=>{const c=e.ctrlKey||e.metaKey,k=e.key.toLowerCase();if(flowKey(e,k)||meKey(e,k))return;const dv=e.target.dataset?.dv;if(dv&&/^arrow(left|right)$/.test(k)){e.preventDefault();S.wd[dv]=geo(dv).rr[2]+(k=='arrowright'?-24:24);return draw()}if(S.page=='gc'&&S.gc.z&&!S.pop&&!S.set&&!/INPUT|TEXTAREA/.test(e.target.tagName)){const L=GD.filter(q=>S.gc.on[q]=='ok'),i=L.indexOf(S.gc.z);if(/^arrow(left|right)$/.test(k)){e.preventDefault();S.gc.z=L[(i+(k=='arrowright'?1:-1)+L.length)%L.length];return draw()}if(k=='escape'){S.gc.z='';return draw()}}
 if(/^ml(em|cd)$/.test(e.target.id)&&k=='enter'&&!e.isComposing){e.preventDefault();return e.target.id=='mlem'&&!$('#mlcd').value?$('#mlcd').focus():doit('mlin')}if(e.target.id=='mlsay'&&k=='enter'&&!e.isComposing){e.preventDefault();return doit('mlme:'+S.ml.open)}if(S.page=='mail'&&k=='escape'&&S.ml.open&&!S.pop&&!S.set&&!S.dd)return doit('mlo:');
 if(e.target.id=='gcin'&&k=='enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();return doit('gcs')}
 if(e.altKey&&k=='arrowleft'){e.preventDefault();return bks()}
 if(k=='escape')return void shut()
 if(S.pop=='ig'&&/^arrow(left|right)$/.test(k)&&e.target.tagName!='INPUT')return doit('igx:'+(k=='arrowright'?1:-1));if(c&&k=='k'){e.preventDefault();doit('search')}else if(c&&k=='n'){e.preventDefault();doit('new')}else if(c&&k==','){e.preventDefault();to('set-ai')}else if(e.key=='F1'){e.preventDefault();S.page=='login'?doit('cs'):to('help')}else if(k=='enter'){if(e.target.dataset?.tin&&!e.isComposing){tin(e.target)}else if(e.target.getAttribute?.('role')=='button'){e.target.click()}else if(e.target.id=='dsk'){doit('dksave')}else if(e.target.id=='tkin'&&!e.isComposing){doit('tkadd')}else if(e.target.id=='cmd'){$('#cmdl [data-go]')?.click()}else if(e.target.id=='say'&&!e.shiftKey&&e.target.tagName=='INPUT'&&!e.isComposing){doit('say')}else if(e.target.id=='ask'&&!e.shiftKey&&S.txt.trim()&&!e.isComposing){e.preventDefault();doit('start')}}
 else if(S.page=='c-tao'&&!S.asked&&!S.pop&&!S.set&&!/INPUT|TEXTAREA/.test(e.target.tagName)&&!c&&/^[yn]$/.test(k))doit(k=='y'?'yes':'no')})
// 左侧栏收成图标时，指到哪个就说它叫什么
function tipx(){$('.tip')?.remove()}
for(const t of ['pointerover','focusin'])stage.addEventListener(t,e=>{const el=e.target.closest?.('.side.rl [data-tip]');tipx();if(!el||t=='focusin'&&!el.matches(':focus-visible'))return;const r=el.getBoundingClientRect(),o=stage.getBoundingClientRect(),z=o.width/1440,d=document.createElement('div');d.className='tip';d.textContent=el.dataset.tip;d.style.top=(r.top+r.height/2-o.top)/z+'px';stage.append(d)})
stage.addEventListener('pointerleave',tipx)
function fit(){const w=innerWidth,h=innerHeight,s=Math.min(w/1440,h/900,1.6);stage.style.transform=`translate(${(w-1440*s)/2}px,${Math.max(0,(h-900*s)/2)}px) scale(${s})`}
addEventListener('resize',fit);addEventListener('hashchange',()=>{const p=location.hash.slice(1);if(P[p]&&p!=(S.set?'set-'+S.set:S.page))to(p)})
fit();{const p=location.hash.slice(1);if(p.startsWith('set-')&&P[p])S.set=p.slice(4);else S.page=P[p]?p:'home';S.ann=!P[p]&&!window.NOANN;draw()}
