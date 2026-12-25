// 自己的账号：头像、名字、密码；还有登录的每一步
// 头像只存在本机上，账号服务那边没有放头像的地方
S.mi={n:'Alex',u:'alex',e:'alex@example.com',av:null,pw:1,dv:[['MacBook Air','最近使用：12 月 21 日']]}
S.acs=[{n:'陶小铺',u:'taoxiaopu',e:'shop@example.com',av:{b:'pink'},pw:1,dv:[]}]
// 两套安装包各认一种账号，互相不提。S.api=0 星芒账号这一套，1 历史账号那一套：没有注册、没有验证码登录，忘记密码去官网重置
S.api=0;const acn=()=>S.api?'历史账号':'星芒账号'
// 账号站现在没有“老邮箱用验证码登录”：S.cl=0 是现在就能用的样子，1 是补好以后
S.cl=0;S.si={st:'in',m:'pwd',e:'alex@example.com',why:'',er:null,rem:1};S.pv={};S.pt={};S.c6='';S.cd=0;S.caps=0
const esc=t=>String(t).replace(/[<&"]/g,'')
const uim=(a,z)=>{const w=a.w>a.h?z*a.w/a.h:z,h=a.w>a.h?z:z*a.h/a.w;return `<img src="${a.s}" alt="" draggable="false" style="width:${(w*a.z).toFixed(1)}px;height:${(h*a.z).toFixed(1)}px;left:${(z/2+a.x*z).toFixed(1)}px;top:${(z/2+a.y*z).toFixed(1)}px">`}
const ubird=(b,z)=>{const [w,h]=YZ[b][0],k=Math.min(z*.76/w,z*.8/h);return yz(b,'rest',k)}
const uav=(z,o=S.mi)=>{const a=o.av,s=`width:${z}px;height:${z}px`;return !a?`<span class="av" style="${s};font-size:${[14,16,20,24,36,58].reduce((p,c)=>Math.abs(c-z*.4)<Math.abs(p-z*.4)?c:p)}px">${([...(o.n||'').trim()][0]||'?').toUpperCase()}</span>`:a.b?`<span class="av pic" style="${s};background:${YC[a.b]}">${ubird(a.b,z)}</span>`:`<span class="av pic" style="${s}">${uim(a,z)}</span>`}
const avb=(z,o)=>`<button type="button" class="mea" title="更换头像" aria-label="更换头像" data-avdrop ${act('avo')}>${uav(z,o)}<i>${I('camera',16)}</i></button>`
const ubs=(on,z=44)=>YB.map(b=>`<button type="button" class="avk ${on==b?'on':''}" title="选择" aria-label="选择此头像" aria-pressed="${on==b}" style="background:${YC[b]};width:${z}px;height:${z}px" ${act('avb:'+b)}>${ubird(b,z)}</button>`).join('')
// 填字的格子：密码能点开看
// 存着的密码界面拿不到内容：只画圆点，不给“显示密码”，一改就整个清掉重新输
const SVP='\ue000'.repeat(8)
const fld=(id,ic,o={})=>`<span class="r fo fdt ${o.bad?'bad':''}">${I(ic,18,'color:var(--ink3)')}<input class="g" id="${id}" ${o.pw?`type="${S.pv[id]?'text':'password'}" autocomplete="${o.ac||'current-password'}"`:`autocomplete="${o.ac||'off'}"`} aria-label="${o.l||''}" placeholder="${o.ph||''}" ${o.mx?`maxlength="${o.mx}"`:''} value="${qe(o.v??S.pt[id]??'')}">${o.sv?'':o.pw?`<button type="button" class="ib" title="${S.pv[id]?'隐藏密码':'显示密码'}" aria-label="${S.pv[id]?'隐藏密码':'显示密码'}" ${act('eye:'+id)}>${I(S.pv[id]?'eye-off':'eye',18)}</button>`:o.x||''}</span>`
const lab=(t,x='')=>`<div class="r lab"><b class="g">${t}</b>${x}</div>`
const lk=(t,a)=>`<button type="button" class="lkb" ${a}>${t}</button>`
const plen=v=>[...(v||'')].length
const rule=id=>{const n=plen(S.pt[id]),ok=n>=8&&n<=20;return `<div class="pwr ${ok?'ok':n>20?'no':''}">${I(ok?'circle-check':'circle',16)}${n>20?'最多 20 个字符':'8–20 个字符'}</div>`}
// 六个格子：一个输入框盖在上面，粘一整段邮件进来也能自己找出那六位
const c6=(er,bs)=>`<label class="c6 ${er?'bad':''} ${bs?'bs':''}"><input id="c6" ${S.si.why=='2fa'&&S.page=='login'?'inputmode="numeric" ':''}autocomplete="one-time-code" autocapitalize="off" spellcheck="false" aria-label="6 位验证码" value="${S.c6}">${[0,1,2,3,4,5].map(i=>`<i class="${S.c6[i]?'f':''} ${i==S.c6.length?'cur':''}">${S.c6[i]||''}</i>`).join('')}</label>`
const cdl=()=>Math.max(0,Math.ceil((S.cd-Date.now())/1000))
const MBN={'qq.com':'QQ 邮箱','163.com':'163 邮箱','126.com':'126 邮箱','gmail.com':'Gmail','outlook.com':'Outlook','icloud.com':'iCloud 邮箱'}
const mbn=e=>`打开${/^[A-Za-z]/.test(MBN[e.split('@')[1]]||'')?' ':''}${MBN[e.split('@')[1]]||'邮箱'}`
// 账号站对注册过的邮箱也说已受理，但不发信。等满一分钟还没到，就把可能的原因摆出来
const late=(e,t,l)=>cdl()?resnd(e):`<div class="lat" role="status"><b>${t}</b><div class="r">${l}${lk('重新发送',act('c6s'))}</div></div>`
const resnd=e=>{const n=cdl();return `<div class="r c6b">${n?`<span class="m3" data-cd>${n} 秒后可重新发送</span>`:lk('重新发送',act('c6s'))}<span class="g"></span>${lk(mbn(e)+I('arrow-up-right',15),act('mbx'))}</div>`}
// 重置密码的邮件里是一条链接，不是六位数。整封粘过来，自己找出那一条
const lnkf=t=>{const s=t.replace(/[\u200b-\u200d\ufeff]/g,'').replace(/&amp;/g,'&'),q=s.match(/[?&]token=([\w-]{8,})/)||s.match(/(?<![\w-])([0-9a-f]{32})(?![\w-])/i);return q?q[1]:''}
const lnkb=o=>o.tk?`<div class="r lnkk">${I('circle-check',18)}<span class="g">已识别重置链接</span></div>`:`<div class="fo lnkw ${o.er?'bad':''}"><textarea id="lnk" aria-label="邮件里的链接" spellcheck="false" placeholder="粘贴重置链接或邮件全文"></textarea><button type="button" class="b" ${act('lkp')}>${I('clipboard-paste',16)}粘贴</button></div>`
// 常见邮箱打错一两个字母，问一句
const EFX={'qq.con':'qq.com','qq.cn':'qq.com','qq.cm':'qq.com','163.con':'163.com','163.cm':'163.com','gmial.com':'gmail.com','gmail.con':'gmail.com','gamil.com':'gmail.com','outlok.com':'outlook.com'}
const efx=v=>{const [a,b]=(v||'').trim().toLowerCase().split('@');return EFX[b]?a+'@'+EFX[b]:''}
const eok=v=>/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v||'')
const enorm=v=>(v||'').trim().replace(/[＠﹫]/g,'@').replace(/[。．｡]/g,'.')

// ---------- 登录 ----------
const sib=(t,a)=>`<button type="button" class="b q sbk" ${act(a)}>${I('chevron-left',17)}${t}</button>`
const serr=()=>{const e=S.si.er,f=!e&&S.si.m!='pwd'&&S.si.st=='in'?efx(S.si.e):'';return f?`<div class="serr sug">是否为 ${lk(esc(f),act('sfx'))}？</div>`:`<div class="serr err" role="alert"><span id="lerr">${e?e.t:''}</span>${e?.a?lk(e.a,act(e.k)):''}${!e&&S.caps&&/^(pwd|npw)$/.test(document.activeElement?.id)?'<span class="you">大写锁定已开启</span>':''}</div>`}
const sef=f=>S.si.er?.f==f?serr():''
const sbt=(t,x='')=>`<button class="b p sgo" ${x}>${t}</button>`
// 每一步同一个样子：标题，一行说明或去别处的入口，格子，一个主按钮
const shd=(t,d='')=>`<h1>${t}</h1>${d?`<p class="sgp">${d}</p>`:'<div style="height:26px"></div>'}`
const spr=t=>`<p class="sgn">${t}即表示同意${lk('《用户协议》',act('law:0'))}和${lk('《隐私政策》',act('law:1'))}</p>`
const srem=()=>{const o=S.si;return `<button type="button" class="r srm" role="checkbox" aria-checked="${!!o.rem}" ${act('srem')}><i class="${o.rem?'on':''}">${I('check',13)}</i>记住密码</button>`}
const soas=()=>{const o=S.si;return `${o.out&&S.acs.length?`<div class="sor"><span>已保存的账号</span></div><div class="soas">${S.acs.slice(0,4).map((a,i)=>`<button type="button" class="b soa" ${act('sos:'+i)}>${uav(30,a)}<span class="nw">${esc(a.n)}</span></button>`).join('')}</div>`:''}`}
const SIP={
in:()=>{if(S.api)return SIP.api();const o=S.si,c=o.m!='pwd',bad=o.er?.f,rg=o.m=='reg';return `${S.cl?`${shd('登录星芒 AI')}<div class="seg sgt" role="tablist">${[['code','验证码登录'],['pwd','密码登录']].map(([k,t])=>`<button type="button" role="tab" aria-selected="${o.m==k}" class="${o.m==k?'on':''}" ${act('sim:'+k)}>${t}</button>`).join('')}</div>`:rg?shd('创建账号','已有账号？'+lk('登录',act('sim:pwd'))):shd('登录星芒 AI','还没有账号？'+lk('注册',act('sim:reg')))}
${lab(c?'邮箱':'邮箱或用户名')}${fld('u',c?'mail':'user-round',{v:o.e,ac:c?'email':'username',l:c?'邮箱':'邮箱或用户名',ph:c?'name@example.com':'',bad:bad=='u'})}${c?'':`${o.hi?`<div class="r shi">${I('circle-check',16)}${o.hi==2?'注册成功，登录未完成，请重试':'该邮箱已注册，请输入密码登录'}</div>`:'<div style="height:18px"></div>'}${lab('密码',lk('忘记密码？',act('sfp')))}${fld('pwd','lock',{pw:1,l:o.sv?'密码，已保存':'密码',bad:bad=='pwd',...(o.sv?{sv:1,v:SVP}:{})})}`}${serr()}
${c?sbt('获取验证码')+(S.cl?spr('登录或注册'):''):`${srem()}${sbt('登录')}`}${soas()}`},
code:()=>{const o=S.si,fa=o.why=='2fa';return `${sib('返回','sbk')}${shd(fa?'两步验证':'输入验证码',fa?'请输入验证器应用中的 6 位验证码':`验证码已发送至 <b>${esc(o.e)}</b>`)}${c6(o.er,o.bs)}${o.bs?'<div class="serr"><span class="thk">正在验证</span></div>':serr()}${fa?`<div class="r c6b">${lk('使用备用码',act('s2b'))}</div>`:resnd(o.e)}`},
bak:()=>`${sib('返回','s2a')}${shd('使用备用码')}${lab('备用码')}${fld('bk','key-round',{l:'备用码',bad:S.si.er})}${serr()}${sbt('登录')}`,
fp:()=>`${sib('返回','sbk')}${shd('找回密码',S.cl?'验证码将发送至注册邮箱':'重置链接将发送至注册邮箱')}${lab('邮箱')}${fld('u','mail',{v:S.si.e,ac:'email',l:'邮箱',bad:S.si.er})}${serr()}${sbt(S.cl?'获取验证码':'发送邮件')}`,
lnk:()=>{const o=S.si;return `${sib('返回','sfp')}${o.tk?shd('设置新密码','重置后，其他设备需要重新登录'):shd('重置密码',`邮件已发送至 <b>${esc(o.e)}</b><br>请复制邮件中的重置链接，不要直接打开`)}${lnkb(o)}${o.tk?`<div style="height:18px"></div>${lab('新密码')}${fld('npw','lock',{pw:1,ac:'new-password',l:'新密码',mx:40,bad:o.er})}${rule('npw')}${o.er?.t?serr():''}<div style="height:22px"></div>${sbt('保存并登录')}`:`${serr()}${late(o.e,'未收到邮件？请确认是否为注册邮箱',lk('更换邮箱',act('sfp')))}`}`},
npw:()=>`${shd('设置新密码','重置后，其他设备需要重新登录')}${lab('新密码')}${fld('npw','lock',{pw:1,ac:'new-password',l:'新密码',mx:40,bad:S.si.er})}${rule('npw')}${S.si.er?.t?serr():''}<div style="height:22px"></div>${sbt('保存并登录')}<button type="button" class="b q sgo2" ${act('sgo')}>跳过</button>`,
new:()=>{const o=S.nu,s=S.si;return `${sib('返回','sbk')}${S.cl?shd('创建账号'):shd('创建账号',`验证码已发送至 <b>${esc(s.e)}</b>`)}${S.cl?'':`${c6(s.er?.f=='c6')}${sef('c6')||'<div style="height:10px"></div>'}${late(s.e,'未收到验证码？该邮箱可能已注册',lk('使用密码登录',act('spw')))}<div style="height:24px"></div>`}${lab('用户名')}${fld('nm','user-round',{v:o.n,mx:20,l:'用户名',bad:s.er?.f=='nm'})}${sef('nm')||'<div style="height:18px"></div>'}
${S.cl?(o.iv==null?`<div>${lk('填写邀请码',act('siv'))}</div>`:''):`${lab('密码',o.iv==null?lk('填写邀请码',act('siv')):'')}${fld('npw','lock',{pw:1,ac:'new-password',l:'密码',mx:40,bad:s.er?.f=='npw'})}${rule('npw')}${s.er?.f=='npw'&&s.er.t?serr():''}`}${o.iv==null?'':`<div style="height:16px"></div>${lab('邀请码')}${fld('iv','gift',{v:o.iv,l:'邀请码'})}`}<div style="height:22px"></div>${sbt('注册')}${S.cl?'':spr('注册')}${S.cl||!cdl()?'':`<div class="r lghv">已有账号？${lk('登录',act('spw'))}</div>`}`},
api:()=>{const o=S.si,bad=o.er?.f;return `${shd('登录历史账号')}${lab('注册邮箱')}${fld('u','mail',{v:o.e,ac:'email',l:'注册邮箱',bad:bad=='u'})}<div style="height:18px"></div>${lab('密码',lk(`在官网重置密码${I('arrow-up-right',15)}`,act('ext')))}${fld('pwd','lock',{pw:1,l:o.sv?'密码，已保存':'密码',bad:bad=='pwd',...(o.sv?{sv:1,v:SVP}:{})})}${serr()}${srem()}${sbt('登录')}${soas()}`}}
// 整个窗口是首页那片天空，几只折纸鸟站在云里；右边一张卡片填东西。登录后天空接着就是首页
P.login=()=>{const o=S.si,dk=S.theme=='dark',sky=`background-image:url(img/login_${dk?'night':'day'}.jpg)`;return `<div data-k="login" class="a lgn"><i class="sky" style="${sky}"></i>${pals()}<i class="sky fg" style="${sky}"></i><div class="a r" style="left:44px;top:36px"><img src="br/symbol-dark.svg" height="50" alt=""><img src="br/wordmark-white.svg" height="37" alt="星芒 AI"></div><h2 class="a lgs">想做什么，交给星芒</h2></div><div class="a lgpn"></div>${win()}${o.add?`<button class="b q a" style="left:848px;top:28px;padding-left:4px" ${act('sno')}>${I('chevron-left',17)}返回 ${esc(S.mi.n)}</button>`:NO}<form class="a sif x" data-login data-k="si-${o.st}${o.why=='2fa'?'2':''}" novalidate>${SIP[o.st]()}</form><div class="a r lgft"><button class="b q" ${act('cs')}>联系客服</button></div>`}
const SIDA=[['首次登录','api'],['密码错误','in:pwd:bad'],['网络中断','in:pwd:net'],['已保存密码','in:sv'],['已保存的密码不正确','in:sv:bad']]
const SID=[[['登录','in:pwd'],['密码错误','in:pwd:bad'],['网络中断','in:pwd:net'],['注册','in:reg'],['邮箱已注册','in:hit'],['填写资料','new'],['注册后未登录','in:made'],['已保存密码','in:sv'],['已保存的密码不正确','in:sv:bad'],['未收到验证码','new:late'],['验证码错误','new:bad'],['重置密码','lnk'],['链接失效','lnk:bad'],['两步验证','2fa']],[['登录','in:code'],['输入验证码','code'],['验证码错误','code:bad'],['密码错误','in:pwd:bad'],['网络中断','in:code:net'],['首次注册','new'],['新密码','npw'],['两步验证','2fa']]]
const sialt=()=>`<div class="alt sia s2"><span>账号服务</span>${['当前版本','支持验证码登录','历史账号安装包'].map((t,k)=>`<button class="${k==(S.api?2:S.cl)?'on':''}" ${act('scl:'+k)}>${t}</button>`).join('')}</div><div class="alt sia">${(S.api?SIDA:SID[S.cl]).map(([t,k])=>`<button ${act('sid:'+k)}>${t}</button>`).join('')}</div>`
const sgo=(st,fo,x={})=>{Object.assign(S.si,{st,er:null,bs:0,...x});S.c6='';S.fo=fo||'';draw();return 1}
const sbad=(t,f,a,k)=>{S.si.sv=0;S.si.er={t,f,a,k};S.fo=f?'#'+f:'';palMood('bad');draw();return 1}
const sin=(t='欢迎回来',gd=0)=>{document.activeElement?.blur();palMood('good');setTimeout(()=>{if(S.page=='login'){S.si={st:'in',m:S.cl?S.si.m:'pwd',e:S.mi.e,why:'',er:null,rem:S.si.rem};S.pt={};S.pv={};S.c6='';if(gd)f1go();else{to(HV);toast(t)}}},calm.matches?0:720);return 1}
const nuser=e=>({n:[...e.split('@')[0]].slice(0,20).join(''),u:e.split('@')[0].slice(0,20),e,av:null,pw:1,dv:[],iv:null})
// 验证码发出去：六十秒里不让重发
const csend=()=>{S.cd=Date.now()+60e3;S.c6=''}
setInterval(()=>{const e=document.querySelector('[data-cd]');if(!e)return;const n=cdl();if(n)e.textContent=n+' 秒后可重新发送';else draw()},500)
function lgSubmit(){const o=S.si,u=enorm($('#u')?.value),p=$('#pwd')?.value;if($('#u')&&o.m=='code')S.si.e=u;else if($('#u'))S.si.e=u
 if(o.st=='in'&&o.m!='pwd'||o.st=='fp'){if(!u)return sbad('请输入邮箱','u');if(!eok(u))return sbad('邮箱格式不正确','u');if(o.m=='reg'&&o.st=='in'&&knw(u)){o.m='pwd';o.hi=1;o.er=null;S.fo='#pwd';return draw()}csend();if(o.st=='fp'&&!S.cl)return sgo('lnk','#lnk',{e:u,tk:''});if(o.m=='reg'&&o.st=='in'){S.nu=nuser(u);S.pt.npw='';return sgo('new','#c6',{e:u})}return sgo('code','#c6',{why:o.st=='fp'?'fp':'',e:u})}
 if(o.st=='in'){if(!u)return sbad(S.api?'请输入注册邮箱':'请输入邮箱或用户名','u');if(S.api&&!eok(u))return sbad('请使用注册邮箱登录','u');if(!p)return sbad('请输入密码','pwd');if(plen(p)<8&&p!='abc')return sbad('账号或密码错误','pwd',S.api?'':S.cl?'使用验证码登录':'找回密码',S.cl?'sim:code':'sfp');who(u,1);return sin()}
 if(o.st=='bak'){if(!$('#bk').value.trim())return sbad('请输入备用码','bk');return sin()}
 if(o.st=='lnk'&&!o.tk)return sbad($('#lnk')?.value.trim()?'未识别到重置链接，请粘贴邮件全文':'请粘贴邮件中的重置链接','lnk')
 if(o.st=='npw'||o.st=='lnk'){const n=plen(S.pt.npw);if(n<8||n>20)return sbad(n?'':'请输入新密码','npw');S.mi.pw=1;return sin('密码已重置')}
 if(o.st=='new'){const n=(S.nu.n||'').trim(),w=plen(S.pt.npw);if(!S.cl&&S.c6.length<6)return sbad(S.c6?'请输入完整的 6 位验证码':'请输入验证码','c6');if(!n)return sbad('请输入用户名','nm');if(!S.cl&&(w<8||w>20))return sbad(w?'':'请设置密码','npw');S.nu.pw=S.cl?0:1;if(!S.cl&&S.c6=='000000'){S.c6='';return sbad('验证码错误，请使用最新邮件中的验证码','c6')}S.nu.n=S.nu.u=n;if(o.add)S.acs.unshift(S.mi);S.mi=S.nu;return sin('注册成功',1)}}
// 六位填满就自己去核对，不用再点
let c6t=0
function c6go(){const w=S.pop=='pw';clearTimeout(c6t);(w?S.kw:S.si).bs=1;(w?S.kw:S.si).er=null;draw();c6t=setTimeout(()=>{const o=w?S.kw:S.si;o.bs=0;if(S.c6=='000000'){S.c6='';S.fo='#c6';o.er=w?'验证码错误，请使用最新邮件中的验证码':{t:'验证码错误，请使用最新邮件中的验证码'};if(!w)palMood('bad');return draw()}
 if(w){o.st='new';o.ok=1;S.c6='';S.fo='#pnw';return draw()}
 if(o.why=='fp')return sgo('npw','#npw');if(o.why=='2fa'||knw(o.e)){who(o.e,1);return sin()}
 S.nu=nuser(o.e);S.pt.npw='';sgo('new','#nm')},700)}
const knw=e=>e==S.mi.e||S.acs.some(a=>a.e==e)
// 登录的是谁：本机上有的就换过去，没有的就加进来
function who(e,pw){if([S.mi.e,S.mi.u].includes(e))return;const i=S.acs.findIndex(a=>a.e==e||a.u==e);if(i>=0)return acsw(i);if(!eok(e))return;S.acs.unshift(S.mi);S.mi={...nuser(e),pw}}
const acsw=i=>{const a=S.acs[i];S.acs[i]=S.mi;S.mi=a;S.si.e=a.e}

// ---------- 账号资料 ----------
P['set-me']=1
SP.me=()=>{const o=S.mi,ed=S.mn!=null;return ['账号资料',`<div class="card r mep">${avb(84)}<div class="g" style="min-width:0">${ed?`<div class="r" style="gap:8px"><label class="r fo fdt men ${S.mne?'bad':''}"><input id="mnin" class="g" aria-label="昵称" maxlength="20" autocomplete="off" value="${qe(S.mn)}"><span class="num" id="mnn">${plen(S.mn)} / 20</span></label><button class="b p" ${act('mns')}>保存</button><button class="b q" ${act('mnx')}>取消</button></div>${S.mne?`<div class="err s" role="alert" style="margin:6px 2px 0">${S.mne}</div>`:''}`:`<div class="r men0"><b class="nw">${esc(o.n)}</b><button class="ib" title="修改昵称" aria-label="修改昵称" ${act('mno')}>${I('pencil',17)}</button></div>`}</div></div>
${cd(rw('用户名',`<span class="m r" style="gap:4px">${o.u}<button class="ib" title="复制用户名" aria-label="复制用户名" ${act('copyt')}>${I('copy',16)}</button></span>`),rw('邮箱',`<span class="m">${o.e}</span>`))}
${hd('安全')}${cd(rw('密码',bt(o.pw?'修改密码':'设置密码','pwo'),o.pw?'':'未设置'),...(o.pw?[rw('记住密码',sw(1))]:[]))}
<div class="r" style="margin:24px 0 10px"><b class="g" style="font-size:15px">登录设备</b>${o.dv.length>1?lk('退出其他设备',act('dva')):''}</div>${cd(rw('本机','','Windows'),...o.dv.map(([n,t],i)=>rw(n,S.dq===i?`<span class="r" style="gap:6px"><button class="b d" ${act('dvy:'+i)}>确认退出</button><button class="b q" ${act('dvn')}>取消</button></span>`:bt('退出','dvq:'+i),S.dq===i?'该设备需重新登录才能使用此账号':t)))}<div class="r" style="margin-top:14px;justify-content:flex-end"><button class="b q" style="font-size:13px;color:var(--ink3);font-weight:400" ${act('delac')}>注销账号</button></div>`,`<button class="b" ${act('logout')}>${I('log-out',16)}退出登录</button>`]}
// 更换头像：传一张，拖着选要露出来的地方；预设头像；都不要就用名字第一个字
const AVD=236
const avw=()=>S.page=='login'?S.nu:S.mi
O.av=()=>{const d=S.avd,a=d.a,o=avw(),me={n:o.n,av:a},ph=a?.s;return `<div class="dim" style="z-index:45" data-close></div><div class="a mod avm" role="dialog" aria-label="更换头像"><button class="mx" title="关闭 Esc" aria-label="关闭" data-close>${I('x',19)}</button><h2>更换头像</h2><div class="r" style="align-items:stretch;gap:28px"><div class="avs ${ph?'im1':''}" data-avdrop ${ph?'data-avd tabindex="0" role="img" aria-label="拖动图片调整位置，也可使用方向键"':''}>${ph?`<div class="avi" style="width:${AVD}px;height:${AVD}px">${uim(a,AVD)}</div><i class="avh"></i>`:`${uav(148,me)}`}</div>
<div class="g c" style="min-width:0">${ph?`<div class="r avz">${I('image',15)}<input type="range" id="avz" class="g" min="1" max="3" step="0.01" value="${a.z}" aria-label="缩放">${I('image',22)}</div><p class="m3 s" style="margin:6px 0 16px">拖动图片调整位置</p>`:''}<button class="b ${ph?'':'p'}" style="height:42px" ${act('avup')}>${I('upload',17)}${ph?'重新选择':'上传图片'}</button>${d.er?`<p class="err s" role="alert" style="margin-top:8px">${d.er}</p>`:''}
<b class="avl">预设头像</b><div class="avks">${ubs(a?.b)}</div>${a?`<div style="margin-top:14px">${lk(`使用昵称首字“${([...(o.n||'').trim()][0]||'?').toUpperCase()}”`,act('avc'))}</div>`:''}</div></div>
<div class="r avf"><span class="m3 s g">头像仅保存在本机</span><button class="b q" data-close>取消</button><button class="b p" style="height:40px;padding:0 22px" ${JSON.stringify(a)==JSON.stringify(o.av)?'disabled':act('avs')}>保存</button></div></div>`}
const avc=a=>{const w=a.w>a.h?a.w/a.h:1,h=a.w>a.h?1:a.h/a.w,mx=Math.max(0,(w*a.z-1)/2),my=Math.max(0,(h*a.z-1)/2);a.x=Math.max(-mx,Math.min(mx,a.x));a.y=Math.max(-my,Math.min(my,a.y));return a}
// 照片在本机缩小，不传到别处
function avfile(f){if(!f)return;const bad=t=>{S.avd.er=t;S.pop='av';draw()};if(!S.avd||S.pop!='av')S.avd={a:avw().av?{...avw().av}:null};if(!/^image\/(jpeg|png|webp)$/.test(f.type))return bad(/^image/.test(f.type)||/heic$/i.test(f.name)?'不支持该格式，请使用 JPG 或 PNG 图片':'请选择图片文件');const r=new FileReader;r.onerror=()=>bad('图片无法读取，请更换图片');r.onload=()=>{const m=new Image;m.onerror=()=>bad('图片已损坏，请更换图片');m.onload=()=>{const k=Math.min(1,1024/Math.max(m.width,m.height)),c=document.createElement('canvas');c.width=Math.round(m.width*k);c.height=Math.round(m.height*k);c.getContext('2d').drawImage(m,0,0,c.width,c.height);S.avd={a:{s:c.toDataURL(f.type=='image/png'?'image/png':'image/jpeg',.9),w:c.width,h:c.height,z:1,x:0,y:0}};S.pop='av';draw()};m.src=r.result};r.readAsDataURL(f)}
stage.addEventListener('dragover',e=>{const t=e.target.closest?.('[data-avdrop]');if(t){e.preventDefault();t.classList.add('dov')}})
stage.addEventListener('dragleave',e=>e.target.closest?.('[data-avdrop]')?.classList.remove('dov'))
stage.addEventListener('drop',e=>{const t=e.target.closest?.('[data-avdrop]');if(!t)return;e.preventDefault();t.classList.remove('dov');avfile(e.dataTransfer.files[0])})
let avq=0;const avr=()=>{if(!avq)avq=requestAnimationFrame(()=>{avq=0;if(S.pop=='av')draw()})}
stage.addEventListener('pointerdown',e=>{const h=e.target.closest('[data-avd]'),a=S.avd?.a;if(!h||!a?.s)return;e.preventDefault();h.focus();h.setPointerCapture(e.pointerId);let x=e.clientX,y=e.clientY;h.classList.add('grb');const mv=m=>{const z=stage.getBoundingClientRect().width/1440*AVD;a.x+=(m.clientX-x)/z;a.y+=(m.clientY-y)/z;x=m.clientX;y=m.clientY;avc(a);avr()};h.addEventListener('pointermove',mv);h.addEventListener('lostpointercapture',()=>{h.removeEventListener('pointermove',mv);h.classList.remove('grb')},{once:true})})
stage.addEventListener('wheel',e=>{const a=S.avd?.a;if(!e.target.closest?.('[data-avd]')||!a?.s)return;e.preventDefault();a.z=Math.max(1,Math.min(3,a.z*(e.deltaY<0?1.06:.94)));avc(a);avr()},{passive:false})

// ---------- 改密码、换账号、退出 ----------
O.pw=()=>{const o=S.kw,m=S.mi,oth=m.dv.map(d=>d[0]).join('、'),bk=`<div style="margin-top:20px">${lk('使用当前密码',act('pwk:old'))}</div>`;return `<div class="dim" style="z-index:45" data-close></div><form class="a mod pwm" data-pwf role="dialog" aria-label="${m.pw?'修改密码':'设置密码'}" novalidate><button type="button" class="mx" title="关闭 Esc" aria-label="关闭" data-close>${I('x',19)}</button><h2>${m.pw?'修改密码':'设置密码'}</h2>${o.st=='code'?`<p class="m sgp" style="margin-bottom:18px">验证码已发送至 <b>${m.e}</b></p>${c6(o.er,o.bs)}<div class="serr err" role="alert">${o.bs?'<span class="thk" style="color:var(--ink3)">正在验证</span>':o.er||''}</div>${resnd(m.e)}${m.pw?bk:''}`:o.st=='lnk'&&!o.tk?`<p class="m sgp" style="margin-bottom:18px">邮件已发送至 <b>${m.e}</b><br>请复制邮件中的重置链接，不要直接打开</p>${lnkb(o)}<div class="serr err" role="alert">${o.er||''}</div>${resnd(m.e)}${bk}`:`${o.st=='old'?`${lab('当前密码',S.api?lk(`在官网重置密码${I('arrow-up-right',15)}`,act('ext')):lk('忘记密码？',act('pwk:'+(S.cl?'code':'lnk'))))}${fld('pow','lock',{pw:1,l:'当前密码',bad:o.f=='pow'})}<div class="serr err" role="alert">${o.f=='pow'?o.er:''}</div>`:o.st=='lnk'?`${lnkb(o)}<div style="height:18px"></div>`:`<p class="ok s r" style="gap:7px;margin:14px 0 18px">${I('circle-check',17)}身份已验证</p>`}
${lab('新密码')}${fld('pnw','lock',{pw:1,ac:'new-password',l:'新密码',mx:40,bad:o.f=='pnw'})}${o.f=='pnw'?`<div class="serr err" role="alert">${o.er}</div>`:rule('pnw')}${S.api||oth?`<p class="m3 s" style="margin:16px 0 20px;line-height:1.65">${S.api?'保存后需要重新登录':`保存后，${oth} 需要重新登录`}</p>`:'<div style="height:24px"></div>'}<div class="r" style="gap:8px"><span class="g"></span><button type="button" class="b q" data-close>取消</button><button class="b p" style="height:42px;padding:0 24px">保存</button></div>`}</form>`}
function pwSubmit(){const o=S.kw,m=S.mi,bad=(f,t)=>{o.f=f;o.er=t;S.fo='#'+f;draw()};if(o.st=='code')return;if(o.st=='lnk'&&!o.tk)return bad('lnk','请粘贴邮件中的重置链接');const a=S.pt.pow||'',b=S.pt.pnw||'',n=plen(b);if(o.st=='old'&&!a)return bad('pow','请输入当前密码');if(o.st=='old'&&plen(a)<8)return bad('pow','当前密码错误');if(!n)return bad('pnw','请输入新密码');if(n<8||n>20)return bad('pnw',n<8?'至少 8 个字符':'最多 20 个字符');if(o.st=='old'&&a==b)return bad('pnw','新密码不能与当前密码相同');const w=m.pw;m.pw=1;m.dv=[];S.pop='';S.pt={};S.pv={};if(S.api){S.set='';S.si={st:'in',m:'pwd',e:m.e,why:'',er:null,rem:1};to('login');toast('密码已修改，请重新登录');return}draw();toast(w?'密码已修改':'密码已设置')}
O.acc=()=>`<div class="pop a sp" style="left:12px;bottom:66px;width:328px;z-index:40"><div class="r" style="height:40px;padding:0 4px 0 2px"><button class="b q" style="padding:0 8px 0 2px;font-size:15px;color:var(--ink)" ${act('menu')}>${I('chevron-left',18)}切换账号</button></div><div class="pc" style="padding:6px">${[S.mi,...S.acs].map((a,i)=>`<div class="acu"><button class="mr" ${i?act('acs:'+(i-1)):act('menu')}>${uav(36,a)}<span class="g" style="min-width:0;text-align:left"><b class="nw">${esc(a.n)}</b><small class="nw m3">${a.e}</small></span>${i?'':I('check',17,'color:var(--blue)')}</button>${i?`<button class="ib" title="移除账号" aria-label="移除账号 ${esc(a.n)}" ${act('acr:'+(i-1))}>${I('x',16)}</button>`:''}</div>`).join('')}</div><div class="pc" style="padding:6px;margin-top:7px"><button class="mr" ${act('acn')}>${I('user-plus',18)}<span class="g" style="text-align:left">添加账号</span></button></div></div>`
O.out=()=>{const L=Object.keys(PD).filter(k=>sta(k).k=='run');return `<div class="dim" style="z-index:45" data-close></div><div class="a mod outm" role="dialog" aria-label="退出登录">${uav(56)}<h2>退出登录？</h2><p class="m">${L.length?`${L.length} 个进行中的任务将暂停，重新登录后可继续。`:'对话和文件会保留在本机。'}</p><div class="r" style="gap:8px;width:100%"><button class="b g" style="height:42px" data-close>取消</button><button class="b g d" style="height:42px" ${act('outy')}>退出登录</button></div></div>`}
function meAct(a){const [v,k,n]=a.split(':'),o=S.si,D=()=>{draw();return 1}
 if(v=='eye'){const id=k||'pwd';S.pv[id]=!S.pv[id];S.fo='#'+id;return D()}
 if(v=='sim'){const u=$('#u');if(u)o.e=u.value;if(o.st!='in')o.st='in';o.m=k;o.er=null;o.why='';o.hi=0;if(k=='pwd'&&o.rem&&o.e==S.mi.e&&S.mi.pw&&S.pt.pwd==null)o.sv=1;S.fo=k=='pwd'&&o.e?'#pwd':'#u';return D()}
 if(v=='srem'){o.rem=!o.rem;return D()} if(v=='sfx'){o.e=efx(o.e);S.fo='#u';const u=$('#u');if(u)u.value=o.e;return D()}
 if(v=='spw')return sgo('in','#pwd',{m:'pwd',why:'',hi:0})
 if(v=='sbk')return sgo('in',o.m=='pwd'?'#pwd':'#u',{why:'',hi:0});if(v=='sfp'){const u=enorm($('#u')?.value??o.e);return sgo('fp','#u',{e:eok(u)?u:''})}
 if(v=='s2b')return sgo('bak','#bk');if(v=='s2a')return sgo('code','#c6',{why:'2fa'});if(v=='siv'){S.nu.iv='';S.fo='#iv';return D()} if(v=='sgo')return sin();if(v=='sos'){acsw(+k);return sin('欢迎回来')} if(v=='sno'){o.add=0;bk();return 1}
 if(v=='c6s'){csend();(S.pop=='pw'?S.kw:o).er=null;S.fo=$('#c6')?'#c6':'#lnk';draw();toast('已重新发送，请使用最新邮件');return 1} if(v=='mbx'){toast('已在浏览器中打开邮箱');return 1}
 if(v=='scl'){S.api=+(k==2);S.cl=+(k==1);S.pt={};S.c6='';Object.assign(o,{st:'in',m:S.cl?'code':'pwd',er:null,why:'',hi:0,e:S.mi.e});return D()}
 if(v=='lkp'){const z=()=>{$('#lnk')?.focus();toast('请按 Ctrl V 粘贴')};try{navigator.clipboard.readText().then(t=>t.trim()?lnkin(t):z(),z)}catch{z()}return 1}
 if(v=='sid'){S.pt={};S.pv={};S.c6='';S.nu=nuser('xiaoman@example.com');const E='alex@example.com',X={er:null,bs:0,why:'',sv:0,e:E};if(k=='api'){S.api=1;S.cl=0;Object.assign(o,X,{st:'in',m:'pwd',hi:0,e:''});S.fo='';return D()} if(k=='in'&&n=='made'){Object.assign(o,X,{st:'in',m:'pwd',hi:2,e:'xiaoman@example.com'});S.pt.pwd='taoyi2026';S.fo='';return D()} if(k=='in'&&n=='sv'){Object.assign(o,X,{st:'in',m:'pwd',hi:0,sv:1});if(a.endsWith(':bad'))return sbad('已保存的密码不正确，请重新输入','pwd');S.fo='';return D()} if(k=='in'){Object.assign(o,X,{st:'in',m:n=='hit'?'pwd':n,hi:n=='hit',e:n=='reg'?'':E});const w=a.split(':')[3];if(n=='pwd')S.pt.pwd=w=='bad'?'1234':'12345678';if(n=='hit'){S.fo='#pwd';return D()}if(w=='bad')return sbad('账号或密码错误','pwd',S.api?'':S.cl?'使用验证码登录':'找回密码',S.cl?'sim:code':'sfp');if(w=='net')o.er={t:'网络未连接，请检查后重试'};S.fo='';return D()}
  if(k=='code'){csend();Object.assign(o,X,{st:'code'});if(n){o.er={t:'验证码错误，请使用最新邮件中的验证码'}}else S.c6='3fa';S.fo='#c6';return D()} if(k=='2fa'){Object.assign(o,X,{st:'code',why:'2fa'});S.fo='#c6';return D()} if(k=='npw')S.pt.npw='taoyi';if(k=='new'){csend();Object.assign(o,X,{st:'new',e:'xiaoman@example.com'});if(!S.cl){if(n=='late')S.cd=0;else if(n)o.er={t:'验证码错误，请使用最新邮件中的验证码',f:'c6'};else S.c6='3fa'}S.fo=S.cl?'#nm':'#c6';return D()} if(k=='lnk'){csend();Object.assign(o,X,{st:'lnk',tk:''});if(n=='late')S.cd=0;else if(n)o.er={t:'链接已失效',a:'重新发送',k:'c6s'};S.fo='#lnk';return D()}Object.assign(o,X,{st:k,e:E});S.fo=k=='npw'?'#npw':'';return D()}
 if(v=='mno'){S.mn=S.mi.n;S.mne='';S.fo='#mnin';return D()} if(v=='mnx'){S.mn=null;S.mne='';return D()}
 if(v=='mns'){const t=$('#mnin').value.trim(),w=S.mi.n,m=S.mi;if(!t){S.mne='请输入昵称';S.fo='#mnin';return D()}S.mn=null;S.mne='';if(t==w)return D();m.n=t;draw();S.back=()=>m.n=w;toast('昵称已修改|撤销');return 1}
 if(v=='avo'){S.avd={a:avw().av?{...avw().av}:null};S.pop='av';return D()}
 if(v=='avup'){const f=document.createElement('input');f.type='file';f.accept='image/jpeg,image/png,image/webp';f.onchange=()=>avfile(f.files[0]);f.click();return 1}
 if(v=='avb'){if(S.pop=='av'){S.avd={a:{b:k}}}else avw().av=avw().av?.b==k?null:{b:k};return D()} if(v=='avc'){S.avd={a:null};return D()}
 if(v=='avs'){const m=avw(),w=m.av;m.av=S.avd.a;S.pop='';draw();if(S.page!='login'){S.back=()=>m.av=w;toast('头像已更换|撤销')}return 1}
 if(v=='pwo'){S.kw={st:S.mi.pw?'old':'code'};S.pt={};S.pv={};if(!S.mi.pw)csend();S.pop='pw';S.fo=S.mi.pw?'#pow':'#c6';return D()}
 if(v=='pwk'){S.kw={st:k};if(k!='old')csend();S.fo={code:'#c6',lnk:'#lnk',old:'#pow'}[k];return D()}
 if(v=='dvq'){S.dq=+k;return D()} if(v=='dvn'){S.dq=null;return D()} if(v=='dvy'){const [d]=S.mi.dv.splice(+k,1);S.dq=null;draw();toast('已退出 '+d[0]);return 1} if(v=='dva'){S.mi.dv=[];S.dq=null;draw();toast('已退出其他设备');return 1}
 if(v=='swacc'){S.pop='acc';return D()} if(v=='acs'){const w=S.mi.n;acsw(+k);S.pop='';draw();S.back=()=>acsw(+k);toast('已切换到 '+esc(S.mi.n)+'|撤销');return 1}
 if(v=='acn'){S.si={st:'in',m:S.cl?'code':'pwd',e:'',why:'',er:null,rem:1,add:1};S.pt={};S.c6='';to('login');S.fo='#u';return D()}
 if(v=='logout'){S.pop='out';return D()} if(v=='acr'){const [d]=S.acs.splice(+k,1);draw();S.back=()=>S.acs.splice(+k,0,d);toast('已移除 '+d.n+'|撤销');return 1} if(v=='outy'){S.pop='';S.set='';S.si={st:'in',m:S.cl?S.si.m:'pwd',e:S.mi.e,why:'',er:null,rem:1,out:1};S.pt={};if(S.si.m=='pwd'&&S.mi.pw)S.si.sv=1;S.c6='';to('login');return 1}}
// 粘进来就认，认出来直接轮到新密码；认不出来说清楚该粘什么
function lnkin(t){const w=S.pop=='pw',o=w?S.kw:S.si,k=lnkf(t),no='未识别到重置链接，请粘贴邮件全文';if(k){o.tk=k;o.er=null;S.fo=w?'#pnw':'#npw'}else o.er=t.trim().length>5?w?no:{t:no,f:'lnk'}:w?'':null;draw()}
function meInput(e){const t=e.target,i=t.id;if(i=='u'){const q=S.si.hi||S.si.sv;S.si.hi=S.si.sv=0;if(q||S.si.er||S.si.m!='pwd'){S.si.er=null;S.si.e=t.value;draw()}else S.si.e=t.value;return}
 if(i=='c6'){const o=S.pop=='pw'?S.kw:S.si,num=S.pop!='pw'&&o.why=='2fa',r=t.value.replace(/[\uff10-\uff5a]/g,c=>String.fromCharCode(c.charCodeAt(0)-65248)),P=s=>{const L=s.split(/[^0-9A-Za-z]+/).filter(x=>x.length==6);return L.find(x=>/\d/.test(x))||''},x=r.trim().length>6?P(r)||P(r.replace(/[\s-]+/g,'')):'';S.c6=(x||r).replace(num?/\D/g:/[^0-9A-Za-z]/g,'').slice(0,6);t.value=S.c6;if(S.c6)o.er=null;if(S.c6.length<6)draw();else if(S.pop!='pw'&&o.st=='new'){S.fo='#nm';draw()}else c6go();return}
 if(i=='lnk'){lnkin(t.value);return}
 if(/^(pwd|npw|pow|pnw|bk)$/.test(i)){if(i=='pwd'&&S.si.sv){S.si.sv=0;t.value=e.inputType?.startsWith('delete')?'':t.value.replaceAll(SVP[0],'')}S.pt[i]=t.value;if(S.si.er)S.si.er=null;if(S.kw&&S.kw.f==i){S.kw.f='';S.kw.er=''}draw();return}
 if(i=='nm'){S.nu.n=t.value;S.si.er=null;draw();return} if(i=='iv'){S.nu.iv=t.value;return} if(i=='mnin'){S.mn=t.value;S.mne='';draw();return}
 if(i=='avz'){const a=S.avd.a;a.z=+t.value;avc(a);avr()}}
function meKey(e,k){const c=e.getModifierState?.('CapsLock')?1:0;if(c!=S.caps&&S.page=='login'){S.caps=c;draw()}
 if(e.target.id=='mnin'){if(k=='enter'&&!e.isComposing){e.preventDefault();doit('mns');return 1}if(k=='escape'){e.preventDefault();doit('mnx');return 1}}
 if(e.target.dataset?.avd!=null&&S.avd?.a?.s&&/^arrow/.test(k)){e.preventDefault();const a=S.avd.a,s=.03;a.x+=k=='arrowleft'?-s:k=='arrowright'?s:0;a.y+=k=='arrowup'?-s:k=='arrowdown'?s:0;avc(a);draw();return 1}}
Object.assign(O,OG)
