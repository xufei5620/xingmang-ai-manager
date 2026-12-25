// 帮助与客服：先查得到答案，再检测这台电脑，最后才找人。找人时该带的信息自动带上
// ---------- 常见问题 ----------
const HC=[['inst','download','安装与更新'],['acc','wallet','账号与充值'],['chat','message-circle','对话与编程'],['pic','brush','画布与图片'],['net','wifi','网络与连接']]
// 编号、分类、标题、搜索词、步骤 [说明, 按钮, 去哪]、本机能不能查出来
const HA=[
['toolfail','inst','AI 工具安装失败','装不上 卡住 报错 下载慢 空间不足 权限',[['确认系统盘剩余空间大于 2 GB。空间不足时，可将工具安装到其他磁盘。','选择安装位置','tools'],['下载速度较慢或中断时，将下载源切换为“国内”后重试。','网络设置','set-net'],['仍无法安装时，运行检测修复，自动补全缺失的运行环境。','检测修复','check']],'disk'],
['avblk','inst','安装文件被安全软件拦截','杀毒 误报 病毒 隔离 拦截 360 火绒',[['打开安全软件的隔离区或拦截记录，找到星芒 AI，选择“恢复”或“允许”。'],['将星芒 AI 的安装目录添加到信任区。'],['返回 AI 智能体，重新安装。','AI 智能体','tools']]],
['toolopen','inst','AI 工具打开后闪退','打不开 没反应 窗口 关闭',[['运行检测修复，检查运行环境与配置文件。','检测修复','check'],['在 AI 智能体中打开该工具的详情，选择“重新安装”。原有配置会保留。','AI 智能体','tools']],'node'],
['update','inst','更新失败或无法重启更新','升级 版本 下载 卡在',[['确认网络正常后，重新下载更新。','版本更新','set-ver'],['仍有任务进行时不会自动重启，请等待任务完成或先暂停任务。','正在运行','runs']]],
['paid','acc','已付款但余额未到账','充值 没到 支付宝 微信 订单',[['付款完成后通常 1 分钟内到账，可在订单发票中查看订单状态。','订单发票','set-bill'],['订单显示“待支付”但已扣款时，请联系客服，订单号会自动附上。','联系客服','@cs:pay']]],
['cost','acc','查看每次使用的费用','扣费 花费 用量 贵 账单 明细',[['用量明细按对话汇总，可展开查看每次请求的模型、输入与输出。','用量明细','set-use']]],
['sub','acc','API 与订阅的区别','套餐 按量 余额 扣费顺序',[['API 按实际用量从余额扣费；订阅按月付费，包含固定额度。','余额充值','set-pay'],['购买订阅后，可设置优先使用哪一种。','订阅套餐','set-sub']]],
['pwd','acc','忘记密码或无法登录','找回 重置 验证码 邮箱',[['在登录页选择“忘记密码”，按邮件中的重置链接设置新密码。'],['未收到邮件时，请确认填写的是注册邮箱，并检查垃圾邮件。']]],
['key','chat','提示 API Key 无效','密钥 失效 401 认证 登录',[['运行检测修复，将自动重新配置受影响的工具。','检测修复','check'],['使用官方账号的工具需要在该工具内重新登录。','AI 智能体','tools']],'key'],
['slow','chat','AI 响应慢或长时间无响应','卡 慢 超时 服务繁忙',[['高峰期部分模型响应较慢，可更换模型，或降低思考强度。'],['切换线路后，重新打开正在使用的工具。','网络设置','set-net']]],
['native','chat','在原生应用中继续星芒的对话','codex claude 桌面端 命令行 历史 记录',[['从星芒发起的对话会同步写入该工具自己的历史记录，可在对应的命令行或桌面应用中继续。','历史对话','project']]],
['full','chat','上下文已满','圆圈 忘记 对话过长 压缩',[['输入框右侧的圆圈表示已使用的上下文。接近用满时，建议新建对话，并选择携带摘要。','新建对话','home']]],
['imgfail','pic','图片生成失败','画图 没扣费 审核 违规',[['生成失败不扣费，可直接重试。','生成图片','gen'],['提示内容未通过审核时，请修改描述后重新生成。']]],
['imgsave','pic','生成的图片保存位置','下载 文件夹 找不到',[['所有作品均保存在“我的素材”，下载的图片位于“图片”文件夹。','我的素材','asset']]],
['offline','net','无法连接网络','断网 连不上 代理 证书 vpn',[['运行检测修复，检查网络、代理与证书。','检测修复','check'],['在公司网络中使用时，可能需要添加企业网络证书。','网络设置','set-net']],'proxy'],
['proxy','net','使用代理软件后无法连接','vpn 梯子 加速器 clash',[['关闭代理软件后，系统可能仍保留代理设置，检测修复可以清除。','检测修复','check']],'proxy']]
Object.assign(S,{hp:{q:'',c:'',a:'toolfail',ok:{}},ck:{st:'done',n:0,fx:{},op:0,busy:''},cs0:{t:0,d:'',img:0,rp:1,pv:0,cp:0},lg0:{l:0,s:'',q:'',o:-1,d:1},svc:''})
const hpt=a=>(a[2]+' '+a[3]+' '+HC.find(c=>c[0]==a[1])[2]).toLowerCase()
// 随口说的一句也要找得到：先按整个词找，找不到再两个字两个字地比，留下最像的几条
const hpf=()=>{const q=S.hp.q.trim().toLowerCase(),w=q.split(/\s+/).filter(Boolean),L=HA.filter(a=>(!S.hp.c||q||a[1]==S.hp.c)&&w.every(x=>hpt(a).includes(x)));if(!q||L.length)return L;const g=w.flatMap(x=>/^[a-z0-9]+$/.test(x)?[x]:[...Array(Math.max(1,x.length-1)).keys()].map(i=>x.slice(i,i+2))),R=HA.map(a=>[a,g.filter(x=>hpt(a).includes(x)).length]).filter(x=>x[1]),m=Math.max(0,...R.map(x=>x[1]));return R.filter(x=>x[1]>=Math.max(1,m*.6)).sort((a,b)=>b[1]-a[1]).map(x=>x[0])}
// 查问题时，先看这台电脑上是不是正有这个毛病
const hpl=q=>{const p=CKI.filter(c=>ckb(c)&&(!q||c[6].split(' ').some(k=>q.toLowerCase().includes(k)||k.includes(q.toLowerCase()))));return p[0]}
const hres=()=>{const q=S.hp.q.trim(),L=hpf(),p=q&&hpl(q);return `${p?`<div class="card r hlive" role="status"><span class="hli">${I('scan-search',21)}</span><span class="g"><small>本机检测</small><b>${p[2]}</b></span>${S.ck.busy==p[0]?st('run','正在修复'):`<button class="b p" ${act('ckf:'+p[0])}>立即修复</button>`}</div>`:''}
<div class="r" style="height:36px;margin:${p?22:0}px 0 10px"><h2 style="font-size:18px">${q?`相关问题`:'常见问题'}</h2><span class="g"></span>${q?'':`<span class="seg">${[['','全部'],...HC.map(c=>[c[0],c[2]])].map(([k,t])=>`<button class="${S.hp.c==k?'on':''}" ${act('hc:'+k)}>${t}</button>`).join('')}</span>`}</div>
${L.length?`<div class="hqs">${L.map(a=>`<button class="card r hq" ${act('ha:'+a[0])}><span class="hqi">${I(HC.find(c=>c[0]==a[1])[1],18)}</span><b class="g nw">${a[2]}</b>${I('chevron-right',16,'color:var(--ink3)')}</button>`).join('')}</div>`:`<div class="card c" style="height:250px;align-items:center;justify-content:center;gap:5px"><img src="img/bird_empty.png" height="104" alt=""><b style="font-size:16px;margin-top:8px">没有找到相关问题</b><button class="b" style="margin-top:12px" ${act('cs:q')}>${I('headset',16)}联系客服</button></div>`}`}
// 服务状态：读更新目录里那份状态文件
const SVC=[['对话','ok'],['图片生成','ok'],['视频生成','ok'],['充值','ok']]
const svl=()=>SVC.map(([t])=>[t,S.svc=='img'&&t=='图片生成'?'slow':S.svc=='mnt'?'off':'ok'])
P.help=()=>{const L=ckl(),n=L.length,sv=svl(),b=sv.some(x=>x[1]!='ok');return shell(`<div class="hs scr" id="hs">${HERO('bg_2','left:0;right:0;top:0;height:300px;background-image:linear-gradient(#0a2c6533,#0a2c6500 60%),url(img/bg_2.jpg);background-size:auto,1300px auto;background-position:0 0,50% 32%','#000 46%,#0000 90%')}
<div class="a" style="left:16px;top:15px;z-index:8">${bkb('gl')}</div><h1 class="a h1x w" style="left:0;right:0;top:40px;font-size:36px">帮助与客服</h1>
<label class="a r fo tls" style="left:278px;top:108px;width:640px;height:60px;gap:13px;padding:0 10px 0 20px">${I('search',20,'color:var(--ink3)')}<input id="hpq" class="g" style="font-size:16px;color:var(--ink)" placeholder="描述遇到的问题" value="${qe(S.hp.q)}">${S.hp.q?`<button class="ib" title="清空" ${act('hqx')}>${I('x',17)}</button>`:''}</label>
<div style="position:relative;padding:204px 24px 30px"><div class="hgr">
<div class="card hcd"><div class="r"><span class="hci">${I('scan-search',22)}</span><b class="g">检测修复</b></div><p class="${n?'you':'ok'}">${n?`${n} 项需要处理`:'未发现问题'}</p><button class="b p" ${act('ckgo')}>${n?'查看并修复':'重新检测'}</button></div>
<div class="card hcd"><div class="r"><span class="hci">${I('server',21)}</span><b class="g">服务状态</b></div><div class="hsv">${sv.map(([t,k])=>`<span><i class="${k}"></i>${t}${k=='slow'?'<em>响应较慢</em>':k=='off'?'<em>维护中</em>':''}</span>`).join('')}</div>${b?`<span class="m3 s">更新于 20:05</span>`:'<span class="m3 s">全部正常</span>'}</div>
<div class="card hcd hcw"><div class="g c"><div class="r"><span class="hci">${I('headset',21)}</span><b class="g">联系客服</b></div><span class="g"></span><div class="r" style="gap:8px"><button class="b" ${act('cs')}>提交问题</button><button class="b q" ${act('ext')}>在浏览器中打开${I('arrow-up-right',15)}</button></div></div><div class="hqr"><img src="img/cs_qr.svg" width="104" height="104" alt="客服二维码"><span>微信扫码</span></div></div></div>
<div id="hres" style="margin-top:26px">${hres()}</div>
<div class="r" style="gap:4px;margin-top:22px;justify-content:center">${[['运行日志','log'],['用户协议','@law:0'],['隐私政策','@law:1'],['更新内容','@vers']].map(([t,a],i)=>`${i?'<i class="vl"></i>':''}<button class="b q" ${hgo(a)}>${t}</button>`).join('')}</div></div></div>`)}
const hgo=a=>a[0]=='@'?act(a.slice(1)):go(a)
// 一篇：左边同类问题，右边步骤，每一步能直接点过去
P['help-a']=()=>{const a=HA.find(x=>x[0]==S.hp.a)||HA[0],c=HC.find(x=>x[0]==a[1]),p=a[5]&&CKI.find(x=>x[0]==a[5]),bad=p&&ckb(p);return shell(`${hback()}<div class="a scr hal"><div class="gl" style="padding-top:4px">${c[2]}</div>${HA.filter(x=>x[1]==a[1]).map(x=>`<button class="n ${x==a?'on':''}" ${act('ha:'+x[0])}><span class="nw">${x[2]}</span></button>`).join('')}</div>
<div class="a scr hab"><div style="max-width:660px"><h1 style="font-size:28px">${a[2]}</h1>${bad?`<div class="card r hlive" style="margin-top:22px"><span class="hli">${I('scan-search',21)}</span><span class="g"><small>本机检测</small><b>${p[2]}</b></span>${S.ck.busy==p[0]?st('run','正在修复'):`<button class="b p" ${act('ckf:'+p[0])}>立即修复</button>`}</div>`:p&&S.ck.fx[p[0]]?`<div class="card r hlive okk" style="margin-top:22px"><span class="hli">${I('circle-check',21)}</span><b class="g">${p[7]}</b></div>`:''}
<ol class="hst">${a[4].map(([d,b,g],i)=>`<li><i>${i+1}</i><div><p>${d}</p>${b?`<button class="b" ${hgo(g)}>${b}</button>`:''}</div></li>`).join('')}</ol>
<div class="r hfb">${S.hp.ok[a[0]]?`<span class="ok r" style="gap:8px">${I('circle-check',18)}感谢反馈</span>`:`<span class="g">是否已解决？</span><button class="b" ${act('hok')}>已解决</button><button class="b" ${act('cs:'+a[0])}>未解决，联系客服</button>`}</div></div></div>`)}
const hback=(t,b='')=>`<div class="a r" style="left:12px;right:150px;top:12px;height:44px;gap:10px">${bkb()}${t?`<i class="vl" style="margin:0 4px 0 -4px"></i><h1 class="nw">${t}</h1><span class="g"></span>`+b:''}</div>`

