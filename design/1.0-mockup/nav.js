// 去哪、回哪、关哪一层，都在这一个文件里。
// 1 侧栏是切换，不加层；页面里的链接是进入，加一层，返回按钮写着回到哪里，回去时位置、筛选、没发的字都在。
// 2 设置和弹窗盖在页面上，关一次只关最上面一层，下面原样还在。
// 3 从设置、弹窗里点去别的页，返回时那个窗口一起回来。
const L1P=/^(home|project|apps|inspo|auto|skill|tools)$/,SYSP=/^(login|desk|deskcu|crash|broke)$/
// 离开它去别的页、回来时要重新打开的弹窗
const RPOP=/^(aed|tl|ig|pdet|cs)$/
const popn=o=>({aed:()=>S.ae?.i==null?'新建任务':'编辑任务',tl:()=>tnn(S.tl),ig:()=>'灵感详情',pdet:()=>/^s_/.test(S.pd)?'技能详情':'插件详情',cs:()=>'联系客服'})[o]()
// 从通知、快捷键直接打开时没有来处，就回它的上一级
const PARP=p=>/^(help-a|check|log)$/.test(p)?'help':/^p-/.test(p)?'project':apk(p)?'apps':'home'
const here=()=>({p:S.page,s:S.set,o:RPOP.test(S.pop)?S.pop:'',y:$('.dc')?.scrollTop||0,q:S.fq,ha:S.hp.a,fr:S.fr})
const okp=n=>P[n.p]&&!(n.p.startsWith('p-')&&S.hdel[n.p.slice(2)])
const bkn=()=>{let n=S.fr;while(n&&!okp(n))n=n.fr;return n||{p:PARP(S.page),s:'',o:'',fr:null}}
const nl=n=>n.o?popn(n.o):n.s?SP[n.s]()[0]:n.p=='help-a'?'常见问题':pgn(n.p)
const same=(a,p)=>a.p==p||!!apk(p)&&apk(a.p)==apk(p)
// 又走回来过的地方，不重复记，免得来回点返回
const trim=(n,p)=>{for(let x=n;x;x=x.fr)if(same(x,p))return x.fr;return n}
// 侧栏里那几页平时不需要返回；从应用、设置或弹窗里过来的，左上角留一个
const bkpl=()=>L1P.test(S.page)&&!!S.fr
function track(p){const c=S.page,ca=apk(c),pa=apk(p),ov=S.set||RPOP.test(S.pop)
 if(p=='desk'||/^(crash|broke)$/.test(c)||/^(crash|broke)$/.test(p))return
 if(p=='login'){S.fr=S.si.add?here():null;return} if(c=='login'){S.fr=null;return}
 if(ca&&ca==pa)return
 if(L1P.test(p)){S.fr=ca||!S.sd&&(ov||!L1P.test(c))?here():L1P.test(c)&&S.fr&&!same(S.fr,p)?S.fr:null;return}
 // 侧栏里换应用：返回仍是当初走进应用的那一页
 if(pa&&ca&&S.sd){let n=S.fr;while(n&&apk(n.p))n=n.fr;S.fr=n;return}
 S.fr=trim(here(),p)}
// 每一页看到哪、写到一半的字
const DR={},drq=()=>[...app.querySelectorAll('.bd:not(.out) input:not([type=password]):not([type=range]):not(#find),.bd:not(.out) textarea:not(#ask)')],scq=()=>[...app.querySelectorAll('.bd:not(.out) .scr:not(.btm):not(#log)')]
function keep(){if(!SYSP.test(S.page))DR[S.page]={t:drq().map(e=>e.value!=e.defaultValue?e.value:null),s:scq().map(e=>e.scrollTop),f:S.fq}}
function back0(bk){const d=DR[S.page];if(!d||!bk&&d.f)return;const T=drq(),L=scq();if((bk||apk(S.page))&&T.length==d.t.length)T.forEach((e,i)=>{if(d.t[i]!=null)e.value=d.t[i]});if(L.length==d.s.length)L.forEach((e,i)=>e.scrollTop=d.s[i])}
const hsh=()=>{try{history.replaceState(null,'','#'+(S.set?'set-'+S.set:S.page))}catch{}}
const clr=()=>{S.ps.length=0;S.pop='';S.cq='';S.dd=null}
function to(p){if(p=='set-inv')p='invite';if(p.startsWith('set-')){clr();S.set=p.slice(4);hsh();return draw()}
 const c=S.page,mv=p!=c;if(mv){keep();track(p);S.fq='';if(p=='project')S.sg.pf=0}
 clr();S.ph=0;S.set='';S.page=p;if(apk(p))S.apl[apk(p)]=p;hsh();draw()
 if(mv){if(apk(p)||L1P.test(p)&&p!='home')back0()}
 else if(S.sd&&L1P.test(p))scq()[0]?.scrollTo({top:0,behavior:calm.matches?'auto':'smooth'})}
