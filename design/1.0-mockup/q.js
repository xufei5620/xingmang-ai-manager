// AI 停下来问的问题：卡片占的就是平时打字的地方，答完变成对话里的一句；没答的一律写“已跳过”，不替客户选
const QS={one:[{h:'格式',q:'通知使用哪种格式？',x:1,o:[['Word 文档','便于继续修改',1],['PDF','排版固定，适合直接打印'],['图片','便于发送到微信群']]}],
 two:[{h:'内容',q:'通知需要包含哪些内容？',m:1,x:1,o:[['放假与返岗日期','',1],['值班安排',''],['快递停发提醒',''],['安全注意事项','']]}],
 re:[{h:'改期',q:'预约最晚何时可以改期？',x:1,o:[['开课前 24 小时','便于安排候补学员',1],['开课前 2 小时',''],['不支持改期','']]}],
 key:[{h:'API Key',q:'请输入短信平台的 API Key',s:1,o:[]}]}
QS.all=[QS.one[0],QS.two[0],{h:'落款',q:'落款使用哪个名称？',x:1,o:[]}]
const qnew=(id,k,o={})=>S.q={id,L:QS[k],k,i:0,a:{},t:{},st:'ask',...o}
const qon=id=>S.q?.id==id&&S.q.st=='ask'
const qhas=(o,i)=>!!(o.a[i]?.length||o.a[i]==null&&o.t[i]?.trim()||o.L[i].m&&o.t[i]?.trim())
const qan=(o,i)=>{const L=o.L[i],T=(o.a[i]||[]).map(k=>L.o[k][0]);if((L.m||!T.length)&&o.t[i]?.trim())T.push(L.s?'已填写':o.t[i].trim());return T.join('、')}
const qlast=o=>o.L.every((_,i)=>i==o.i||qhas(o,i)||o.sk?.[i])
const qcard=(id,c)=>{const o=S.q,n=o.i,L=o.L[n],A=o.a[n]||[],x=o.t[n]||'',on=!!x.trim()&&(L.m||!A.length),N=o.L.length
 return `<div class="card fo cbx qk" data-k="qk${id}" role="group" aria-labelledby="qkt">${N>1?`<div class="r qkn">${o.L.map((l,i)=>`<button class="${i==n?'on':''} ${qhas(o,i)?'ok':''}" ${i==n?'aria-current="step"':''} ${act('qki:'+i)}><i>${qhas(o,i)?I('check',12):i+1}</i>${l.h}</button>`).join('')}</div>`:''}
<div class="r qkh"><b class="g" id="qkt">${L.q}</b>${L.m?'<span class="m3 s">可多选</span>':''}</div>
${L.o.length?`<div class="qkl scr" role="${L.m?'group':'radiogroup'}" aria-labelledby="qkt">${L.o.map((p,k)=>`<button class="qko ${A.includes(k)?'on':''}" role="${L.m?'checkbox':'radio'}" aria-checked="${A.includes(k)}" ${act('qko:'+k)}><span class="qkm ${L.m?'sq':''}">${A.includes(k)?I('check',14):k+1}</span><span class="g"><b>${p[0]}${p[2]?'<em>推荐</em>':''}</b>${p[1]?`<small>${p[1]}</small>`:''}</span></button>`).join('')}${L.x?`<label class="qko ${on?'on':''}"><span class="qkm ${L.m?'sq':''}">${on?I('check',14):I('pencil',13)}</span><input id="qkx" class="g" autocomplete="off" aria-label="其他答案" placeholder="其他答案" value="${qe(x)}"></label>`:''}</div>`
 :`<div class="r qkp">${L.s?I('key-round',18):''}<input id="qkx" class="g" type="${L.s&&!o.see?'password':'text'}" autocomplete="off" aria-labelledby="qkt" placeholder="请输入" value="${qe(x)}">${L.s?`<button class="ib" title="${o.see?'隐藏':'显示'}" aria-label="${o.see?'隐藏':'显示'}" ${act('qksee')}>${I(o.see?'eye-off':'eye',18)}</button>`:''}</div>${L.s?`<div class="m s qks">将发送给 ${VD[c.v].n}，对话中不显示</div>`:''}`}
<div class="r qkf">${o.late?`<button class="b q" ${act('qkx')}>取消</button><span class="g"></span>`:`<button class="b q" ${act('qkstop')}><i class="qsq"></i>停止</button><span class="g"></span><button class="b q" ${act('qkskip')}>跳过</button>`}<button class="b p" ${qhas(o,n)?'':'disabled'} ${act('qkgo')}>${!qlast(o)?'下一题':o.late?'发送':'提交'}</button></div></div>`}
// 答完以后在对话里留下的样子
const qrec=id=>{const o=S.q;if(o?.id!=id||!/^(done|skip)$/.test(o.st))return '';const N=o.L.length>1&&o.st!='skip';return `<div class="qr" data-k="qr"><div class="${N?'mu':''}">${(o.st=='skip'?[o.L[0]]:o.L).map((l,i)=>{const a=o.st=='skip'?'':qan(o,i);return `<span>${N?l.h:l.q}</span><b class="${a?'':'no'}">${l.s&&a?I('lock',14):''}${a||'已跳过'}</b>`}).join('')}</div>${o.st=='skip'?`<button class="b q" ${act('qkre')}>补充回答</button>`:''}</div>`}
const qexp=id=>S.q?.id==id&&S.q.st=='exp'?`<div class="r qxp" data-k="qx"><span class="g"><b>${S.q.why?'已停止':'提问已过期'}</b><small>${S.q.L.length>1?`${S.q.L.length} 个问题未回答`:S.q.L[0].q}</small></span><button class="b" ${act('qkre')}>回答并继续</button></div>`:''
const qxd=id=>S.q?.id==id&&S.q.st=='exp'
const qbx=(id,c,f)=>qon(id)?qcard(id,c):f()
// 软件不在眼前时：选项不超过三个的单选题，直接在通知里答；别的点开再答。要遮住的不在通知里写内容
const dkqn=()=>{const o=S.q,L=o.L[0],V=VD[(S.cvs[o.id]||S.vs[S.v]).v].n;return `<div class="a dkn" data-k="dkqn"><div class="r"><img src="br/symbol-standard.svg" height="17" alt=""><span class="g">星芒 AI</span><time>刚刚</time><button class="ib" title="关闭" aria-label="关闭提醒" ${act('qkn:x')}>${I('x',15)}</button></div><button class="r dkqb" ${act('qkn:o')}><span class="lg" style="width:40px;height:40px">${lo(o.v||'ds',22)}</span><span class="g"><b>${L.q}</b><small>撰写春节放假通知</small></span></button>${o.L.length==1&&!L.m&&L.o.length&&L.o.length<4?`<div class="r" style="gap:8px">${L.o.map((p,k)=>`<button class="b g" ${act('qkn:'+k)}>${p[0]}</button>`).join('')}</div>`:`<div class="r" style="gap:8px"><button class="b p g" ${act('qkn:o')}>回答</button></div>`}</div>`}
const qalt=()=>`<div class="alt" style="left:420px;top:auto;bottom:6px"><span>提问</span>${[['one','单选'],['two','多选'],['all','多题'],['own','其他答案'],['done','已回答'],['skip','已跳过'],['exp','已过期']].map(([k,t])=>`<button style="width:auto;padding:0 11px" ${act('qdemo:'+k)}>${t}</button>`).join('')}</div>`
const qend=o=>{o.st=o.L.some((_,i)=>qhas(o,i))?'done':'skip';if(o.late){o.late=0}S.asked2=1}
const qnext=o=>{const L=o.L.length;for(let j=1;j<=L;j++){const i=(o.i+j)%L;if(!qhas(o,i)&&!o.sk?.[i]&&i!=o.i){o.i=i;o.see=0;return 1}}return 0}
function qAct(a){const [v,k]=a.split(':'),o=S.q;if(!/^q(k|demo)/.test(v))return
 const D=()=>{draw();return 1}
 if(v=='qdemo'){const m={own:'one',done:'all',skip:'one',exp:'one'}[k]||k;qnew('new',m);if(k=='own')S.q.t[0]='网页，可转发链接';if(k=='done')Object.assign(S.q,{a:{0:[0],1:[0,1]},st:'done'});if(/skip|exp/.test(k))S.q.st=k;return D()}
 if(!o)return 1
 if(v=='qkn'){if(k=='x'){S.dsk.qn=0;return D()}if(k=='o'){S.dsk.qn=0;if(o.id=='new'&&!S.nw){begin('撰写春节放假通知，排版后可直接打印');S.nw.k=1;S.q=o}S.page='p-new';return D()}o.a[0]=[+k];o.st='done';S.dsk.qn=0;return D()}
 if(v=='qki'){o.i=+k;return D()}
 if(v=='qko'){const L=o.L[o.i],A=o.a[o.i]||[];o.a[o.i]=L.m?A.includes(+k)?A.filter(x=>x!=k):[...A,+k].sort():A.includes(+k)?null:[+k];if(!o.a[o.i]?.length)delete o.a[o.i];if(!L.m)o.t[o.i]='';if(o.sk)delete o.sk[o.i];draw()
  if(!L.m&&o.L.length>1&&o.a[o.i]&&!qlast(o)){const i=o.i;setTimeout(()=>{if(S.q==o&&o.st=='ask'&&o.i==i&&o.a[i]){qnext(o);draw();$('.qk .qko,.qk #qkx')?.focus({preventScroll:true})}},260)}return 1}
 if(v=='qksee'){o.see=!o.see;S.fo='#qkx';return D()}
 if(v=='qkgo'){if(!qhas(o,o.i))return 1;if(!qnext(o))qend(o);return D()}
 if(v=='qkskip'){(o.sk??={})[o.i]=1;delete o.a[o.i];o.t[o.i]='';if(!qnext(o))qend(o);return D()}
 if(v=='qkx'){o.st=o.was;o.late=0;return D()}
 if(v=='qkre'){o.was=o.st;Object.assign(o,{st:'ask',late:1,i:0,sk:{}});return D()}
 if(v=='qkstop'){o.st='exp';o.why=1;return D()}
 return 1}
