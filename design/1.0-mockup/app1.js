// 共用小件
const I=(n,s=19,x='')=>(ICONS[n]||(console.warn('缺图标',n),'')).replace('<svg',`<svg width="${s}" height="${s}" style="${x}"`)
const LG={cc:'claudecode-color',cl:'claude-color',cx:'openai',gk:'grok',ag:'antigravity-color',ds:'deepseek-color',wb:'workbuddy-color',oa:'openai',gg:'google-color',gm:'gemini-color',jm:'jimeng-color',mm:'minimax-color'}
const NM={cc:'Claude Code',cx:'Codex',gk:'Grok',ag:'Antigravity',ds:'DeepSeek'}
const lo=(k,s=20)=>`<img src="br/${LG[k]}.svg" width="${s}" height="${s}" alt="">`
const lg=(k,z=36,f=.55)=>`<span class="lg" style="width:${z}px;height:${z}px">${lo(k,z*f)}</span>`
const stack=(a,z=26)=>`<span class="r">${a.map((k,i)=>`<span class="lg" style="width:${z}px;height:${z}px;${i?'margin-left:-6px':''}">${lo(k,z*.58)}</span>`).join('')}</span>`
const SI={ok:'circle-check',run:'loader-circle',you:'hand',err:'triangle-alert',wait:'clock-3',pass:'check',off:'circle-minus'}
const st=(k,t)=>`<span class="st ${k=='qst'?'you':k}">${k=='run'?`<span class="spin">${I(SI[k],16)}</span>`:I(t=='待回答'?'message-circle-question-mark':SI[k],16)}${t}</span>`
const go=p=>`data-go="${p}"`, act=p=>`data-act="${p}"`
const sid=(a,id)=>id||a.join('|').replace(/<[^>]*>/g,'')
const seg=(a,on=0,id='')=>{const k=sid(a,id);on=S.sg[k]??on;return `<span class="seg" data-seg="${k}">${a.map((t,n)=>`<button class="${n==on?'on':''}">${t}</button>`).join('')}</span>`}
const seg2=(a,on)=>`<span class="seg">${a.map(([t,p,i])=>`<button class="${p==on?'on':''}" ${go(p)}>${I(i,16)}${t}</button>`).join('')}</span>`
const sw=on=>`<button class="sw ${on?'on':''}" data-sw aria-label="开关"></button>`
const S={theme:'light',ann:false,pop:'',upd:true,read:false,asked:false,txt:'',set:'',toast:null,q:'',page:'home',sg:{},pk:{},tg:{},ov:{},ag:{},said:{},fi:{},seen:{},tb:{},pf:{},wd:{},rs:{},rf:{},big:{},hs:{},hz:[],mg:[],pa:{},ct:{},hid:{},nr:{},px:{},tyo:{},hot:'',fl:{},fx:{},sep:{},nsep:0,cc:0,cs:{},gx:{},rc:['tao','sale','shop'],all:0,fq:'',dd:null}
// 左侧栏
const unr=()=>S.read||S.fresh?0:(S.asked?0:1)+(sta('price').k=='err'?1:0)+(fpfix()?1:0)
const bub=()=>!unr()?'':'<i style="position:absolute;right:1px;top:1px;min-width:16px;height:16px;border-radius:9px;background:#cf3f33;color:#fff;font-style:normal;font-size:12px;font-weight:600;display:grid;place-items:center">'+unr()+'</i>'
// 读不到余额时显示“—”，不当成 0，也不拦发送
const nobal=()=>S.gs=='nob'||S.gs=='balr',baltx=()=>nobal()?'—':'¥'+balv(),ballo=()=>!nobal()&&balv()<1
const acct=rl=>`<div class="r wal ${ballo()&&!S.fresh?'low':''}" ${rl?`role="button" tabindex="0" data-tip="${S.gs=='balr'?'正在读取余额':nobal()?'余额读取失败':'余额 ¥'+balv()+'，去充值'}" ${go('set-pay')}`:''}><span style="color:var(--blue)">${I('wallet',19)}</span><b class="g ${ballo()&&!S.fresh?'err':''}" style="font-size:16px">${baltx()}${ballo()&&!S.fresh?'<small>余额不足</small>':''}</b>${S.gs=='balr'?`<span class="spin" role="status" title="正在读取余额" aria-label="正在读取余额" style="color:var(--ink3);padding:0 6px">${I('loader-circle',16)}</span>`:nobal()?`<button class="ib" style="margin-right:-4px" title="余额读取失败，重新读取" aria-label="余额读取失败，重新读取" ${act('balr')}>${I('refresh-cw',16)}</button>`:''}<button class="b ${ballo()?'p':''}" style="height:32px;padding:0 11px;font-size:14px" ${go('set-pay')}>${I('plus',15)}充值</button></div>
<div class="r acr"><button class="n g acn" style="${S.pop=='menu'?'background:var(--card)':''}" data-tip="${esc(S.mi.n)} 的账号" ${act('menu')}>${uav(36)}<b class="g nw" style="font-size:15px">${esc(S.mi.n)}</b></button>${fwh('bell')?'':`<button class="ib" ${rl?'data-tip="消息"':'title="消息"'} style="width:36px;height:38px;${S.pop=='bell'?'background:var(--card)':''}" ${act('bell')}>${I('bell',19)}${bub()}</button>`}</div>`
const nav=(p,i,t,on,x='')=>`<button class="n ${on==p?'on':''}" data-tip="${t}" ${go(p)}>${I(i)}<span class="nw">${t}</span><span class="g"></span>${x}</button>`
const brand=()=>`<div class="r br"><button class="brb" title="首页" data-tip="首页" ${act('brand')}><img src="br/symbol-${S.theme=='dark'?'dark':'standard'}.svg" height="42" alt=""><img src="br/wordmark-${S.theme=='dark'?'white':'navy'}.svg" height="32" alt="星芒 AI" style="margin-left:-1px"></button><span class="g"></span><button class="ib" title="搜索 Ctrl K" ${act('search')}>${I('search',18)}</button></div>`
// 应用：每个都有自己的界面。进到里面，左侧栏收成一条图标，左上角一直写着返回到哪里
const GCN='AI 群聊'
const AP={cod:{p:'c-tao',t:'智能编程',i:'terminal',g:'linear-gradient(150deg,#3f6fb0,#142c52)'},cv:{p:'b-0',t:'无限画布',i:'brush',g:'linear-gradient(150deg,#ffbd85,#e4653f)'},gc:{p:'gc',t:GCN,i:'messages-square',g:'linear-gradient(150deg,#58bfa6,#1c7768)'},bt:{p:'bots',t:'Bot',i:'bird',g:'linear-gradient(150deg,#f7c04a,#c9770c)'},ml:{p:'mail',t:'邮件汇报',i:'mail-open',g:'linear-gradient(150deg,#86bdf0,#2f6fce)'},ph:{p:'phone',t:'手机遥控',i:'smartphone',g:'linear-gradient(150deg,#b6a0ee,#6a50bd)'}}
// 自己做的东西也能当应用：键是 my-加项目名
const apd=k=>AP[k]||(id=>PD[id]&&{p:k,t:PD[id].t,i:PD[id].i,g:PD[id].c,my:id})(k.slice(3))
Object.assign(S,{ap:['cod','cv','bt','gc','ml'],my:['book'],apl:{},fr:null,ps:[],sd:0})
const NAV=[['apps','layout-grid','应用中心'],['inspo','lightbulb','灵感广场'],['auto','calendar-clock','自动任务'],['skill','puzzle','技能插件']]
const tileI=(k,z=30)=>{const a=apd(k);return `<span class="apt ${a.my?'my':''}" style="width:${z}px;height:${z}px;border-radius:${z*.3}px;background:${a.g}">${I(a.i,z*.55)}</span>`}
// 打开没加到左侧的应用时，它也临时排在最后，离开就走
const apl=()=>{const c=apk(S.page);return c&&!S.ap.includes(c)?[...S.ap,c]:S.ap}
const appn=(k,on)=>`<button class="n ap ${on==k?'on':''}" data-k="ap-${k}" data-tip="${apd(k).t}" ${act('apo:'+k)}>${tileI(k)}<span class="nw">${apd(k).t}</span>${wcb(k)&&`<span class="g"></span>${wcb(k)}`}</button>`
// 先开放的几项：没做好的入口不显示，一项应用都没有时“我的应用”这行字也不显示
S.fw=null
const fwh=k=>!!S.fw&&!S.fw.includes(k)
const HV='home'
const side=on=>{const rl=!!apk(S.page);return `<div class="side ${rl?'rl':''}" data-k="side">${brand()}<button class="n ${/^home/.test(on)?'on':''}" data-tip="首页" ${go(HV)}>${I('house')}<span class="nw">首页</span></button>${nav('project','history','历史对话',on,wcb('project'))}${NAV.filter(x=>!S.fw||S.fw.includes(x[0])).map(([p,i,t])=>nav(p,i,t,on,wcb(p))).join('')}${S.fw?NO:'<div class="gl apg"><span>我的应用</span></div>'}<div class="apx scr" data-k="apx" data-kd="1">${S.fw?'':apl().map(k=>appn(k,on)).join('')}</div>
<span class="g"></span>${gsc()}${S.fw&&!S.fw.includes('tools')?'':`<button class="n qt ${on=='tools'?'on':''} ${S.upg&&S.page=='home'?'hl':''}" data-tip="AI 智能体" ${go('tools')}>${I('bot',18)}<span class="nw">AI 智能体</span><span class="g"></span>${f1sd()}</button>`}${acct(rl)}</div>`}
const win=()=>`<div class="win">${[['minus',15],['square',11.5],['x',16]].map(([i,z])=>`<button tabindex="-1" aria-label="${{minus:'最小化',square:'最大化',x:'关闭'}[i]}" title="${{minus:'最小化',square:'最大化',x:'关闭'}[i]}" ${i=='x'?act('quit'):i=='minus'?act('qmin'):''}>${I(i,z)}</button>`).join('')}</div>`
// 主面板不动，只换里面的内容
const CVP=/^(b-|gen|video|asset|prompt|tpl|edit|kit|up$)/,CDP=/^(c-|code$|runs$|tasks$|pr$|remote$)/
const apk=p=>CVP.test(p)?'cv':CDP.test(p)?'cod':p=='gc'?'gc':/^mail/.test(p)?'ml':/^bo?t(s$|-)/.test(p)?'bt':p=='phone'?'ph':/^my-/.test(p)?p:''
const onOf=p=>apk(p)||(p.startsWith('p-')?'project':p)
// 一页叫什么，给“返回到哪里”用
const pgn=p=>apk(p)?apd(apk(p)).t:/^home/.test(p)?'首页':p=='p-cu'||p=='deskcu'?'录入订单':NAV.find(x=>x[0]==p)?.[2]||{tools:'AI 智能体',project:'历史对话',help:'帮助与客服','help-a':'帮助与客服',check:'检测修复',log:'运行日志',msgs:'消息中心',invite:'邀请好友'}[p]||(p.startsWith('p-')&&PD[p.slice(2)]?.t)||(p=='p-new'?'新对话':'应用中心')
// 返回按钮只有这一个样子：不管哪一页，都写着点了会回到哪里
const bkb=(c='')=>{const t=nl(bkn());return `<button class="bkb ${c}" title="返回${t}  Alt ←" aria-label="返回${t}" ${act('aback')}>${I('chevron-left',17)}<span class="nw">${t}</span></button>`}
// 应用自己的左栏：上面是返回和名字，下面是它自己的东西
const acol=(k,body,x='',c='')=>`<div class="cin x ${c}" data-k="col-${k}">${bkb()}<div class="r cht">${tileI(k,26)}<b class="g nw">${apd(k).t}</b>${x}</div>${body}</div>`
const apc=(k,p)=>k=='cod'?cside(p):k=='cv'?scan(p):k=='gc'?gside(p):k=='ml'?mside(p):k=='bt'?btside(p):''
// 没有左栏的应用，返回和名字排在最上面一行，位置一样
const ahd=(k,b='')=>`<div class="a r" style="left:10px;right:150px;top:12px;height:44px;gap:8px">${bkb()}<i class="vl"></i>${tileI(k,28)}<h1 class="nw" style="font-size:20px;margin-left:3px">${apd(k).t}</h1><span class="g"></span>${b}</div>`
// 从应用里点去了别的页：左上角留一个，点一下回到刚才那一步
const rtt=()=>{const t=nl(bkn());return `返回${/^[A-Z]/.test(t)?' ':''}${t}`},rtw=()=>59+[...rtt()].reduce((n,c)=>n+(c>'\u2e80'?14:c==' '?5:9),0)
const retb=()=>`<span class="ret" data-k="ret" style="width:${rtw()}px"><button title="Alt ←" ${act('aback')}>${I('chevron-left',16)}${rtt()}</button><button title="关闭" aria-label="关闭" ${act('retx')}>${I('x',14)}</button></span>`
// 填进输入框的字里可能有引号，先转一下
const qe=t=>t.replace(/&/g,'&amp;').replace(/“/g,'&#8220;').replace(/”/g,'&#8221;').replace(/"/g,'&quot;').replace(/</g,'&lt;')
const NO='<i hidden data-k="-"></i>'
const shell=(body,x='')=>{const p=S.page,k=apk(p),c=k?apc(k,p):'';return `${side(onOf(p))}<div class="main ${k?'rl':''}" data-k="main">${win()}${c||NO}${bkpl()?retb():NO}<div class="bd x" data-k="${p}" style="${c?`left:${ccl(p)?0:200}px;`:''}${x}">${body}</div></div>`}
const hdl0=()=>bkpl()?30+rtw():24
const hdr=(t,b='',m='')=>`<div class="a r" style="left:${hdl0()}px;right:150px;top:12px;height:44px;gap:10px"><h1 class="nw">${t}</h1>${m}<span class="g"></span>${b}</div>`
const find=(t,w=230)=>`<label class="r fo" style="width:${w}px;height:36px;border-radius:10px;background:var(--card);box-shadow:0 0 0 1px var(--line2);padding:0 12px;gap:9px;color:var(--ink3);flex:none">${I('search',17)}<input id="find" class="g" style="width:100%;color:var(--ink)" placeholder="${t}"></label>`
const sk=(t,s,n,k='')=>`<span class="sg ${k}">${Array.from({length:n},(_,i)=>`<i class="${i<s?'f':i==s&&!k?'h':''}"></i>`).join('')}</span>`