// ---------- 检测修复 ----------
// 编号、组、毛病的说法、名字、好的时候写什么、怎么修、搜索词、修好以后的说法
const CKI=[
['proxy','网络','系统代理指向未运行的程序','系统代理','未启用','清除失效的代理设置','代理 连不上 断网 网络 vpn 连接 慢','已清除失效的代理设置'],
['key','AI 工具','Codex 的 API Key 已失效','Codex 配置','API Key 有效','重新获取 API Key 并更新配置','codex 密钥 key 无效 登录 401 api','Codex 已重新配置'],
['disk','系统','','磁盘空间','剩余 126 GB','','安装 空间'],
['os','系统','','操作系统','Windows 11'],['dir','系统','','数据文件夹','可正常读写'],
['node','运行环境','','Node.js','24.4.1'],['npm','运行环境','','npm','11.6.0'],['git','运行环境','','Git','2.52.0'],
['svc','网络','','星芒服务','线路 2，延迟 86 ms'],['dns','网络','','域名解析','正常'],['cert','网络','','安全证书','正常'],
['ds','AI 工具','','DeepSeek Harness','API Key 有效'],['cc','AI 工具','','Claude Code','API Key 有效'],['gk','AI 工具','','Grok','API Key 有效'],['cxd','AI 工具','','Codex 桌面端','可正常打开'],
['py','可选','','Python','未安装','','python'],['ag','可选','','Antigravity','未安装','','antigravity']]
const ckb=c=>!!c[2]&&!S.ck.fx[c[0]],ckl=()=>CKI.filter(ckb)
const ckn=CKI.length
P.check=()=>{const o=S.ck,run=o.st=='run',L=ckl(),n=run?o.n:ckn,fd=run?CKI.slice(0,n).filter(ckb):L,done=CKI.filter(c=>c[2]&&o.fx[c[0]]),opt=CKI.filter(c=>c[1]=='可选'),okc=CKI.filter(c=>c[1]!='可选'&&!c[2]);return shell(`${hback('检测修复')}
<div class="a scr" style="left:0;right:0;top:64px;bottom:0;padding:10px 0 40px"><div style="width:760px;margin:0 auto">
<div class="card ckh ${run?'go':L.length?'bad':'good'}"><div class="ckp">${run?`<span class="ckf" style="left:${(n/ckn*100).toFixed(1)}%">${yz('crane','fly',.52)}</span>`:yz(L.length?'crane':'crane',L.length?'hold':'rest',.72)}</div><div class="g"><h1 style="font-size:24px">${run?`正在检测${CKI[Math.min(n,ckn-1)][3].match(/^[A-Z]/)?' ':''}${CKI[Math.min(n,ckn-1)][3]}`:L.length?`${L.length} 项需要处理`:'未发现问题'}</h1><p class="m">${run?`${n} / ${ckn}`:`共检测 ${ckn} 项，刚刚`}</p></div>${run?`<button class="b" ${act('ckstop')}>停止</button>`:L.length?`<button class="b" ${act('ckgo')}>重新检测</button><button class="b p" ${o.busy?'disabled':act('ckall')}>全部修复</button>`:`<button class="b" ${act('ckgo')}>重新检测</button>`}${run?`<i class="ckbar"><u style="width:${n/ckn*100}%"></u></i>`:''}</div>
${fd.length?`${hd('需要处理')}<div class="card">${fd.map(c=>`<div class="row" style="min-height:74px"><span class="you" style="display:grid">${I('circle-alert',21)}</span><div class="g"><b style="font-weight:600">${c[2]}</b><div class="m3 s">${c[5]}</div></div>${o.busy==c[0]?st('run','正在修复'):run?'':`<button class="b" ${o.busy?'disabled':act('ckf:'+c[0])}>修复</button>`}</div>`).join('')}</div>`:''}
${run?'':`${done.length?`${hd('已修复')}<div class="card">${done.map(c=>`<div class="row"><span class="ok" style="display:grid">${I('circle-check',20)}</span><span class="g" style="font-weight:500">${c[7]}</span><button class="b q" ${act('cku:'+c[0])}>撤销</button></div>`).join('')}</div>`:''}
${hd('可选')}<div class="card">${opt.map(c=>{const p=c[0]=='py'?o.py:tsf('ag')=='ok'?100:S.ins.ag?S.ins.ag.p:null;return `<div class="row"><span class="${p==100?'ok':'m3'}" style="display:grid">${I(p==100?'circle-check':'circle',20)}</span><span class="g" style="font-weight:500">${c[3]}</span>${p==100?'<span class="m3 s">已安装</span>':p!=null?`${pbar(p,'width:120px')}<span class="num run">${p}%</span>`:`<span class="m3 s">${c[4]}</span><button class="b" ${c[0]=='ag'?act('tl:ag'):act('pyin')}>安装</button>`}</div>`}).join('')}</div>
<button class="card r ckm" aria-expanded="${!!o.op}" ${act('ckop')}><span class="ok" style="display:grid">${I('circle-check',20)}</span><b class="g">${okc.length} 项正常</b>${I('chevron-down',18,`color:var(--ink3);transition:.18s;transform:rotate(${o.op?180:0}deg)`)}</button>${o.op?`<div class="card" style="margin-top:10px">${okc.map(c=>`<div class="row" style="min-height:48px"><span class="g" style="font-weight:500">${c[3]}</span><span class="m3 s">${c[4]}</span></div>`).join('')}</div>`:''}
<div class="r" style="justify-content:center;gap:4px;margin-top:20px"><button class="b q" ${go('log')}>运行日志</button><i class="vl"></i><button class="b q" ${act('cs:check')}>联系客服</button></div>`}</div></div>`)}
let ckt=0
function ckrun(){clearTimeout(ckt);S.ck.st='run';S.ck.n=0;S.ck.op=0;const f=()=>{if(S.ck.st!='run')return;S.ck.n++;if(S.ck.n>=ckn){S.ck.st='done';if(S.page=='check')draw();return}if(S.page=='check')draw();ckt=setTimeout(f,150)};ckt=setTimeout(f,260)}
function ckfix(L){const [k,...r]=L;if(!k)return;S.ck.busy=k;draw();setTimeout(()=>{S.ck.fx[k]=1;S.ck.busy='';draw();if(r.length)ckfix(r);else toast(ckl().length?CKI.find(c=>c[0]==k)[7]:'已全部修复')},900)}

