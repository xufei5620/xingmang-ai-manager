// 第一次打开：登录后直接进首页，马上能打字；后台只装默认的那一家，进度在输入框下面
// 没装好就点了发送：这句话先留着，能改、能撤回，装好自动发；装不上就不发，写明原因
const F1E={net:['网络连接中断','恢复连接后，从已下载的部分继续。',[['重试','f1r'],['检测网络','@set-net']]],
av:['安装文件被安全软件拦截','请在安全软件中允许星芒 AI，然后重试。',[['重试','f1r'],['查看步骤','f1h']]],
disk:['C 盘空间不足','需要 1.2 GB，剩余 0.4 GB。',[['安装到 D 盘','f1d'],['重试','f1r']]],
uac:['未获得 Windows 授权','安装运行环境需要授权一次。',[['重新授权','f1u']]]}
// 装好以后自动发出那条，也可能发不出去。不自己重发，由客户决定
const F1F={svc:['服务暂时不可用','内容已保留，可稍后重新发送。',[['重新发送','f1rs']]],net:['网络连接中断','恢复连接后可重新发送。',[['重新发送','f1rs'],['检测网络','@set-net']]]}
const F1S={week:['示例数据，3 个文件','文档\\星芒 AI\\每周经营周报','3 个示例文件','选择经营数据所在的文件夹'],photo:['示例照片，86 张','图片\\星芒 AI\\照片整理','86 张示例照片','选择照片所在的文件夹']}
Object.assign(S,{no1:null,f1:{ok:'',t:0},upg:0})
const f1n=v=>VD[v].n,f1sp=v=>/^[A-Z]/.test(f1n(v))?' ':''
const f1st=v=>{const i=S.ins[v];return !vno(v)?(S.f1.ok==v?'ok':''):!i?'no':i.er?'err':i.ua?'ua':'run'}
const f1on=()=>/^home$/.test(S.page)&&f1st(S.v)||S.page=='p-new'&&(S.nw?.q||S.tm?.s=='plan')||apk(S.page)==''
const f1bt=(L,v)=>L.map(([t,a],i)=>`<button class="b ${i?'':'p'}" ${a[0]=='@'?go(a.slice(1)):act(a+(a=='f1h'?'':':'+v))}>${t}</button>`).join('')
/* 输入框后面探头的小鸟：装得越多，出来得越多；装好了一起跳一下 */
// 首页分在标题两侧，等待页排在一起；X 是两种摆法各自的位置
const F1P=[['coral',90,62],['navy',668,242],['gold',182,154],['blue',756,322]].map(([k,...X])=>({...PAL.find(p=>p.k==k),X}))
const f1pk=(v,m)=>{const s=f1st(v),p=S.ins[v]?.p||0,n=s=='ok'?4:s=='run'||s=='ua'||s=='err'?1+(p>=25)+(p>=50)+(p>=75):0;return s&&s!='no'?`<div class="a pkw" aria-hidden="true" data-n="${n}" data-s="${s}" data-m="${m}" style="width:${m?370:840}px;${m?'left:236px;top:-69px':'left:0;top:-69px'}"><svg id="pk" width="${m?370:840}" height="70" viewBox="0 0 ${m?370:840} 70">${F1P.map(p=>`<g transform="translate(0 90)"><image href="img/lp_${p.k}.webp" x="${p.x-p.w/2}" y="${p.b-p.h}" width="${p.w}" height="${p.h}"/><g>${peye(p,-p.gp)}${peye(p,p.gp)}</g></g>`).join('')}</svg></div>`:''}
const PKV={on:0,s:F1P.map(()=>({o:88,x:0,y:0,k:0})),bl:F1P.map((_,i)=>900+i*700)}
function pkTick(t){const v=$('#pk');if(!v){PKV.on=0;PKV.s.forEach(s=>s.o=88);return}
 const w=v.parentNode,n=+w.dataset.n,st=w.dataset.s,md=+w.dataset.m,o=stage.getBoundingClientRect(),z=o.width/1440,b=v.getBoundingClientRect(),el=(performance.now()-S.f1.t)/1000,q=calm.matches?1:.12,fe=document.activeElement
 let tx=PV.x,ty=PV.y;if(/^(ask|say)$/.test(fe?.id)){const c=fe.getBoundingClientRect();tx=(c.left-o.left)/z+Math.min(560,fe.value.length*15+10);ty=(c.top-o.top)/z+14}
 F1P.forEach((p,i)=>{const g=v.children[i],s=PKV.s[i],up=i<n&&!(st=='ok'&&el>1.7),X=(b.left-o.left)/z+p.X[md],Y=(b.top-o.top)/z+48,dx=tx-X,dy=ty-Y,d=Math.hypot(dx,dy)||1,m=Math.min(1,d/200),bad=st=='err'
  s.o=lerp(s.o,up?(bad?16:0):88,calm.matches?1:up?.1:.16);s.x=lerp(s.x,dx/d*m,q);s.y=lerp(s.y,bad?.7:dy/d*m,q);s.k=lerp(s.k,dx/d*m*.7,q)
  const jp=st=='ok'&&el<1.1&&!calm.matches?-Math.abs(Math.sin((el*1.8-i*.1)*Math.PI))*16:0,c=.42
  g.setAttribute('transform',`translate(${p.X[md]} ${(18+s.o+jp).toFixed(2)}) skewX(${calm.matches?0:(-s.k*4).toFixed(2)}) scale(${c}) translate(${-p.x} ${-(p.b-p.h)})`);g.children[1].setAttribute('transform',`translate(${p.x+s.x*3} ${pey(p)+s.y*2})`)
  if(t>PKV.bl[i]+130)PKV.bl[i]=t+2400+((i*877+t)%2400);const shut=t>PKV.bl[i]&&!calm.matches,r=p.lk?p.r*.44:p.r*.62
  for(const e of g.querySelectorAll('[data-e]')){e.querySelector('[data-u]').setAttribute('transform',`translate(${(s.x*r).toFixed(2)} ${(s.y*r).toFixed(2)})`);e.querySelector('[data-o]').setAttribute('opacity',shut?0:1);e.querySelector('[data-c]').setAttribute('opacity',shut?1:0)}})
 requestAnimationFrame(pkTick)}
