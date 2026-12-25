// 应用中心：只放真有的，每张卡直接说里面现在怎么样。下面是自己做出来的，也能当应用用
const APC={cod:['ap_code','多个 AI 在同一项目中协作编程'],cv:['ap_canvas','图片生成、编辑与视频创作'],gc:['ap_group','一次提问，多个 AI 同时作答'],bt:['ap_bot','按计划自动执行固定任务'],ml:['at_mail','每日汇总重要邮件与待办'],ph:['ap_phone','通过飞书或微信远程管理任务']}
// 只写要客户处理的：待确认、待选择、待回复、连接失败
const apst=k=>{const o=S.ml,g=S.gc;if(k=='cod'){const R=runs();return R.some(x=>x.k=='you')?['you','1 项待确认']:['','']}
 if(k=='gc')return /new|prep|ask/.test(g.st)||gbz()||g.p?['','']:['you',Object.values(g.on).filter(x=>x=='ok').length+' 个版本待选择']
 if(k=='ml'){const n=mleft()+o.up.length;return !o.on||o.st=='run'?['','']:o.st=='code'?['err','QQ 邮箱连接失败']:o.st=='stop'?['err','汇报生成失败']:n?['you',`${n} 封待回复`]:['','']}
 if(k=='bt'){const n=bwait().length;return S.bt.on&&n?['you',`${n} 项待处理`]:['','']}return ['','']}