// ---------- 联系客服 ----------
const CST=['问题反馈','充值与账单','功能建议']
// 从哪里点的，就先写上是哪件事
const csl=()=>`星芒 AI 1.0.${S.upd?0:1}，Windows 11，账号 ${esc(S.mi.u)}`
const CSW={pay:[1,'已付款，余额未到账'],check:[0,'检测修复后仍有问题'],crash:[0,'页面加载失败'],up:[0,'更新失败'],q:[0,'']}
O.cs=()=>{const o=S.cs0,ln=S.page=='login';return `<div class="dim" style="z-index:45" data-close></div><div class="a mod csm" role="dialog" aria-label="联系客服"><button class="mx" title="关闭 Esc" aria-label="关闭" data-close>${I('x',19)}</button><div class="csl"><h2>联系客服</h2>${o.cp?`<div class="c csd"><span class="csk">${I('check',30)}</span><b>问题描述已复制</b><p class="m">在客服对话中粘贴发送${o.rp?'，诊断报告已包含在内':''}</p><div class="r" style="gap:8px"><button class="b" ${act('csb')}>返回修改</button><button class="b p" ${act('ext')}>打开客服对话${I('arrow-up-right',15)}</button></div></div>`:`<div class="seg" style="align-self:flex-start;margin-bottom:14px">${CST.map((t,i)=>`<button class="${i==o.t?'on':''}" ${act('cst:'+i)}>${t}</button>`).join('')}</div>
<div class="fo cstx ${o.er?'bad':''}"><textarea id="csd" aria-label="问题描述" placeholder="${['操作步骤与出现的问题','订单号、付款时间与金额','希望增加或改进的功能'][o.t]}">${qe(o.d)}</textarea><div class="r" style="gap:8px;padding:0 10px 10px">${o.img?`<span class="csi im" style="background-image:url(img/ap_code.jpg)"><button title="移除" aria-label="移除截图" ${act('csi')}>${I('x',12)}</button></span>`:''}<button class="b q" ${act('csi')} ${o.img?'disabled':''}>${I('camera',16)}截取当前页面</button></div></div>${o.er?`<div class="serr err" style="margin:6px 0 0 2px" role="alert">请输入问题描述</div>`:''}
<div class="r csr"><span class="g"><b>附带诊断报告</b><small>已去除 API Key 和个人路径</small></span><button class="b q" ${act('csv')} aria-expanded="${!!o.pv}">${o.pv?'收起':'预览'}</button><button class="sw ${o.rp?'on':''}" aria-label="附带诊断报告" ${act('csp')}></button></div>${o.pv?`<div class="cspv mono scr">${[csl(),'线路 2，延迟 86 ms',...ckl().map(c=>'需要处理：'+c[2]),'Codex 1.42.0，Claude Code 2.9.1，DeepSeek Harness 0.8.2','最近错误：19:26 连接超时，竞品价格表'].join('<br>')}</div>`:''}<span class="g"></span><button class="b p" style="height:44px;font-size:15px" ${act('csgo')}>复制并联系客服</button>`}</div>
<div class="csq"><img src="img/cs_qr.svg" width="168" height="168" alt="客服二维码"><b>微信扫码联系客服</b>${ln?'':`<div class="csa"><span>星芒 AI 1.0.${S.upd?0:1}，Windows 11<br>账号 ${esc(S.mi.u)}</span><button class="ib" title="复制" aria-label="复制账号信息" ${act('copyt')}>${I('copy',16)}</button></div>`}</div></div>`}