function bk(){const n=bkn();keep();clr();S.page=n.p;S.set=n.s||'';S.fr=n.fr||null;S.fq=n.q||'';if(n.p=='help-a')S.hp.a=n.ha;if(apk(n.p))S.apl[apk(n.p)]=n.p;if(n.o)S.pop=n.o;hsh();draw();if($('#find')&&S.fq)$('#find').value=S.fq;back0(1);const d=$('.dc');if(d&&n.y)d.scrollTop=n.y}
// 托盘里再打开：窗口关之前是什么样，还是什么样
function undk(){const n=S.dkf&&okp(S.dkf)?S.dkf:{p:'home',s:'',o:'',fr:null};clr();S.page=n.p;S.set=n.s;S.fr=n.fr;if(n.o)S.pop=n.o;hsh()}
// 弹窗里再开弹窗：关掉上面的，下面那个还在
const NEST=/^(cs|quit|law|bak|vers)$/,FLOAT=/^(menu|bell|search)$/;let _pop=S.pop||'',_rf=null
Object.defineProperty(S,'pop',{enumerable:true,configurable:true,get:()=>_pop,set(v){v=v||'';if(v==_pop)return;if(!_pop&&v)_rf=document.activeElement
 if(v&&_pop&&NEST.test(v)&&!FLOAT.test(_pop))S.ps.push(_pop);else if(!v&&S.ps.length)v=S.ps.pop();else if(v)S.ps.length=0;_pop=v}})
const under=x=>`<div class="ly" inert data-k="pop-${x}">${(MODP.test(x)?'':'<div class="dim cl"></div>')+O[x]()}</div>`
// 关掉以后，光标回到打开它的那个按钮
function rfo(){if(_pop||S.fo||!_rf)return;const e=_rf;_rf=null;if(e.isConnected&&(document.activeElement==document.body||!document.activeElement))e.focus({preventScroll:true})}
// 关最上面一层。写到一半的不拦，留着，给一个“继续编辑”
const stay=/^(must|relog)$/
function shut(){if(S.dd){S.dd=null;return draw()} if(S.ann){S.ann=false;return draw()}
 if(S.pop){if(stay.test(S.pop)||S.pop=='upr'&&S.uv.go)return;const o=S.pop,k=held(o);S.pop='';draw();if(k){toast(k+(o=='pay'?'|继续支付':'|继续编辑'));S.back=null;$('.toast button').onclick=()=>{$('.toast')?.remove();S.pop=o;if(o=='pay')doit('pyq');else draw()}}return}
 if(S.set)return to(S.page)}
function held(o){if(o=='aed'){const a=S.ae;if(!a)return'';const b=a.i==null?null:S.au[a.i],w=b?['t','say','f','h','d'].some(x=>a[x]!=null&&b[x]!=null&&a[x]!=b[x]):(a.t||a.say||'').trim()&&a.dirt;if(a.bl)S.ae0=w?a:null;return w?'内容已保留':''}
 if(o=='ins'){const w=S.cin.d.trim()!=S.cin.t.trim();S.cin.k=w?S.cin.d:null;return w?'修改未保存，内容已保留':''}
 if(o=='cs')return S.cs0.dirt&&S.cs0.d.trim()&&!S.cs0.cp?'内容已保留':''
 if(o=='pay')return S.py0?.st=='wait'?'订单已保留，15 分钟内有效':'';return''}
// Alt ← 和鼠标侧键：上面有窗口就关一层，没有就等于点左上角的返回
function bks(){if(S.dd||S.ann||S.pop||S.set)return shut();if($('.bkb,.ret'))bk()}
addEventListener('mouseup',e=>{if(e.button==3){e.preventDefault();bks()}})