const pkOn=()=>{if(!PKV.on&&$('#pk')){PKV.on=1;requestAnimationFrame(pkTick)}}
/* 首页输入框下面那一条 */
const f1bar=v=>{const s=f1st(v),i=S.ins[v],n=f1n(v);return s=='run'?`${lo(v,18)}<b class="nw">正在安装 ${n}</b><span class="m3 nw" style="width:104px">${IST[isp(i.p)]}</span>${pbar(i.p,'flex:1')}<span class="num2" style="width:40px;text-align:right">${i.p}%</span>`:s=='ua'?`${I('shield-check',18,'color:var(--gold)')}<b class="nw">等待 Windows 授权</b><span class="g m nw">请在弹出的窗口中选择“是”</span>`:s=='err'?`${I('triangle-alert',18,'color:var(--err)')}<b class="nw">${F1E[i.er][0]}</b><span class="g m nw">${F1E[i.er][1].replace(/。$/,'')}</span>${f1bt(F1E[i.er][2],v)}`:s=='ok'?`${I('circle-check',18,'color:var(--ok)')}<b class="g">${n} 已就绪</b>`:s=='no'?`${lo(v,18)}<span class="g">本机尚未安装 ${n}，安装约需 1 分钟</span>`:''}
const f1s=v=>{const s=f1st(v),t=f1bar(v),d=S.dn&&v!='ds';return d&&!/run|ua|err/.test(s)?`<div class="r dsn">${lo('ds',17)}<span class="g">DeepSeek 暂未开通，已切换为 ${f1n(v)}</span></div>`:t?`<div class="r dsn f1s z-${s}">${t}</div>`:''}
/* 留着没发的那几句 */
const f1sta=()=>{const n=S.nw,s=f1st(n.v);return n.bal?{k:'err',t:'余额不足'}:n.fe?{k:'err',t:'发送失败'}:s=='err'?{k:'err',t:'安装未完成'}:{k:'wait',t:'等待安装'}}
const f1q=()=>{const n=S.nw,bad=n.bal||n.fe||f1st(n.v)=='err';return n.q.map((t,i)=>n.ed===i?`<div class="f1u" data-k="f1e${i}"><div class="card fo f1t"><textarea id="f1t" aria-label="修改内容" rows="3">${qe(t)}</textarea><div class="r" style="gap:8px;justify-content:flex-end"><button class="b" style="height:36px" ${act('f1ex')}>取消</button><button class="b p" style="height:36px" ${act('f1es')}>保存</button></div></div></div>`:`<div class="f1u" data-k="f1q${i}"><div class="f1b">${t}</div><div class="r f1a"><span class="${bad?'err':'m3'}">${bad?'未发送':'待发送'}</span><i></i><button ${act('f1e:'+i)}>修改</button><button ${act('f1x:'+i)}>撤回</button></div></div>`).join('')}
const f1mon=()=>{const b=+balv();return b<1&&(S.fresh||S.nw.bal)?`<div class="r f1w">${I('wallet',18,'color:var(--ink3)')}<span class="g">余额 $${balv()}</span><button class="b" style="height:36px" ${go('set-pay')}>充值</button></div>`:S.nw.b0?`<div class="r f1w">${I('circle-check',18,'color:var(--ok)')}<span class="g">余额 $${balv()}</span></div>`:''}
const f1cd=()=>{const n=S.nw,v=n.v,s=f1st(v),i=S.ins[v];if(n.bal){const b=+balv()>=1;return `<div class="card f1c" data-k="f1bal"><div class="r" style="gap:14px"><span class="mlci" style="width:44px;height:44px;border-radius:13px">${I('wallet',21)}</span><div class="g"><b class="f1h">${b?'余额 $'+balv():'余额不足'}</b><span class="m s">${b?'可继续发送':'当前余额 $'+balv()}</span></div>${b?`<button class="b p" id="f1go" style="height:42px;padding:0 24px" ${act('f1go')}>发送</button>`:`<button class="b p" style="height:42px;padding:0 24px" ${go('set-pay')}>充值</button>`}</div></div>`}
 if(s=='err'||n.fe){const e=n.fe?F1F[n.fe]:F1E[i.er];return `<div class="y tmq er f1c" data-k="f1er"><b class="f1h">${e[0]}</b><div class="m s" style="margin:3px 0 14px">${e[1]}</div><div class="r" style="gap:8px">${f1bt(e[2],v)}</div></div>`}
 if(s=='ua')return `<div class="y tmq f1c" data-k="f1ua"><div class="r" style="gap:12px">${I('shield-check',22,'color:var(--gold)')}<div class="g"><b class="f1h">等待 Windows 授权</b><span class="m s">请在弹出的窗口中选择“是”</span></div></div></div>`
 return `<div class="card f1c" data-k="f1in">${s==''||s=='ok'?`<div class="r f1r">${I('circle-check',20,'color:var(--ok)')}<b class="g f1h">${f1n(v)} 已就绪</b><span class="thk">正在发送</span></div>`:`<div class="r"><b class="g f1h">正在安装 ${f1n(v)}</b><b class="num2">${i.p}%</b></div>${pbar(i.p,'margin:12px 0 9px;height:7px')}<div class="r s m3"><span class="g">${IST[isp(i.p)]}</span>完成后自动发送</div>`}${f1mon()}</div>`}