document.addEventListener('input',e=>{if(e.target.id!='qkx'||!S.q)return;const o=S.q,L=o.L[o.i];o.t[o.i]=e.target.value;if(!L.m&&e.target.value.trim())delete o.a[o.i];if(o.sk)delete o.sk[o.i];draw()})
// 数字键选、上下键移动、回车提交：光标进了卡片才管用，正在别处打字时不会误答
document.addEventListener('keydown',e=>{const c=e.target.closest?.('.qk');if(!c||e.isComposing||e.ctrlKey||e.metaKey||e.altKey)return;const T=e.target.id=='qkx',R=[...c.querySelectorAll('.qko')]
 if(e.key=='Enter'&&(T||S.q.L[S.q.i].m&&e.target.matches('.qko')||e.target.matches('.qko.on'))){e.preventDefault();return qAct('qkgo')}
 if(!T&&/^[1-9]$/.test(e.key)&&R[e.key-1]?.dataset.act){e.preventDefault();const k=e.key-1;R[k].focus();return qAct('qko:'+k)}
 if(/^Arrow(Up|Down)$/.test(e.key)&&R.length){const i=R.findIndex(r=>r.contains(e.target));if(i<0)return;e.preventDefault();const n=R[(i+(e.key=='ArrowDown'?1:-1)+R.length)%R.length];(n.querySelector('input')||n).focus()}})
