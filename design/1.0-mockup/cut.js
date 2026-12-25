// 一家 AI 断了：先停住，写清是谁、为什么停，做好的都在。换不换、换谁，都由客户点
S.cut={price:{k:'off',st:''}};S.balx='';S.balp=0;S.hold=0
const CK={off:()=>['wifi-off','网络连接已断开','请检查网络，恢复后可继续'],net:n=>['unplug',n+' 连接失败','服务暂时无响应'],busy:n=>['hourglass',n+' 服务繁忙','请求过多，暂时无法处理'],bal:()=>['wallet','余额不足','充值后可从当前进度继续'],acc:n=>['user-x',n+' 暂无可用账号','请稍后重试，或更换 AI'],err:n=>['circle-alert',n+' 运行出错','未返回具体原因'],slow:n=>['clock',n+' 长时间无响应','连接正常，可能仍在处理']}
const CKT={off:'网络中断',net:'连接失败',busy:'服务繁忙',bal:'余额不足',acc:'暂无可用账号',err:'运行出错',slow:'无响应'}
// 停在哪、留下了什么、最后一步有没有做完，照实写
const CU={price:'继续时会先核对青山窑的价格，避免重复写入'}
const balv=()=>S.balx||'128.50'
const cuv=key=>key.includes('_')?key.split('_')[1].slice(0,2):S.cvs[key].v
// 能换谁：装好了的、能用的；余额不足时，扣余额的也不列。每家写明从哪里扣
const cusrc=v=>v=='ds'&&S.dk?'自有 API Key':'API'
const cul=key=>{const c=S.cut[key],v=cuv(key);return VO.filter(k=>k!=v&&!vno(k)&&k!=S.na&&!(k=='ds'&&S.dsn&&!S.dk)&&(c.k!='bal'||cusrc(k)!='API'))}
const cusame=(a,b,p)=>{const x=VD[a].p[p]?.[2];return VD[b].p.findIndex(q=>q[2]==x)}
const cup=(key,k)=>{const v=cuv(key),c=S.cvs[key]||S.vs[v],i=cusame(v,k,c.p);return i<0?0:i}
const cutc=key=>{const c=S.cut[key];if(!c||c.st=='done')return '';const v=cuv(key),n=gn(v),[ic,t,s]=CK[c.k](n),b2=CU[key],L=cul(key),sm=key.includes('_'),paid=c.k=='bal'&&S.balp,B=(a,x,p='')=>`<button class="b ${p}" ${act(a)}>${x}</button>`
 if(c.st=='try')return `<div class="ctk" data-k="ctk"><div class="r" style="gap:12px"><span class="spin">${I('loader-circle',20,'color:var(--blue)')}</span><b class="g">正在重试</b></div></div>`
 if(paid)return `<div class="ctk good" data-k="ctk"><div class="r" style="gap:12px">${I('circle-check',21)}<div class="g"><b>充值成功，当前余额 ¥${balv()}</b></div>${B('cutgo:'+key,'继续','p')}</div></div>`
 const pick=c.st=='pick'
 return `<div class="ctk ${c.k=='slow'?'soft':''}" data-k="ctk"><div class="r" style="gap:12px;align-items:flex-start">${I(ic,21)}<div class="g"><b>${t}</b><span>${s}</span></div>${c.k=='slow'?`<span class="num2 ctw">已等待 <i data-since="${c.t0}">${since(c.t0)}</i></span>`:''}</div>
 ${!pick&&b2&&/^(net|err)$/.test(c.k)?`<div class="ctn">${b2}</div>`:''}
 ${pick?`<div class="ctp">${L.map(k=>{const p=cup(key,k),strict=k!='ds'&&cusame(v,k,(S.cvs[key]||S.vs[v]).p)<0;return `<button class="ctr" ${act(`cutto:${key}:${k}`)}>${vav(k)}<span class="g"><b>${gn(k)}</b><small>${vm(S.vs[k])[0]}${strict?'，每次操作前需要确认':''}</small></span><span class="s m3 nw">${cusrc(k)}</span>${I('chevron-right',16,'color:var(--ink3)')}</button>`}).join('')}</div><div class="r" style="margin-top:8px"><span class="xs m3 g">将同步任务目标、当前进度和最近对话</span>${B('cutx:'+key,'取消','q')}</div>`
 :`<div class="r" style="gap:8px;margin-top:14px">${c.k=='bal'?B('cutpay','充值','p')+(L.length?B('cutp:'+key,'更换 AI'):''):c.k=='off'?B('cutre:'+key,'继续','p'):B('cutp:'+key,'更换 AI','p')+(c.k=='slow'?B('cutre:'+key,'继续等待')+B('cutst:'+key,'停止','q'):B('cutre:'+key,'重试'))}</div>`}</div>`}