const f1pg=()=>{const n=S.nw,c=S.cvs.new,w=f1st(n.v);return shell(`${chead(PD.new.t,'')}<div class="a c" data-k="f1pg" style="left:198px;top:64px;width:800px;height:800px"><div class="c g scr" id="log" style="padding:22px 10px 18px 4px;gap:24px;margin-right:-8px">${n.sm?`<div class="r pls2" style="align-self:flex-end;margin:0 0 -14px"><span class="pil">${I('flask-conical',15)}<span class="nw">${n.sm}</span></span></div>`:''}${f1q()}<div class="r" style="gap:12px;align-items:flex-start;margin-top:${n.bal||n.fe?0:44}px">${vav(n.v)}<div class="g" style="position:relative">${n.bal||n.fe?'':f1pk(n.v,1)}${f1cd()}</div></div></div>${box('补充要求',c,'')}</div>`)}
/* 没有带资料：先问要用哪个文件夹，也可以用示例 */
const f1nd=()=>{const n=S.nw,c=S.cvs.new,k=tmof(n.t),T=TM[k];return shell(`${chead(T.t,'')}<div class="a c" data-k="f1nd" style="left:198px;top:64px;width:800px;height:800px"><div class="c g scr" id="log" style="padding:22px 10px 18px 4px;gap:24px;margin-right:-8px">${me(n.t)}${vbot(c.v,`<div class="card f1c"><b class="f1h">${F1S[k][3]}</b><div class="r" style="gap:8px;margin-top:14px"><button class="b p" ${act('f1o')}>${I('folder-open',16)}选择文件夹</button><button class="b" ${act('f1sm')}>使用${F1S[k][0].slice(0,4)}</button></div></div>`)}</div>${box(`向 ${vnm(c.v)} 发送消息`,c,'')}</div>`)}
const pn1=P['p-new'];P['p-new']=()=>S.nw?.q?f1pg():S.nw?.nd?f1nd():pn1()
// 用示例数据时，结果放在“文档”里，不出现删除重复文件那一步
const f1tm=T=>{const s=S.nw?.sm&&F1S[S.tm.k];return s?{...T,dir:s[1],rd:s[2],fx:T.fx.filter(f=>f[1]!='删除'&&f[1]!='修改'),q:null}:T}
/* 发不发得出去：没装好、没余额，就先留着 */
function f1in(n){const c=S.cvs.new,k=S.tmo.on&&tmof(n.t);n.sm=n.o?.m||'';if(k)n.tt=TM[k].t;if(vno(c.v)){Object.assign(n,{q:[n.t],v:c.v,b0:+balv()<1});S.tm=null;tmcl();if(!S.ins[c.v])insq([c.v]);return 1}
 if(S.fresh&&+balv()<=0){Object.assign(n,{q:[n.t],v:c.v,bal:1,b0:1});S.tm=null;tmcl();return 1}return f1need(n)}
