// 各家 AI 自己的模型、思考强度和权限。换一家，后面几样整套跟着换
const E7=[['轻度','响应快，适合小幅修改'],['中','适合日常任务'],['高','推理更充分，耗时更长'],['极高','适合复杂任务'],['Max','适合高难度问题'],['Ultra','由多个子智能体协作完成'],['持续','适合长时间运行的任务']]
const EC=[['低','响应快，适合小幅修改'],['中','适合日常任务'],['高','推理更充分，耗时更长'],['极高','适合复杂任务'],['最大','适合高难度问题']]
const ASK=['请求批准','每次操作前需要确认','hand'],FULL=t=>[t,'可访问全部文件，且不再请求确认','shield-alert']
const VD={
cx:{n:'Codex',app:'Codex 桌面端',e:E7,m:[['GPT-6.3-Astra','适合复杂的端到端任务',272,7],['GPT-6.2-Sol','适合编码、文档与规划',500,6],['GPT-6.1-Terra','速度快、成本低，支持图片',500,6],['GPT-6-Luna','适合目标明确的批量任务',272,5]],p:[['请求审批','联网或访问外部文件时需要确认','hand'],['替我审批','自动审核请求，有风险时需要确认','shield-check'],FULL('完全访问权限')]},
cc:{n:'Claude Code',app:'Claude Desktop',e:EC,m:[['Opus 5.6','适合复杂编码与资料分析',1000,5],['Sonnet 5.6','适合日常任务，速度更快',1000,5],['Haiku 5.5','适合简单任务，速度最快',1000,5],['Fable 5.2','适合高难度的长任务',1000,5]],p:[['手动','修改文件和运行命令前需要确认','hand'],['接受编辑','自动修改文件，运行命令前需要确认','file-pen-line'],['计划','先制定计划，确认后执行','list-checks'],['自动','自动判断，有风险时需要确认','shield-check'],FULL('跳过权限')]},
gk:{n:'Grok',e:EC,m:[['Grok 4.7','',256,4],['Grok 4.6','',0,4],['Grok 4.5','',0,4]],p:[ASK,FULL('完全访问')]},
ag:{n:'Antigravity',app:'Antigravity 桌面端',e:EC,m:[['Gemini 4 Neon','',0,4],['Gemini 4 Carbon','',0,3],['Gemini 4 Hydrogen','',0,3]],p:[ASK,['接受编辑','自动修改文件，运行命令前需要确认','file-pen-line'],FULL('完全访问')]},
ds:{n:'DeepSeek',e:[['关','不进行深度推理'],EC[0],EC[2],['最高','适合高难度问题']],m:[['DeepSeek Flash','支持图片，适合日常任务',1000,4],['DeepSeek V4 Pro','适合复杂任务，仅支持文本',1000,4,1]],p:[['每次询问','每次操作前需要确认','hand'],FULL('完全访问')]}}
const cf0=(v,m,e,p,u)=>({v,m,e,p,u})
S.v='ds';S.vs={cx:cf0('cx',1,1,0),cc:cf0('cc',0,1,0),gk:cf0('gk',0,2,0),ag:cf0('ag',0,1,0),ds:cf0('ds',0,2,0)}
S.cvs={tao:cf0('cx',0,2,0,38),sale:cf0('cc',1,1,1,12),price:cf0('cx',1,1,1,17),order:cf0('ds',0,2,0,9),book:cf0('cx',0,3,1,44),photo:cf0('cc',2,1,1,6),sign:cf0('cx',1,1,1,14),shop:cf0('cc',0,2,1,21)}
S.nw=null;S.ot=null
const kw=n=>n>=1000?n/1000+'M':n+'K'
// 正在改谁的设置：设置页里是那一家的默认，对话页里是这段对话，别处是新对话
const curc=()=>{const q=S.dd?.k?.split(':')[1];if(q)return S.vs[q]||S.cvs[q];const m=S.page.match(/^p-(\w+)$/);return m&&!S.pop&&S.cvs[m[1]]||S.vs[S.v]}
const vm=c=>VD[c.v].m[c.m],ves=c=>VD[c.v].e.slice(0,vm(c)[3]),vew=c=>ves(c)[Math.min(c.e,ves(c).length-1)]
// 上下文圆圈：没开始聊时是虚线，说明还没有数
const ring=(c,z=18)=>{const u=c.u,R=7.2,L=2*Math.PI*R,w=u>=80;return `<svg width="${z}" height="${z}" viewBox="0 0 18 18" style="flex:none" class="rng"><circle cx="9" cy="9" r="${R}" fill="none" stroke="var(--ringb)" stroke-width="2.4" ${u==null?`stroke-dasharray="${L/12*.56} ${L/12*.44}"`:''}/>${u?`<circle cx="9" cy="9" r="${R}" fill="none" stroke="${w?'#d3a452':'#3a78d0'}" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${L*u/100} ${L}" transform="rotate(-90 9 9)"/>`:''}</svg>`}
// 智能编程里一屏有两段对话，每段记自己的
const pane=(id,k,v=k)=>S.cvs[id+'_'+k]??={...S.vs[v],id:id+'_'+k,u:k==S.cvs[id].v?S.cvs[id].u:k==v?7:null}
const sfx=c=>c.id?':'+c.id:''
const pk=(k,b,t,x='')=>`<button data-dd="${k}" aria-haspopup="menu" title="${t}" class="${x}">${b}</button>`
// 圆圈、模型、思考强度连成一条
const VO=['ds','cx','cc','gk','ag']
// 暂不可用的那一家：在列表里留着，灰的，写明原因
S.na=''
// 说话转成文字在本机上做，第一次用要先下载语音包。0 没下载，1 正在下，2 能用
S.spk=0;S.spp=0
const mic=(z=18)=>S.vo.on?vopl():S.spk==2&&!S.vo.no?`<button class="ib" title="语音输入" aria-label="语音输入" ${act('mic')}>${I('mic',z)}</button>`:`<button class="ib" data-dd="mk" aria-haspopup="menu" title="${S.spk==1?'正在下载语音包':'语音输入'}" aria-label="${S.spk==1?'正在下载语音包':'语音输入'}">${S.spk==1?`<svg width="28" height="28" viewBox="0 0 28 28" style="position:absolute;left:4px;top:4px"><circle cx="14" cy="14" r="12.5" fill="none" stroke="var(--ringb)" stroke-width="2"/><circle cx="14" cy="14" r="12.5" fill="none" stroke="#3a78d0" stroke-width="2" stroke-linecap="round" stroke-dasharray="${78.5*S.spp/100} 78.5" transform="rotate(-90 14 14)"/></svg>${I('mic',14,'color:var(--blue)')}`:I('mic',z)}</button>`
const spgo=()=>{if(S.spk!=1)return;S.spp+=S.spp<90?6:5;if(S.spp>=100){S.spk=2;S.spp=0;if(S.dd?.k=='mk')S.dd=null;draw();toast('语音包已下载，可开始语音输入');return}draw();setTimeout(spgo,260)}
// 平时只摆正在用的那一家，点开才是全部五家
const vic=()=>pk('vv',`${lo(S.v,20)}${I('chevron-down',14)}`,'切换 AI，当前：'+VD[S.v].n,'jv')
const joined=(c,a='')=>{const w=vm(c)[2],e=vew(c);return `<span class="jn">${a}${pk('vm'+sfx(c),`${vm(c)[0]}${c.f?I('zap',14,'color:var(--gold)'):''}${I('chevron-down',14)}`,'模型')}${e?pk('ve'+sfx(c),`${e[0]}${I('chevron-down',14)}`,'思考强度'):''}${pk('vc'+sfx(c),`${ring(c)}${w&&!c.id?`<span class="num2">${kw(w)}</span>`:''}`,'上下文窗口','jc')}</span>`}
const permc=(c,q='')=>{const p=VD[c.v].p[c.p],r=p[2]=='shield-alert';return `<button class="chip ${q} ${r?'risk':''}" data-dd="vp${sfx(c)}" aria-haspopup="menu" title="权限">${I(p[2],17)}${p[0]}${I('chevron-down',14)}</button>`}
// 装没装好只看这一处：S.no1 是新用户还没装的那几家
const vno=v=>!!S.no1?.includes(v)||v==S.miss&&!S.dsok,needDs=()=>vno(S.v)
const comp=x=>big(840,'position:relative;'+x)
// “+”里收着：文件、工作文件夹、技能、灵感，还有 Codex 自己的“先出计划”。选过的摆在字的上面，随时能拿掉
const ak=()=>{const q=S.dd?.k?.split(':')[1];return q||(S.pop=='new'?'new+':/^home/.test(S.page)?'home':S.page)}
const at=k=>S.at[k]??={f:[],s:[],d:''}
S.at={};S.miss='ag'
const FS2=[['上课时间表.xlsx','table-2'],['工作室照片.jpg','image'],['价格说明.docx','file-text']]
const plus=(k='')=>`<button class="ib pls" data-dd="va${k?':'+k:''}" aria-haspopup="menu" title="添加内容" aria-label="添加内容">${I('plus',20)}</button>`
const pil=(i,t,a)=>`<span class="pil">${I(i,15)}<span class="nw">${t}</span><button title="移除" aria-label="移除 ${t}" ${act(a)}>${I('x',13)}</button></span>`
const pils=(k,c)=>{const o=S.at[k]||{f:[],s:[],d:''},L=[o.pc&&pil('mouse-pointer-click','电脑操控','cutg'),o.m&&pil('flask-conical',o.m,'xm:'+k),o.d&&pil('folder',o.d,'xd:'+k),...o.f.map((f,n)=>pil(FS2[f][1],FS2[f][0],'xf:'+k+':'+n)),...o.s.map(s=>pil(SK.find(x=>x[0]==s)[3],SK.find(x=>x[0]==s)[1],'xs:'+k+':'+s)),c?.pl&&c.v=='cx'&&pil('list-checks','计划模式','vplan'),(c?.v||S.v)=='ds'&&o.f.some(f=>FS2[f][1]=='image')&&'<span class="xs m3 nw" style="align-self:center">图片仅在星芒中可见</span>'].filter(Boolean);return L.length?`<div class="r pls2">${L.join('')}</div>`:''}
// 小弹层：四样各有各的样子
const VW={vv:288,mk:300,va:288,vm:372,ve:350,vp:396,vc:316,vo:330}
const vrow=(on,a,b,r='',i='')=>`<button class="vrw ${on?'on':''}" role="menuitemradio" aria-checked="${on}" ${a}>${i}<span class="g" style="min-width:0">${b}</span>${r}<span class="vck">${on?I('check',17):''}</span></button>`
const two=(a,b)=>`<b class="nw">${a}</b>${b?`<small class="nw">${b}</small>`:''}`
const VX={
vv:()=>VO.map(v=>{const na=v==S.na,no=v=='ds'&&S.dsn&&!S.dk,x=na?'暂不可用':S.ins[v]&&!S.ins[v].er&&vno(v)?'安装中':vno(v)?'未安装':'';return `<button class="vrw" role="menuitemradio" aria-checked="${v==S.v}" ${na?'disabled':act('v:'+v)}>${vav(v)}<span class="g" style="min-width:0">${two(VD[v].n,no?'暂未开通，可使用自有 API Key':v=='ds'&&S.dk?'使用自有 API Key':'')}</span>${x?`<span class="xs m3 nw">${x}</span>`:''}${no?I('chevron-right',15,'color:var(--ink3)'):v==S.v?`<span class="vck">${I('check',17)}</span>`:''}</button>`}).join(''),
mk:()=>S.spk==2?vono():S.spk?`<div style="padding:10px 12px 8px"><div class="r"><b class="g" style="font-size:16px">正在下载语音包</b><span class="num2">${S.spp}%</span></div><div style="height:7px;border-radius:9px;background:var(--bar);margin:12px 0 10px;overflow:hidden"><i style="display:block;height:7px;border-radius:9px;width:${S.spp}%;background:#4a86d8;transition:width .2s"></i></div><div class="r"><span class="g"></span><button class="b q" style="height:32px;margin-right:-8px" ${act('spx')}>取消</button></div></div>`:`<div style="padding:10px 12px 12px"><b style="font-size:16px">语音输入</b><div class="m s" style="margin:4px 0 14px">首次使用需下载语音包（241 MB），<br>语音在本机识别，无需联网。</div><button class="b p" style="width:100%" ${act('spdl')}>${I('download',16)}下载</button></div>`,
va:c=>{const k=ak(),o=at(k),s=S.dd.s,bk=t=>`<button class="mr" style="height:38px;font-weight:600;padding-left:6px" ${act('va:')}>${I('chevron-left',18)}${t}</button><div class="hr" style="margin:4px 6px"></div>`,it=(i,t,a,r='',ar=1)=>`<button class="mr" role="menuitem" ${a}>${I(i,18)}<span class="nw">${t}</span><span class="g"></span><span class="xs m3 nw">${r}</span>${ar?I('chevron-right',15,'color:var(--ink3)'):''}</button>`
 if(s=='dir')return bk('工作文件夹')+['新文件夹','陶艺课预约','每日销售报表','选择其他文件夹'].map((t,n)=>`<button class="mr" ${act('vd:'+(n?t:''))}>${I(n==0?'folder-plus':n==3?'folder-search':'folder',18)}<span class="g">${t}</span>${(o.d||'新文件夹')==t?I('check',16,'color:var(--blue)'):''}</button>`).join('')
 if(s=='sk')return bk('使用技能')+`<div class="scr" style="max-height:236px">${mysk().map(x=>`<button class="mr" ${act('vk:'+x[0])}>${skc(x,26)}<span class="g">${x[1]}</span>${o.s.includes(x[0])?I('check',16,'color:var(--blue)'):''}</button>`).join('')}</div>`
 return (vm(c)[4]?it('paperclip','上传文件',act('afile'),'',0)+`<div class="mr off">${I('image-off',18)}<span class="nw">图片</span><span class="g"></span><span class="xs nw">${vm(c)[0].replace('DeepSeek ','')} 不支持图片</span></div>`:it('paperclip','上传图片和文件',act('afile'),'',0))+(/^(home|new\+$)/.test(k)?it('folder','工作文件夹',act('va:dir'),o.d||'新文件夹'):'')+it('wand-sparkles','使用技能',act('va:sk'),o.s.length?o.s.length+' 个':'')+it('mouse-pointer-click','电脑操控',S.cu.on?act('cutg'):go('set-pc'),S.cu.on?(o.pc?'已开启':''):'未启用',S.cu.on?0:1)+(/^(home|new\+$)/.test(k)?it('lightbulb','从灵感开始',go('inspo')):'')+(c.v=='cx'?`<div class="hr"></div><div class="mr" style="cursor:default;background:none">${I('list-checks',18)}<span class="g">先制定计划，确认后执行</span><button class="sw ${c.pl?'on':''}" aria-label="计划模式" ${act('vplan')}></button></div>`:'')},
vm:c=>VD[c.v].m.map((m,k)=>vrow(k==c.m,act('vm:'+k),two(m[0],m[1]),m[2]?`<span class="num2 m3">${kw(m[2])}</span>`:'')).join('')+(/^c[xc]$/.test(c.v)?`<div class="hr"></div><div class="r" style="height:44px;padding:0 10px 0 12px"><span class="g" style="font-weight:500">${c.v=='cx'?'速度':'快速模式'}</span>${c.v=='cx'?`<span class="seg">${['标准','快速'].map((t,k)=>`<button class="${k==(c.f||0)?'on':''}" style="height:28px" ${act('vf:'+k)}>${t}</button>`).join('')}</span>`:`<button class="sw ${c.f?'on':''}" aria-label="快速模式" ${act('vf:'+(c.f?0:1))}></button>`}</div>`:'')+(c.v=='ds'&&S.dk?`<div class="hr"></div><div class="r" style="min-height:44px;padding:4px 6px 4px 12px"><span class="g s m">使用自有 API Key，<br>费用由 DeepSeek 收取</span><button class="b q" style="height:32px" ${act('dkoff')}>移除</button></div>`:''),
ve:c=>{const L=ves(c),n=L.length,i=Math.min(c.e,n-1),w=100/n;return `<div style="padding:10px 12px 8px"><div class="r" style="align-items:baseline;gap:10px"><b style="font-size:18px">${L[i][0]}</b><span class="m s">${L[i][1]}</span></div><div class="efs"><i style="left:${w/2}%;right:${w/2}%"></i><i class="f" style="left:${w/2}%;width:${w*i}%"></i>${L.map((e,k)=>`<button class="${k<i?'p':k==i?'on':''}" aria-label="${e[0]}" ${act('ve:'+k)}><u></u><span>${e[0]}</span></button>`).join('')}</div></div>${c.v=='cc'?`<div class="hr"></div><div class="r" style="height:44px;padding:0 10px 0 12px"><b class="g" style="font-weight:500">Ultracode</b><button class="sw ${c.ul?'on':''}" aria-label="Ultracode" ${act('vu')}></button></div>`:''}`},
vp:c=>VD[c.v].p.map((p,k)=>vrow(k==c.p,act('vp:'+k),two(p[0],p[1]),'',`<span class="vpi ${p[2]=='shield-alert'?'risk':''}">${I(p[2],18)}</span>`)).join(''),
vc:c=>{const w=vm(c)[2],u=c.u;return `<div style="padding:10px 12px 12px"><div class="r"><b class="g" style="font-size:16px">上下文窗口</b>${u==null?'':`<b class="num2">${u}%</b>`}</div>${u==null?`<div style="font-size:24px;font-weight:600;line-height:1.5;margin-top:2px">${w?kw(w):'未知'}</div><div class="m3 s">首次回复后显示用量</div>`:`<div class="m s" style="margin-top:3px">已使用 ${w>=1000?Math.round(w*u/100)+'K':Math.round(w*u/100)+'K'}，共 ${kw(w)}</div><div style="height:7px;border-radius:9px;background:var(--bar);margin:11px 0 13px;overflow:hidden"><i style="display:block;height:7px;border-radius:9px;width:${u}%;background:${u>=80?'#d3a452':'#4a86d8'}"></i></div><button class="b" style="width:100%;height:36px" ${act('compact')}>${I('fold-vertical',16)}压缩上下文</button>`}</div>`},
vo:c=>{const V=VD[c.v],id=S.page.slice(2);return (c.v=='cx'?vrow(0,act('opapp'),two('Codex 桌面端','在桌面端继续此对话'),'',lg('cx',34)):'')+vrow(0,act('opcli'),two('命令行','以副本继续，不影响当前对话'),'',`<span class="lg" style="width:34px;height:34px">${I('terminal',17)}</span>`)}}
const VT={vv:'',mk:'',va:'',vm:'',ve:'',vp:'',vc:'',vo:'打开方式'}
const vpop=()=>{const [k]=S.dd.k.split(':'),w=VW[k],u=S.dd.y>470;return `<div class="dim cl" data-ddx></div><div class="pop a" role="menu" style="left:${Math.min(S.dd.x,(S.dd.r||1428)-w)}px;${u?`bottom:${900-S.dd.y+8}px`:`top:${S.dd.y+46}px`};width:${w}px;padding:6px;border-radius:18px;z-index:60"><div class="pc" style="padding:5px;border-radius:13px">${VT[k]?`<div class="xs m3" style="padding:5px 10px 4px">${VT[k]}</div>`:''}${VX[k](curc())}</div></div>`}
// 对话页：说的话、它做的每一步、要你点头的事，都照它自己的样子
const TR={tao:['globe','已浏览 9 个网页'],sale:['terminal','已运行 汇总.py','41 单'],price:['globe','已浏览 2 个网站'],order:['table-2','已读取 3 张表格','330 行'],book:['bug','已复现问题并定位原因'],photo:['images','已分析 86 张照片'],sign:['smartphone','已在手机尺寸下测试 5 次'],shop:['images','已读取 4 张商品图']}
const trow=(i,t,r='',a='')=>`<${a?'button':'div'} class="trw" ${a}>${I(i,16)}<span class="nw">${t}</span>${r?`<span class="num2 m3">${r}</span>`:''}${a?I('chevron-right',15,'color:var(--ink3)'):''}</${a?'button':'div'}>`
const fsum=(id,d)=>{return trow('file-pen-line',`已修改 ${d.f.length} 个文件`,'',act('res:'+id+':1'))}
const vav=v=>`<span class="sx">${lo(v,20)}</span>`
const vbot=(v,b)=>`<div class="r" style="gap:12px;align-items:flex-start">${vav(v)}<div class="g c" style="gap:12px;padding-top:4px;min-width:0">${b}</div></div>`
const box=(ph,c,run)=>`<div class="card fo cbx">${pils(c.id||S.page,c)}<input ${c.id?`data-tin="${c.id}"`:'id="say"'} class="g" style="width:100%;height:34px;font-size:15px" placeholder="${ph}"><div class="r" style="gap:4px;margin-top:8px">${plus(c.id)}${permc(c,'q')}<span class="g"></span>${joined(c)}${c.id?'':mic()}${run?`<button class="snd" title="停止" aria-label="停止" ${run.startsWith('dd:')?`data-dd="${run.slice(3)}" aria-haspopup="menu"`:act(run)}><i></i></button>`:`<button class="snd" title="发送" aria-label="发送" ${act('say')}>${I('arrow-up',19)}</button>`}</div></div>`
const askCard=id=>{const x=sta(id),c=S.cvs[id];if(x.k=='you')return `<div class="y" style="border-radius:16px;padding:14px 16px 15px;flex:none"><b style="font-size:16px">安装短信组件？</b><div class="m s" style="margin:2px 0 ${S.sg.cx?10:14}px">用于发送预约提醒。安装到此项目，可撤销。</div>${S.sg.cx?'<div class="cmd mono" style="margin-top:0">npm install sms-kit</div>':''}<div class="r" style="gap:8px"><button class="b p" ${act('yes')}>允许</button><button class="b" ${act('yesall')}>本次对话均允许</button><button class="b q" ${act('no')}>不允许</button><span class="g"></span><button class="b q s" style="color:var(--ink3)" aria-expanded="${!!S.sg.cx}" ${act('tmcx')}>${S.sg.cx?'收起命令':'查看命令'}</button></div></div>`
 return ''}
const opb=c=>c.v=='cx'?`<button class="b" data-dd="vo" aria-haspopup="menu">${lo('cx',17)}在 Codex 中打开${I('chevron-down',15)}</button>`:`<button class="b" title="以副本继续，不影响当前对话" ${act('opcli')}>${I('terminal',16)}在命令行中继续</button>`

const newb=`<button class="ib" title="新建对话 Ctrl N" aria-label="新建对话" ${act('new')}>${I('square-pen',18)}</button>`
const chead=(t,b0,m,b=newb+b0)=>hdr(t,b,m).replace('left:24px','left:12px').replace('<h1',bkb()+'<i class="vl" style="margin:0 4px 0 -4px"></i><h1')
const proj=id=>{const d=PD[id],x=sta(id),c=S.cvs[id],t=S.sg['res-'+id]||0,run=x.k=='run';return shell(`${chead(d.t,`<button class="ib" title="撤销上一步" ${act('undo')}>${I('undo-2',18)}</button>${x.k=='wait'?`<button class="b p" ${act('run:'+id)}>${I('play',15)}继续</button>`:''}${tmore()}`)}
<div class="a c" style="left:20px;top:64px;width:556px;height:800px"><div class="c g scr" id="log" style="padding:8px 8px 18px 4px;gap:20px;margin-right:-8px">${me(d.ask)}${vbot(S.cut[id]?.from&&S.cut[id].st=='done'?S.cut[id].from:c.v,trow(TR[id][0],TR[id][1],TR[id][2]||'',act('res:'+id+':2'))+sayt(...d.say[0])+plan(id)+fsum(id,d)+d.say.slice(1).map(a=>sayt(...a)).join('')+(id=='tao'&&S.asked?sayt('19:46',S.asked=='no'?'已改为页面内提醒。':S.q?.id=='tao'?'短信组件已安装，发送测试短信需要 API Key。':'已安装，正在发送测试短信。'):'')+askCard(id)+(run&&S.cut[id]?.st!='done'&&S.q?.id!=id?`<span class="thk">正在处理</span>`:''))}${qexp(id)&&vbot(c.v,qexp(id))}${qrec(id)}${qrec(id)&&vbot(c.v,'<span class="thk">正在处理</span>')}${x.k=='err'?cutc(id):''}${cutd(id)}${S.said[id]?me(S.said[id])+vbot(c.v,'<span class="thk">正在思考</span>'):''}</div>${qbx(id,c,()=>box(`向 ${VD[c.v].n} 发送消息`,c,run&&!qxd(id)?'stop:'+id:''))}</div>
<div class="a card c" style="left:596px;top:68px;width:580px;height:796px;overflow:hidden"><div class="r" style="height:54px;padding:0 12px;flex:none;gap:4px">${seg(['预览','文件','过程',...(TMH[id]?['分工']:[])],0,'res-'+id)}<span class="g"></span>${id=='tao'&&!t?`<button class="ib" title="切换到${S.ph?'电脑':'手机'}视图" style="${S.ph?'background:var(--sel);color:var(--blue)':''}" ${act('ph')}>${I('smartphone',18)}</button>`:''}${APW.includes(id)&&x.k=='ok'&&!t?`<button class="b q" ${act(S.my.includes(id)?'apo:my-'+id:'apa:'+id)}>${I('layout-grid',16)}${S.my.includes(id)?'打开应用':'添加到应用中心'}</button>`:''}${`<button class="b" style="height:36px;margin-left:4px" ${act('dir')}>${I('folder-open',16)}打开文件夹</button>`}</div>${t==3?thist(id):t==2?how(id,d):t?`<div style="padding:4px 12px">${[...d.dirs.map(x=>['folder',x,'']),...d.f.map(x=>['file',x[0],d.m])].map(([i,t,m])=>`<button class="r mr" ${act('open')}>${I(i,17)}<span>${t}</span><span class="g"></span><span class="xs m3">${m}</span></button>`).join('')}</div>`:`<div class="g x" data-k="rs${id}${S.ph?1:0}" style="margin:0 12px 12px;border-radius:13px;overflow:hidden;box-shadow:0 0 0 1px var(--line2)">${RS[id]()}</div>`}</div>`)}
for(const id in PD)P['p-'+id]=()=>proj(id)
// 刚开的一段：还没有做出来的东西，就只有对话
Object.defineProperty(PD,'new',{enumerable:false,get:()=>{const n=S.nw||{t:'',dir:''};return {t:n.tt||(n.t.length>13?n.t.slice(0,13)+'…':n.t),ask:n.t,i:n.tm?TM[n.tm].i:'message-circle',c:n.tm?TM[n.tm].c:'#dfe9f5',m:'刚刚',n:[],pl:[],f:[],dirs:[],dir:n.dir}}})
const ids=()=>[...(S.nw?['new']:[]),...(S.cr.lv?['cu']:[]),...Object.keys(PD).filter(k=>k!='cu'||!S.cr.lv)]
const begin=(t,o={f:[],s:[],d:''})=>{const c={...S.vs[S.v],u:null};S.nw={t:t.replace(/[<&]/g,''),dir:o.d,o,k:0};S.cvs.new=c;S.ov.new='';if(S.q?.id=='new')S.q=null;S.said.new='';f1in(S.nw)||run1(S.nw)}
const run1=n=>{const c=S.cvs.new;if(tmin(n))return;setTimeout(()=>{if(S.nw!=n||n.k)return;n.k=1;c.u=c.v=='cc'?2:4;draw();if(/放假通知/.test(n.t)&&!S.q)setTimeout(()=>{if(S.nw==n&&S.page=='p-new'&&!S.q&&!S.ov.new){qnew('new','one');draw()}},1900)},1300)}
P['p-new']=()=>{if(!S.nw){begin('撰写春节放假通知，排版后可直接打印')}const n=S.nw,c=S.cvs.new,st0=S.ov.new=='stop',V=VD[c.v];return shell(`${chead(PD.new.t,tmore())}
<div class="a c" style="left:198px;top:64px;width:800px;height:800px"><div class="c g scr" id="log" style="padding:22px 10px 18px 4px;gap:24px;margin-right:-8px">${n.o?.f.length?`<div class="r pls2" style="align-self:flex-end;margin:0 0 -14px">${n.o.f.map(f=>`<span class="pil">${I(FS2[f][1],15)}<span class="nw">${FS2[f][0]}</span></span>`).join('')}</div>`:''}${me(n.t)}${vbot(c.v,n.k?trow('folder-open',!n.dir?'已创建新文件夹':'已查看 '+n.dir)+(n.o?.f.length?trow('file-text',`已读取 ${n.o.f.length} 个文件`):'')+`<div style="line-height:1.7">我会先拆分步骤，再逐步完成。</div>`+(st0?`<div class="r" style="gap:12px"><span class="m3">已停止</span><button class="b" style="height:36px" ${act('run:new')}>继续</button></div>`:S.q?.id=='new'?qexp('new'):'<span class="thk">正在处理</span>'):'<span class="thk">正在思考</span>')}${qrec('new')}${S.q?.id=='new'&&/^(done|skip)$/.test(S.q.st)&&!st0?vbot(c.v,'<span class="thk">正在处理</span>'):''}${S.said.new?me(S.said.new)+vbot(c.v,'<span class="thk">正在思考</span>'):''}</div>${qbx('new',c,()=>box(`向 ${V.n} 发送消息`,c,st0||qxd('new')?'':'stop:new'))}</div>`)}
function aiAct(a){const [v,id,n]=a.split(':'),c=curc()
 if(a=='spdl'){S.spk=1;S.spp=0;draw();setTimeout(spgo,260);return 1}
 if(a=='spx'){S.spk=0;S.dd=null;draw();return 1}
 if(v=='nas'){S.na=+id?'gk':'';if(S.na==S.v)S.v='ds';draw();return 1}
 if(v=='v'){if(id==S.na)return 1;if(id=='ds'&&S.dsn&&!S.dk){S.pop='dskey';S.fo='#dsk';S.dd=null;draw();return 1}S.v=id;S.dn=0;S.dd=null;draw();return 1}
 if(v=='dst'){S.dsn=id==1;S.dk=0;S.miss=id==2?'ds':'ag';S.dsok=0;S.v=id==1?'cx':'ds';S.dn=id==1;draw();return 1}
 if(a=='dskey'){S.pop='dskey';S.fo='#dsk';draw();return 1}
 if(a=='dksave'){const e=document.querySelector('#dsk');if(!e.value.trim()){e.focus();return 1}S.dk=1;S.v='ds';S.dn=0;S.pop='';S.dd=null;draw();toast('API Key 已保存');return 1}
 if(a=='dkoff'){S.dk=0;S.dd=null;if(S.dsn){S.v='cx';S.dn=1}draw();S.back=()=>{S.dk=1;S.v='ds';S.dn=0};toast('已移除|撤销');return 1}
 if(v=='va'){S.dd={...S.dd,s:id};draw();return 1}
 if(v=='vd'){at(ak()).d=id;S.dd=null;draw();return 1}
 if(v=='vk'){const o=at(ak());o.s=o.s.includes(id)?o.s.filter(x=>x!=id):[...o.s,id];S.dd=null;draw();return 1}
 if(a=='afile'){const o=at(ak()),c=curc(),L=vm(c)[4]?[0,2]:[0,1,2];o.f=[...o.f,L[o.f.length%L.length]];S.dd=null;draw();return 1}
 if(v=='xm'){S.at[id].m='';draw();return 1} if(v=='xd'){S.at[id].d='';draw();return 1} if(v=='xf'){S.at[id].f.splice(+n,1);draw();return 1} if(v=='xs'){S.at[id].s=S.at[id].s.filter(x=>x!=n);draw();return 1}
 if(v=='vm'){c.m=+id;c.e=Math.min(c.e,ves(c).length-1);S.dd=null;draw();return 1}
 if(v=='ve'){c.e=+id;draw();return 1} if(v=='vf'){c.f=+id;draw();return 1} if(a=='vu'){c.ul=!c.ul;draw();return 1} if(a=='vplan'){c.pl=!c.pl;draw();return 1}
 if(v=='vp'){const o=c.p;c.p=+id;S.dd=null;draw();if(VD[c.v].p[c.p][2]=='shield-alert'){S.back=()=>c.p=o;toast('已开启完全访问，操作前不再确认|撤销')}return 1}
 if(a=='compact'){const o=c.u;c.u=Math.max(3,Math.round(o/5));S.dd=null;draw();S.back=()=>c.u=o;toast('上下文已压缩|撤销');return 1}
 if(a=='opapp'){S.dd=null;draw();toast('正在打开 Codex 桌面端');return 1}
 if(a=='opcli'){const m=S.page.slice(2);S.dd=null;if(P['c-'+m]){S.vw[m+tbs(m)[0]]=0;to('c-'+m)}else draw();toast('已在命令行中打开');return 1}
 if(v=='res'){S.sg['res-'+id]=+n;draw();return 1}
 if(a=='yesall'){doit('yes');return 1}
 if(a=='start'){const t=S.txt.trim();if(!t)return 1;const k=ak();if(S.at[k]?.pc){delete S.at[k];S.txt='';S.mk='';cunew(t);return 1}begin(t,S.at[k]);delete S.at[k];S.txt='';S.mk='';to('p-new');return 1}}