// ---------- 运行日志 ----------
const LS=['AI 工具','对话','网络','账号','安装与更新']
const LG0=[['19:46','i',1,'陶艺课预约：等待确认，请求安装短信组件'],['19:41','i',1,'每日销售报表：开始第 3 步'],['19:26','e',2,'竞品价格表：连接超时，已重试 3 次','请求编号 20261223192604k3m9ax2p\n线路 2，等待 30 秒后无响应\n已保存进度，可从第 2 步继续'],['19:26','w',2,'线路 2 响应超时，已切换至线路 1'],['19:25','w',2,'连接超时，正在重试'],['19:02','i',3,'余额已更新'],['18:42','i',1,'香水新品：图片生成完成，4 张'],['18:20','i',1,'订单表格：任务已完成'],['18:06','e',0,'Codex：API Key 验证失败','返回状态 401\n配置文件 %USERPROFILE%\\.codex\\auth.json\n可通过检测修复重新配置'],['18:05','i',0,'工具配置已备份'],['18:05','i',4,'Codex 有新版本 1.43.0'],['18:04','i',4,'发现新版本 1.0.1'],['18:04','w',2,'系统代理指向未运行的程序'],['18:04','i',2,'已连接至线路 2，延迟 86 ms'],['18:04','i',3,'登录成功'],['18:04','i',4,'星芒 AI 1.0.0 已启动']]
const LV={e:['错误','err','circle-x'],w:['警告','you','triangle-alert'],i:['信息','m3','info']}
const lgl=()=>{const o=S.lg0,q=o.q.toLowerCase();return LG0.map((x,i)=>[x,i]).filter(([x])=>(!o.l||x[1]=='_ewi'[o.l])&&(o.s===''||x[2]==o.s)&&(!q||x[3].toLowerCase().includes(q)))}
const lgb=()=>{const L=lgl(),o=S.lg0;return L.length?L.map(([x,i])=>{const v=LV[x[1]],op=o.o==i;return `<div class="lgw ${op?'op':''}"><${x[4]?'button':'div'} class="r lgh" ${x[4]?act('lgo:'+i):''} ${x[4]?`aria-expanded="${op}"`:''}><time>${x[0]}</time><span class="${v[1]}" style="display:grid" title="${v[0]}">${I(v[2],17)}</span><em>${LS[x[2]]}</em><span class="g nw">${x[3]}</span>${x[4]?I('chevron-down',16,`color:var(--ink3);transform:rotate(${op?180:0}deg);transition:.16s`):''}</${x[4]?'button':'div'}>${op?`<div class="lgd"><pre class="mono">${x[4]}</pre><button class="b" ${act('copyt')}>${I('copy',15)}复制</button></div>`:''}</div>`}).join(''):`<div class="c" style="height:380px;align-items:center;justify-content:center;gap:6px"><img src="img/bird_empty.png" height="130" alt=""><b style="font-size:16px;margin-top:8px">没有符合条件的日志</b></div>`}
P.log=()=>shell(`${hback('运行日志',`<label class="r fo" style="width:220px;height:36px;border-radius:10px;background:var(--card);box-shadow:0 0 0 1px var(--line2);padding:0 12px;gap:9px;color:var(--ink3)">${I('search',17)}<input id="lgq" class="g" style="width:100%;color:var(--ink)" placeholder="搜索日志" value="${qe(S.lg0.q)}"></label><button class="b" ${act('log')}>${I('folder-open',16)}打开文件夹</button><button class="b" ${act('lgx')}>${I('download',16)}导出</button>`)}
<div class="a r" style="left:24px;right:24px;top:72px;gap:10px"><span class="seg">${['全部','错误','警告','信息'].map((t,i)=>`<button class="${S.lg0.l==i?'on':''}" ${act('lgl:'+i)}>${t}</button>`).join('')}</span>${dd('lgs',S.lg0.s===''?'全部来源':LS[S.lg0.s])}</div>
<div class="a card scr" id="lgb" style="left:24px;right:24px;top:124px;bottom:24px">${lgb()}</div>`)
VW.lgs=190;VT.lgs='';VX.lgs=()=>['',...LS.keys()].map(k=>`<button class="mr" role="menuitemradio" aria-checked="${S.lg0.s===k}" ${act('lgs:'+k)}><span class="g" style="text-align:left">${k===''?'全部来源':LS[k]}</span>${S.lg0.s===k?I('check',16,'color:var(--blue)'):''}</button>`).join('')
function helpAct(a){const [v,k,n]=a.split(':'),D=()=>{draw();return 1}
 if(v=='cs'){const o=S.cs0,w=CSW[k]||(k&&HA.find(x=>x[0]==k)&&[k=='paid'||k=='cost'||k=='sub'?1:0,HA.find(x=>x[0]==k)[2]]);if(k!=='keep')Object.assign(o,{t:w?w[0]:0,d:w?(k=='q'?S.hp.q:w[1]):'',img:0,rp:1,pv:0,cp:0,er:0,dirt:0});S.pop='cs';S.fo='#csd';return D()}
 const o=S.cs0;if(v=='cst'){o.t=+k;return D()} if(v=='csi'){o.img=!o.img;return D()} if(v=='csp'){o.rp=!o.rp;return D()} if(v=='csv'){o.pv=!o.pv;return D()}
 if(v=='csgo'){if(!o.d.trim()){o.er=1;S.fo='#csd';return D()}o.er=0;o.cp=1;return D()} if(v=='csb'){o.cp=0;S.fo='#csd';return D()}
 if(a=='help'){to('help');return 1} if(v=='hc'){S.hp.c=k||'';return D()} if(v=='hqx'){S.hp.q='';S.fo='#hpq';return D()} if(v=='ha'){S.hp.a=k;if(S.page=='help-a')return D();to('help-a');return 1} if(v=='hok'){S.hp.ok[S.hp.a]=1;return D()}
 const c=S.ck;if(v=='ckgo'){const L=ckl().length;if(S.page=='help'&&L){to('check');return 1}ckrun();if(S.page!='check'||S.set)to('check');else draw();return 1} if(v=='ckstop'){clearTimeout(ckt);c.st='done';return D()} if(v=='ckf'){ckfix([k]);return 1} if(v=='ckall'){ckfix(ckl().map(x=>x[0]));return 1} if(v=='cku'){delete c.fx[k];return D()} if(v=='ckop'){c.op=!c.op;return D()}
 if(v=='lgl'){S.lg0.l=+k;S.lg0.o=-1;return D()} if(v=='lgs'){S.lg0.s=k===''?'':+k;S.dd=null;return D()} if(v=='lgo'){S.lg0.o=S.lg0.o==k?-1:+k;return D()} if(v=='lgx'){toast(`已导出 ${lgl().length} 条日志到“下载”文件夹|打开`);return 1}
 if(v=='svc'){S.svc=k||'';return D()}
 return 0}
function helpIn(e){const i=e.target.id;if(i=='hpq'){const h=!!S.hp.q;S.hp.q=e.target.value;if(h!=!!S.hp.q){S.fo='#hpq';draw()}else $('#hres').innerHTML=hres().replace(/“([^”<"]*)”/g,'<span class="cq">“$1”</span>')}if(i=='csd'){S.cs0.d=e.target.value;S.cs0.dirt=1;if(S.cs0.er){S.cs0.er=0;S.fo='#csd';draw()}}if(i=='lgq'){S.lg0.q=e.target.value.trim();$('#lgb').innerHTML=lgb()}}