function f1need(n){const k=tmof(n.t);if(S.fresh&&F1S[k]&&!n.sm&&!n.dir){n.nd=1;S.tm=null;tmcl();return 1}return 0}
function f1ok(v){S.f1={ok:v,t:performance.now()};setTimeout(()=>{if(S.f1.ok==v){S.f1.ok='';draw()}},2600);const n=S.nw,w=n?.q&&n.v==v;if(w)setTimeout(()=>f1send(n),1500);return w||S.fresh&&v==S.v}
function f1send(n,by){if(S.nw!=n||!n.q)return;if(n.ed!=null){n.hold=1;return}if(+balv()<=0&&(S.fresh||n.b0)){n.bal=1;if(S.page!='p-new'){S.back=()=>to('p-new');toast('余额不足，任务未发送|查看')}return draw()}if(n.bal&&!by)return
 if(S.f1f){n.fe=S.f1f;S.f1f='';n.bal=0;if(S.page!='p-new'){S.back=()=>to('p-new');toast('任务发送失败|查看')}return draw()}
 const q=n.q;n.q=null;n.bal=0;n.t=q[0];if(!f1need(n))run1(n);const L=q.slice(1);if(L.length){if(S.tm)L.forEach((t,i)=>setTimeout(()=>S.nw==n&&S.tm&&tsay(t),1700+i*700));else S.said.new=L.at(-1)}
 if(S.page!='p-new'){S.back=()=>to('p-new');toast(`${f1n(n.v)}${f1sp(n.v)}已安装，任务已开始|查看`)}draw()}