const swd=(f,t,note)=>`<div class="swd" role="separator"><i></i><span class="r">${lo(f,17)}${I('arrow-right',14)}${lo(t,17)}</span><b>由 ${gn(t)} 继续</b><i></i></div>${note?`<div class="swn">${note}</div>`:''}`
const SWN=['已同步任务目标、进度和修改的文件','对话过长，最早的 12 条消息未同步']
// 换好以后，还是同一段对话，中间多一条分隔
const cutd=id=>{const c=S.cut[id];if(!c||c.st!='done')return '';const t=c.to;return swd(c.from,t,SWN[c.long?1:0])+vbot(t,trow('file-text','已读取当前进度')+`<div style="line-height:1.7">已有两家价格，将从青山窑继续查询。</div><span class="thk">进行中</span>`)}
const since=t=>{const s=Math.max(0,Math.round((Date.now()-t)/1000));return s<60?s+' 秒':Math.floor(s/60)+' 分 '+(s%60)+' 秒'}
setInterval(()=>{for(const e of document.querySelectorAll('[data-since]'))e.textContent=since(+e.dataset.since)},1000)
const cust=(k,x={})=>{S.balp=0;S.balx=k=='bal'?'0.08':'';S.ov.price='';S.cvs.price=cf0('cx',1,1,1,x.long?91:17);S.cut.price={k,st:'',t0:Date.now()-138e3,...x}}
const calt=()=>{const c=S.cut.price||{};return `<div class="alt" style="left:806px">${[['busy','服务繁忙'],['net','连接失败'],['bal','余额不足'],['acc','无可用账号'],['err','运行出错'],['slow','无响应'],['off','网络中断'],['done','已更换'],['long','对话过长']].map(([k,t])=>`<button class="${(c.st=='done'?(c.long?'long':'done'):c.k)==k?'on':''}" style="width:auto;padding:0 7px" ${act('cutk:'+k)}>${t}</button>`).join('')}</div>`}
// 智能编程里：余额不足是几家一起停，由软件自己说，不是哪一家 AI 在说
const balb=id=>S.hold==id?`<div class="a balb" data-k="balb" role="alert">${S.balp?`${I('circle-check',22,'color:var(--ok)')}<div class="g"><b>充值成功，当前余额 ¥${balv()}</b><span>2 个任务将从当前进度继续</span></div><button class="b p" ${act('balgo')}>全部继续</button>`:`${I('wallet',22,'color:var(--gold)')}<div class="g"><b>余额不足，2 个任务已暂停</b><span>充值后可从当前进度继续</span></div><button class="b p" ${act('cutpay')}>充值</button>`}</div>`:''
// 派活前的清单：谁做、做什么、会改哪些文件，撞到同一个文件的排好先后
S.pln={ag:0}
const PLR=[['gk','同行调研','同行调研.md','立即开始'],['cx','开发预约功能','booking.ts、slots.ts','立即开始'],['ds','撰写页面文案','page.tsx','等待 page.tsx 完成'],['ag','撰写常见问题','常见问题.md','立即开始']]
const planc=()=>{const L=PLR.filter(r=>!(r[0]=='ag'&&S.pln.ag=='x')),need=L.some(r=>r[0]=='ag')&&!S.pln.ag;return `<div class="card plk"><div class="r" style="height:46px;padding:0 8px 0 18px"><b class="g" style="font-size:16px">分派 ${L.length} 项任务</b></div>${L.map(([k,t,f,w])=>{const v=k=='ag'&&S.pln.ag&&S.pln.ag!='ok'?S.pln.ag:k,miss=k=='ag'&&!S.pln.ag;return `<div class="plr">${vav(v)}<div class="g"><b class="nw">${t}</b><small class="nw">会改 ${f}</small></div>${miss?`<span class="s err nw">未安装 Antigravity</span><button class="b" ${act('plag:ok')}>安装</button><button class="b" ${act('plag:gk')}>改用 Grok</button>`:`<span class="s ${/^等/.test(w)?'gdt':'m3'} nw">${w}</span>`}<button class="ib" title="移除此任务" aria-label="移除此任务" ${k=='ag'?act('plag:x'):act('plno')}>${I('x',16)}</button></div>`}).join('')}<div class="r" style="gap:8px;padding:12px 14px 14px 18px"><span class="g s m3">${need?'请先安装，或更换 AI':''}</span><button class="b" ${act('plall')}>不分派</button><button class="b p" ${need?'disabled':act('plgo')}>开始分派</button></div></div>`}
// 做完只给一份汇总；哪件不满意，点开那段对话直接说
const SUM=[['gk','同行调研','已创建 同行调研.md','0.06',1],['cx','开发预约功能','已修改 2 个文件，创建 sms.ts','0.21',1],['ds','撰写页面文案','已修改 page.tsx','0.03',1]]
const sumc=()=>`<div class="card plk"><div class="r" style="height:46px;padding:0 18px"><b class="g" style="font-size:16px">3 项任务已完成</b></div>${SUM.map(([k,t,f,m])=>`<button class="plr" title="打开对话" ${act('crc:tao:'+k)}>${vav(k)}<div class="g"><b class="nw">${t}</b><small class="nw">${f}</small></div><span class="num2 s m3">¥${m}</span>${I('circle-check',18,'color:var(--ok)')}${I('chevron-right',16,'color:var(--ink3)')}</button>`).join('')}</div>`
TY.tao_ccp=[['u','制作陶艺课预约网页，支持在线选择时间'],['s','计划已制定：我负责页面，以下任务分派给其他 AI。'],['pl']]
TY.tao_ccs=[['u','制作陶艺课预约网页，支持在线选择时间'],['s','计划已制定：我负责页面，其余三项分派给其他 AI。'],['s','已合并全部结果，并完成预约流程测试。'],['sm']]
// 停止：旁边还有别家在做时，先问只停它还是全部停
VW.sp=236;VT.sp='';VX.sp=()=>{const id=S.page.slice(2),t=S.dd.k.split(':')[1];return `<button class="mr" ${act(`tstop:${id}:${t}`)}>${I('square',16)}停止 ${tnm(t)}</button><button class="mr" ${act(`tstop:${id}`)}>${I('octagon-x',17)}全部停止</button>`}
const trun=(id,t)=>{if(tst(id,t).k!='run')return '';return kidz(id,t).some(c=>tst(id,c).k=='run')?'dd:sp:'+t:`tstop:${id}:${t}`}
const cutm=(id,t)=>{const k=kidz(id,t).find(c=>S.cut[id+'_'+c]&&S.cut[id+'_'+c].st!='done');if(!k)return '';const c=S.cut[id+'_'+k];return `<div class="mst ${c.k=='slow'?'gold':'bad'}" role="status" data-k="ms${t}">${tic2(k,20)}<span class="g nw">${CK[c.k](tnm(k))[1]}</span><button class="b" ${act(`crc:${id}:${k}`)}>查看</button></div>`}
const cutk=(id,t)=>vwm(id,t)?'':(()=>{const c=S.cut[id+'_'+t];if(!c||c.st=='done')return '';const n=tnm(t);return `<div class="dkk y" data-k="dock" style="flex-wrap:wrap;justify-content:flex-end"><div style="width:100%"><b style="display:block;font-size:15px">${CK[c.k](n)[1]}</b><span style="display:block;font-size:13px;color:var(--ink2)">命令行模式不支持更换，可新建窗口并同步进度</span></div><button class="b q" ${act(`cutre:${id}_${t}`)}>重试</button><button class="b p" ${act(`cutto:${id}_${t}:ds`)}>用 DeepSeek 新建</button></div>`})()
// 换人：原来那格换成新的一家，前面说过的都留着
function cutsw(id,t,v){const o=S.cut[id+'_'+t],ch=vwm(id,t),A=tbs(id),nt=v+'9',L=conv(id,nodeOf(id,t)).filter(l=>l[0]!='w'&&l[0]!='e'),nm=ctt(id,t),pr=par(id,t);S.nr[id]=[...(S.nr[id]||[]).filter(x=>x!=nt),nt];S.ct[id+nt]=nm;S.pa[id+nt]=pr;S.vw[id+nt]=ch;S.cs[id+'_'+nt]=ch?[...L,['x',SWN[0],t.slice(0,2)],['s','已读取进度，将继续撰写约满提示。']]:[['h','继续开发预约功能。booking.ts 和 slots.ts 已完成，剩余约满提示。',t],['s','已读取相关文件，将继续撰写约满提示。']];S.hs[id+nt]='run';delete S.cut[id+'_'+t];const i=A.indexOf(t);if(ch){A[i]=nt;S.hid[id+t]=1}else{A.push(nt);S.hs[id+t]='ok'}S.pf[id]=nt}
function cutAct(a){const [v,k,x]=a.split(':');if(a=='pay'&&S.balx&&!S.balp){const n=+(S.amt||100)||100;setTimeout(()=>{S.balp=1;S.balx=(+S.balx+n).toFixed(2);draw()},900);return 0}if(!/^(cut|bal|pl[ang]|tstop)/.test(v))return 0
 const c=S.cut[k],[id,t]=(k||'').split('_')
 if(v=='cutk'){if(k=='done'||k=='long'){cust('busy',{long:k=='long'});cutDo('price',k=='long'?'cc':'ds')}else cust(k);draw();return 1}
 if(v=='cutp'){c.st='pick';draw();for(const e of document.querySelectorAll('.ctk'))e.scrollIntoView({block:'end'});return 1} if(v=='cutx'){c.st='';draw();return 1}
 if(v=='cutto'){if(t)cutsw(id,t,x);else cutDo(k,x);draw();return 1}
 if(v=='cutre'){if(c.k=='slow'){c.t0=Date.now();draw();toast('继续等待中');return 1}c.st='try';draw();setTimeout(()=>{if(S.cut[k]==c)cutAct('cutgo:'+k)},1300);return 1}
 if(v=='cutgo'){delete S.cut[k];if(t)S.hs[id+t]='run';else S.ov[id]='run';draw();toast('连接已恢复，继续执行');return 1}
 if(v=='cutst'){delete S.cut[k];if(t)S.hs[id+t]='ok';else S.ov[id]='stop';draw();toast('已停止');return 1}
 if(v=='cutpay'){to('set-pay');return 1}
 if(v=='balgo'){const p=S.page.slice(2);S.hold=0;S.hs[p+'cc']=S.hs[p+'cx']='run';draw();toast('2 个任务已继续');return 1}
 if(v=='plag'){S.pln.ag=k;draw();return 1} if(v=='plno'){toast('演示版仅支持移除最后一项');return 1}
 if(v=='plall'){toast('已改为由 Claude Code 完成全部任务');S.tyo={tao_cc:'tao_cc0'};S.hs.taocc='run';draw();return 1} if(v=='plgo'){scene('ok');return 1}
 if(v=='tstop'){S.dd=null;for(const q of x?[x]:recs(k).filter(q=>tst(k,q).k=='run')){S.hs[k+q]='ok';(S.cs[k+'_'+q]??=[]).push(['s','已停止'])}S.hz=S.hz.filter(h=>{const r=x&&h.to!=x;if(!r)clearTimeout(h.tm);return r});draw();toast(x?`${tnm(x)} 已停止`:'已全部停止');return 1}
 return 0}
function cutDo(k,v){const c=S.cut[k],f=S.cvs[k];S.cut[k]={...c,st:'done',from:f.v,to:v};S.cvs[k]={...S.vs[v],p:cup2(f,v),u:c.long?34:11,id:f.id};S.ov[k]='run'}
const cup2=(f,v)=>Math.max(0,cusame(f.v,v,f.p))
// 看动效那一条里加的几种
function scut(k){scene('ask');S.tk0={};hclr();S.hz=[];S.cut={price:S.cut.price};S.hold=0;S.balp=0;S.balx='';S.pln={ag:0}
 if(k=='plan'||k=='sum'){S.tb.tao=['cc'];S.tyo={tao_cc:k=='plan'?'tao_ccp':'tao_ccs'};S.hs={taocc:'ok',taocx:'ok',taogk:'ok',taods:'ok'};if(k=='plan')S.hid={taocx:1,taogk:1,taods:1}}
 if(k=='cut'||k=='slow'){S.hs.taocx='err';S.hs.taocc='run';S.cut.tao_cx={k:k=='cut'?'busy':'slow',st:'',t0:Date.now()-138e3}}
 if(k=='bal'){S.hold='tao';S.balx='0.08';S.hs.taocc=S.hs.taocx='err'}draw()}