const pin=k=>{const on=S.ap.includes(k);return `<button class="ib pin ${on?'on':''}" aria-pressed="${on}" title="${on?'从侧边栏移除':'添加到侧边栏'}" aria-label="${on?'从侧边栏移除':'添加到侧边栏'}" ${act('app:'+k)}>${I(on?'pin-off':'pin',16)}</button>`}
const apcd=(k,h)=>{const [img,d]=APC[k],[s,t]=apst(k);return `<div class="card apc" role="button" tabindex="0" aria-label="打开${apd(k).t}" data-k="c-${k}" ${act('apo:'+k)}><div class="apv" style="height:${h}px;background-image:url(img/${img}.jpg)">${t?`<span class="apsx ${s}">${s=='err'?I('triangle-alert',14):'<i class="gd"></i>'}${t}</span>`:''}${pin(k)}</div>
<div class="r apb1">${tileI(k,44)}<div class="g" style="min-width:0"><b>${apd(k).t}</b><span>${d}</span></div></div></div>`}
// 能放进来的：做完了的网页和小工具
const APW=['book','sign','sale','shop','tao']
const apmy=id=>`<div class="card r apy" role="button" tabindex="0" aria-label="打开${PD[id].t}" data-k="m-${id}" ${act('apo:my-'+id)}><span class="apz"><span>${RS[id]()}</span></span><b class="g nw">${PD[id].t}</b>${pin('my-'+id)}<button class="ib apq" title="从应用中心移除" aria-label="从应用中心移除 ${PD[id].t}" ${act('apr:'+id)}>${I('trash-2',16)}</button></div>`
P.apps=()=>shell(`${hdr('应用中心')}<div class="a scr" data-k="apg" style="left:0;right:0;top:62px;bottom:0;padding:6px 24px 28px"><div class="ap3" style="margin:0">${['cod','cv','bt'].map(k=>apcd(k,176)).join('')}</div><div class="ap3">${['gc','ml','ph'].map(k=>apcd(k,176)).join('')}</div>
<h2 style="margin:24px 2px 12px">我的作品</h2><div class="ap3" style="margin:0" data-kd="1">${S.my.map(apmy).join('')}<button class="apy add" data-k="m+" data-dd="apm" aria-haspopup="menu">${I('plus',22)}<span><b>添加作品</b></span></button></div></div>`)
Object.assign(VW,{apm:300});Object.assign(VT,{apm:'最近作品'})
VX.apm=()=>APW.filter(id=>!S.my.includes(id)).map(id=>{const no=sta(id).k!='ok';return `<button class="vrw" ${no?'disabled':act('apa:'+id)}><span class="fic" style="background:${PD[id].c}">${I(PD[id].i,15)}</span><span class="g nw">${PD[id].t}</span>${no?'<span class="xs m3 nw">未完成</span>':''}</button>`}).join('')
// 打开自己做的：整个地方都是它，右上角能继续编辑
for(const id in PD)P['my-'+id]=()=>shell(`${ahd('my-'+id,`<button class="b" ${go('p-'+id)}>${I('message-circle',16)}继续编辑</button>`)}<div class="a myw" style="left:20px;right:20px;top:66px;bottom:18px">${id=='book'?ledger():RS[id]()}</div>`)
// 记账小工具：真能保存
S.lg={c:'餐饮',L:[['12 月 24 日',[['餐饮','早餐',12]]],['12 月 23 日',[['买菜','超市采购',68],['交通','地铁',6],['餐饮','午餐',46]]],['12 月 22 日',[['亲子','美术用品',128],['买菜','水果',39]]]],t:{餐饮:820,买菜:610,交通:346,亲子:610},d:[['周五',96],['周六',182],['周日',74],['周一',238],['周二',167],['周三',120],['今天',12]]}
const LGC={餐饮:'utensils',买菜:'shopping-basket',交通:'train-front',亲子:'baby'},yen=n=>n.toLocaleString('en-US')
const ledger=()=>{const o=S.lg,T=Object.values(o.t).reduce((a,b)=>a+b,0),M=Math.max(...o.d.map(x=>x[1])),mt=Math.max(...Object.values(o.t));return `<div class="lgr"><div class="lg1"><span>12 月支出</span><strong>¥${yen(T)}</strong><div class="lgb">${o.d.map(([t,v],i)=>`<div class="${i==6?'on':''}" title="${t} ¥${v}"><em>${v==M||i==6?v:''}</em><i style="height:${Math.max(4,v/M*132)}px"></i><small>${t}</small></div>`).join('')}</div>${Object.entries(o.t).map(([k,v])=>`<div class="lgc"><span>${I(LGC[k],17)}</span><b>${k}</b><u><i style="width:${v/mt*100}%"></i></u><em>¥${yen(v)}</em></div>`).join('')}</div>
<div class="lg2"><div class="lgf"><label>¥<input id="lgin" inputmode="decimal" autocomplete="off" placeholder="0" aria-label="金额"></label><div class="lgk">${Object.keys(o.t).map(k=>`<button class="${k==o.c?'on':''}" aria-pressed="${k==o.c}" ${act('lgc:'+k)}>${I(LGC[k],16)}${k}</button>`).join('')}</div><input id="lgnt" autocomplete="off" placeholder="备注（选填）" aria-label="备注"><button class="lgo" ${act('lga')}>保存</button></div><div class="lgl scr">${o.L.map(([d,L])=>`<h4>${d}</h4>${L.map(([k,t,v])=>`<div><span>${I(LGC[k],17)}</span><b>${t}</b><em>¥${yen(v)}</em></div>`).join('')}`).join('')}</div></div></div>`}
VX.pwf=()=>['全部 AI','DeepSeek','Codex','Claude Code'].map((t,i)=>`<button class="mr" role="menuitemradio" aria-checked="${i==(S.sg.pw||0)}" ${act('pwf:'+i)}>${i?lo(['','ds','cx','cc'][i],18):I('bot',18)}<span class="g" style="text-align:left">${t}</span>${i==(S.sg.pw||0)?I('check',16,'color:var(--blue)'):''}</button>`).join('')
VW.pwf=210;VT.pwf=''
function apAct(a){const [v,k]=a.split(':'),N=k&&apd(k)?.t
 if(v=='pwf'){S.sg.pw=+k;S.dd=null;draw();return 1}
 if(v=='apo'){to(S.apl[k]||apd(k).p);return 1} if(v=='aback'){bk();return 1} if(v=='retx'){S.fr=null;draw();return 1}
 if(v=='app'){const L=S.ap,on=L.includes(k);S.ap=on?L.filter(x=>x!=k):[...L,k];draw();S.back=()=>S.ap=L;toast(on?`${N}已从侧边栏移除|撤销`:`${N}已添加到侧边栏|撤销`);return 1}
 if(v=='apa'){S.dd=null;if(!S.my.includes(k))S.my=[...S.my,k];draw();S.back=()=>to('my-'+k);toast(`${PD[k].t}已添加到应用中心|打开`);return 1}
 if(v=='apr'){const m=S.my,L=S.ap;S.my=m.filter(x=>x!=k);S.ap=L.filter(x=>x!='my-'+k);draw();S.back=()=>{S.my=m;S.ap=L};toast(`${PD[k].t}已从应用中心移除|撤销`);return 1}
 if(v=='apx'){mlc();S.ml.on=+k;S.ml.bx=+k?['qq','gm']:[];S.ml.st='ok';S.ml.s=0;delete S.apl.ml;draw();return 1}
 if(v=='lgc'){S.lg.c=k;draw();return 1}
 if(v=='lga'){const o=S.lg,e=$('#lgin'),n=Math.round(parseFloat(e.value)*100)/100,t=$('#lgnt').value.trim().replace(/[<&"]/g,'');if(!(n>0)){e.focus();toast('请输入金额');return 1}o.L[0][1].unshift([o.c,t||o.c,n]);o.t[o.c]+=n;o.d[6][1]+=n;e.value='';$('#lgnt').value='';draw();$('#lgin').focus();return 1}
 return 0}
document.addEventListener('keydown',e=>{if(/^lg(in|nt)$/.test(e.target.id)&&e.key=='Enter'&&!e.isComposing){e.preventDefault();apAct('lga')}})
// 看别的样子，不是软件的一部分
const apalt=()=>`<div class="alt" style="left:640px"><span>邮箱</span>${['未连接','已连接'].map((t,i)=>`<button class="${i==+!!S.ml.on?'on':''}" style="width:auto;padding:0 11px" ${act('apx:'+i)}>${t}</button>`).join('')}</div>`