/* 清单里：只装了一家时，可以顺手把另外几家装上 */
const f1ms=()=>[...new Set(tks().map(x=>tk(x[0])[2]))].filter(vno),f1two=()=>S.tmo.v.filter(v=>!vno(v)&&v!=S.na).length>1
const f1ad=()=>{const L=f1ms();if(!L.length)return '';const r=L.find(v=>S.ins[v]&&!S.ins[v].w),any=L.some(v=>S.ins[v]);return `<div class="r f1ad" data-k="f1ad"><span class="r tmav">${L.map(v=>`<span class="sx" title="${vnm(v)}">${lo(v,16)}</span>`).join('')}</span>${any?`<span class="nw">正在安装 ${vnm(r||L[0])}</span>${pbar(S.ins[r]?.p||0,'flex:1')}<span class="num2" style="width:40px;text-align:right">${S.ins[r]?.p||0}%</span>`:`<span class="g">安装后可由多个 AI 同时执行并互相检查</span><button class="b" style="height:36px" ${act('f1al')}>安装</button>`}</div>`}
/* 老用户升级上来：只提示一次原来的安装配置在哪里 */
const upc=()=>S.upg&&S.page=='home'&&!S.pop&&!S.set&&!S.ann?`<div class="a upc" role="dialog" aria-label="安装配置已移至 AI 智能体"><b>安装配置已移至此处</b><span>3 个 AI 工具和 API Key 已保留。</span><div class="r"><button class="b p" ${act('upv')}>查看</button><button class="b" ${act('upx')}>知道了</button></div></div>`:''
/* 离开首页以后，左下角还看得到进度 */
const f1sd=()=>{const k=Object.keys(S.ins).find(k=>k!='agd'&&VD[k]&&!S.ins[k].ok);if(!k||S.page=='tools'||S.page=='home'&&f1st(S.v)||S.page=='p-new'&&S.nw?.q)return '';const i=S.ins[k],R=6.6,L=2*Math.PI*R;return i.er?`<i class="dt err" style="width:18px;height:18px" title="${f1n(k)} 安装未完成">${I('triangle-alert',11)}</i>`:`<span title="正在安装 ${f1n(k)} ${i.p}%" style="display:grid"><svg width="18" height="18" viewBox="0 0 18 18" class="f1rg"><circle cx="9" cy="9" r="${R}" fill="none" stroke="var(--ringb)" stroke-width="2.4"/><circle cx="9" cy="9" r="${R}" fill="none" stroke="#3a78d0" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${L*i.p/100} ${L}" transform="rotate(-90 9 9)"/></svg></span>`}
/* 进出这几种情形 */
function f1off(){clearTimeout(itm);S.fresh=0;S.balx='';S.balp=0;S.no1=null;S.upg=0;S.ins={agd:{p:62,s:1}};S.tx='';S.f1={ok:'',t:0};if(S.nw?.q||S.nw?.nd||S.nw?.sm){S.nw=null;S.tm=null;tmcl()}delete S.at.home}
function f1go(p=0){f1off();S.fresh=1;S.balx='0.00';S.no1=['ds','cx','cc','gk','ag'];S.tx='-cxd.-cld.-wb.-agd.';S.ins={};S.v=S.dsn&&!S.dk?'cx':'ds';S.dn=S.v=='cx'?1:0;S.txt='';S.pop='';S.set='';insq([S.v]);S.ins[S.v].p=p;if(S.page!='home')to(HV);draw();return 1}
function f1up(){f1off();S.miss='ds';S.dsok=0;S.v='cx';S.upg=1;if(S.page!='home')to(HV);draw();return 1}
// 直接摆到某一种，截图和演示用
function f1set(k){const h=S.page=='p-new',v=S.nw?.v||(S.dsn&&!S.dk?'cx':'ds'),n=S.nw;if(!S.fresh)return 1;clearTimeout(itm);S.no1=['ds','cx','cc','gk','ag'];if(!+balv()||k=='bal')S.balx='0.00';if(n)n.bal=0,n.fe=''
 if(k=='run'){S.ins={[v]:{p:36,w:0}};insg()}else if(k=='ua')S.ins={[v]:{p:74,ua:1}};else if(F1E[k])S.ins={[v]:{p:{net:38,av:71,disk:12,uac:74}[k],er:k}};else{S.ins={};S.no1=S.no1.filter(x=>x!=v);if(k=='bal'){n.bal=1;n.b0=1}else if(F1F[k.slice(1)]&&n){S.balx='100.00';n.b0=0;n.fe=k.slice(1)}else f1ok(v)}draw();return 1}
const f1alt=()=>altx('首次使用',[['run','安装中'],['ua','等待授权'],['net','网络中断'],['av','被拦截'],['disk','空间不足'],['uac','未授权'],['ok','已就绪'],...(S.page=='p-new'?[['bal','余额不足'],['fsvc','发送失败'],['fnet','发送时断网']]:[])].map(([k,t])=>[k,t,'f1z:'+k]),S.nw?.bal?'bal':(i=>i?i.er||(i.ua?'ua':'run'):'')(S.ins[S.page=='p-new'?S.nw.v:S.v]),S.page=='p-new'?'left:598px;top:14px':'left:834px;top:auto;bottom:8px')
function f1Act(a){const [v,k]=a.split(':'),n=S.nw,D=()=>{draw();return 1};if(a=='say'&&S.page=='p-new'&&n?.q){const e=$('#say'),t=e.value.trim();if(!t){e.focus();return 1}e.value='';n.q.push(t.replace(/[<&]/g,''));return D()}
 if(v=='f1z')return f1set(k);if(v=='f1r'||v=='f1d'){const i=S.ins[k];if(!i){insq([k]);return D()}if(v=='f1d'||i.er=='disk')S.gd.dk=1;delete i.er;i.w=1;insg();return D()}
 if(v=='f1u'){const i=S.ins[k];delete i.er;i.ua=1;setTimeout(()=>{if(S.ins[k]?.ua){delete S.ins[k].ua;S.ins[k].w=1;insg();draw()}},2600);return D()}
 if(v=='f1h'){return helpAct('ha:avblk')}
 if(v=='f1e'){n.ed=+k;S.fo='#f1t';return D()} if(v=='f1ex'||v=='f1es'){if(v=='f1es'){const t=$('#f1t').value.trim().replace(/[<&]/g,'');if(!t){$('#f1t').focus();return 1}n.q[n.ed]=t;if(!n.ed)n.t=t}n.ed=null;if(n.hold){n.hold=0;setTimeout(()=>f1send(n),500)}return D()}
 if(v=='f1x'){const t=n.q[+k];if(n.q.length>1){const q=[...n.q];n.q.splice(+k,1);n.t=n.q[0];draw();S.back=()=>{n.q=q;n.t=q[0]};toast('已撤回|恢复');return 1}S.txt=t;S.at.home={f:[],s:[],d:'',...n.o};S.nw=null;S.fo='#ask';to(HV);toast('已撤回，内容保留在输入框中');return 1}
 if(v=='f1go'){f1send(n,1);return 1} if(v=='f1rs'){n.fe='';f1send(n,1);return 1} if(v=='f1al'){insq(f1ms());return D()}
 if(v=='f1o'){n.nd=0;n.sm='';n.dir=TM[tmof(n.t)].dir;run1(n);return D()} if(v=='f1sm'){n.nd=0;n.sm=F1S[tmof(n.t)][0];run1(n);return D()}
 if(v=='upx'){S.upg=0;return D()} if(v=='upv'){S.upg=0;to('tools');return 1}
 return 0}
