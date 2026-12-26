// 跟一家 AI 对话的各种状态：正在回答、批准、改了哪些文件、出错、旧对话、长内容。
// 规矩两条：要客户处理的，一律出现在输入框的位置；只是告诉客户的，留在对话里
const CHF=['订单_11月.xlsx','订单_12月.xlsx','退货记录.xlsx']
const CHQ='合并 11 月、12 月的订单表和退货记录，去除重复订单，按客户汇总实收金额'
Object.defineProperty(PD,'chat',{enumerable:false,get:()=>({t:'合并订单与退货记录',ask:CHQ,i:'message-circle',c:'#dfe9f5',m:'刚刚',n:[],pl:[],f:[],dirs:[],dir:'客户对账'})})
// st 见 CHS；ap 等批准的那一条；er 停下来的原因；x 展开了哪几处；up 客户往上翻了；q 客户后来说的话
S.ch={st:'end',ap:'',er:'',x:{},up:0,said:[],v:'cx',t:0,n:9e9}
const chvn=()=>VD[S.ch.v].n
const cme=(t,k='')=>{const L=t.split('\n').length>8||t.length>420,o=S.ch.x['m'+k];return `<div class="cme"><div class="${L&&!o?'cmf':''}">${t}</div>${L?`<button class="b q" aria-expanded="${!!o}" ${act('chx:m'+k)}>${o?'收起':'展开'}${I(o?'chevron-up':'chevron-down',14)}</button>`:''}</div>`}
// 一步：平时一行，点开看细节。run 正在做，no 失败，deny 已拒绝
const cst=(k,i,t,r='',b='',s='')=>{const o=S.ch.x[k];return `<div class="cst ${s&&'s-'+s}" data-k="st-${k}"><${b?'button':'div'} class="trw" ${b?`aria-expanded="${!!o}" ${act('chx:'+k)}`:''}>${s=='run'?`<span class="spin">${I('loader-circle',16)}</span>`:I(i,16)}<span class="nw ${s=='run'?'thk':''}">${t}</span>${r?`<span class="num2 m3 nw">${r}</span>`:''}${b?I(o?'chevron-down':'chevron-right',15,'color:var(--ink3)'):''}</${b?'button':'div'}>${b&&o?`<div class="csb">${b}</div>`:''}</div>`}
const CHT=['先核对三张表的列名是否一致，再确定去重依据。退货记录没有客户名称，只能通过订单号关联。','11 月和 12 月的表中有 9 个订单号重复，都是月底跨月的订单，保留付款时间较早的一条。','金额按“实付金额”计算，不使用“订单金额”，否则会包含优惠券抵扣的部分。']
const chp=n=>`<div class="ctt">${CHT.slice(0,n).map(t=>`<p>${t}</p>`).join('')}</div>`
const chcm=(c,o)=>`<div class="cmdx mono scr">${c}</div>${o?`<div class="cmdo mono scr">${o}</div>`:''}`
const CMD1='python 合并订单.py --orders 订单_11月.xlsx 订单_12月.xlsx --refunds 退货记录.xlsx --out 客户汇总.xlsx'
const CO1='读取 订单_11月.xlsx：198 行\n读取 订单_12月.xlsx：223 行\n读取 退货记录.xlsx：17 行\n重复订单：9\n写入 客户汇总.xlsx：86 行'
const chst=n=>[cst('a','brain','思考过程','8 秒',chp(3)),cst('b','file-text','已读取 3 个文件','',CHF.map(f=>`<div class="csf">${I('sheet',15)}${f}</div>`).join('')),
 `<div class="say">列名一致。11 月和 12 月的表中有 9 个订单号重复，将保留付款时间较早的一条。</div>`,
 cst('c','terminal','已运行 2 条命令','14 秒',chcm('python 检查列名.py','三张表列名一致')+chcm(CMD1,CO1)),cst('d','file-pen-line','已修改 4 个文件')].slice(0,n).join('')
// 回答完以后，中间的步骤合成一行
const chdone=()=>{const o=S.ch.x.p;return `<div class="cst" data-k="st-p"><button class="trw" aria-expanded="${!!o}" ${act('chx:p')}>${I('list-checks',16)}<span class="nw">处理过程</span><span class="num2 m3 nw">1 分 12 秒</span>${I(o?'chevron-down':'chevron-right',15,'color:var(--ink3)')}</button></div>${o?`<div class="cpr">${chst(5)}</div>`:''}`}
// 改了哪些文件：文本能在这里看改动，表格和图片用系统里的软件打开
const CFS=[['客户汇总.xlsx','sheet','new'],['合并说明.md','file-text','new',5,0],['客户名单.csv','file-text','mod',4,2],['客户汇总_旧.xlsx','sheet','del']]
const CFT={new:'新建',mod:'修改',del:'已删除'}
const CDF={'客户名单.csv':[[' ',41,'木南花艺,华东,2025-03'],['-',42,'青山窑,华东,'],['+',42,'青山窑,华东,2025-08'],[' ',43,'苏州青木,华东,2025-06'],['-',44,'北野茶室,,2024-11'],['+',44,'北野茶室,华北,2024-11'],['+',45,'小满工作室,华南,2025-12'],['+',46,'远山陶社,西南,2025-12']],'合并说明.md':[['+',1,'# 合并说明'],['+',2,''],['+',3,'- 数据来源：订单_11月.xlsx、订单_12月.xlsx、退货记录.xlsx'],['+',4,'- 去重依据：订单号，保留付款时间较早的一条'],['+',5,'- 金额口径：实付金额，减去已退款金额']]}
const cpm=(a,d)=>`<span class="cpm num2">${a?`<i class="ad">+${a}</i>`:''}${d?`<i class="de">−${d}</i>`:''}</span>`
const cdif=f=>`<div class="cdf mono scr"><div>${CDF[f].map(([s,n,t])=>`<div class="${s=='+'?'ad':s=='-'?'de':''}"><i>${n}</i><u>${s=='-'?'−':s}</u>${t||' '}</div>`).join('')}</div></div>`
const cfr=([n,i,s,a,d],k)=>{const t=CDF[n],o=S.ch.x[k+n],B=s=='del'?'div':'button';return `<${B} class="cfr s-${s}" ${s=='del'?'':t?`aria-expanded="${!!o}" ${act('chx:'+k+n)}`:`title="打开 ${n}" ${act('open')}`}>${I(i,17)}<span class="g nw">${n}</span>${cpm(a,d)}<span class="cfs">${CFT[s]}</span>${s=='del'?'<i class="cfi"></i>':I(t?o?'chevron-down':'chevron-right':'arrow-up-right',16)}</${B}>${t&&o?cdif(n):''}`}
const cfc=()=>`<div class="cfc"><div class="r cfh"><b class="g">已修改 4 个文件</b><button class="b q" ${act('dir')}>${I('folder-open',16)}打开文件夹</button></div>${CFS.map(f=>cfr(f,'f')).join('')}${S.ch.pt?'<div class="cfr cfm">可能还有其他改动</div>':''}</div>`
const cac=(t='14:32')=>`<div class="r cac"><button class="ib" title="复制" aria-label="复制" ${act('chcp')}>${I('copy',16)}</button><time>${t}</time></div>`
// 批准：装在输入框的位置，刚出现的半秒里点了不算，光标也不落在“允许一次”上
const CHA={
cmd:{i:'terminal',t:'运行命令',s:'合并三张表并统计金额',ai:1,c:CMD1},
raw:{i:'terminal',t:'运行命令',s:'',c:'node 导出客户名单.js --format csv'},
edit:{i:'file-pen-line',t:'修改 2 个文件',s:'更新客户信息，写入合并说明',ai:1,f:[CFS[2],CFS[1]]},
del:{i:'trash-2',t:'删除 3 个文件',s:'直接删除，不进入回收站',d:[['客户汇总_旧.xlsx','sheet','48 KB'],['客户汇总_旧(1).xlsx','sheet','48 KB'],['临时合并.csv','file-text','126 KB']],c:'rm "客户汇总_旧.xlsx" "客户汇总_旧(1).xlsx" 临时合并.csv',r:1},
delx:{i:'trash-2',t:'运行包含删除操作的命令',s:'未能识别将删除哪些文件',c:'find . -name "*_旧*" -mtime +30 -delete',r:1,ox:1},
multi:{i:'terminal',t:'运行命令',s:'安装表格组件，并把汇总结果保存一份备份',ai:1,c:'pip install openpyxl && python 合并订单.py --out 客户汇总.xlsx && copy 客户汇总.xlsx D:\\备份\\客户汇总.xlsx',fl:['包含 3 条命令','!涉及项目以外的文件夹']},
adm:{i:'terminal',t:'运行命令',s:'安装表格转换组件',ai:1,c:'winget install --id TheDocumentFoundation.LibreOffice --scope machine',fl:['!需要管理员权限']},
part:{i:'terminal',t:'运行命令',s:'内容不完整，无法批准',c:'python 合并订单.py --orders 订单_11月.xlsx 订单_12月.xlsx --refunds 退货记录.xlsx --filter "实付金额',ox:1,inc:1},
plan:{i:'list-checks',t:'计划已制定',s:'确认后开始执行',nl:'继续完善',yl:'开始执行'},
sub:{i:'terminal',t:'运行命令',s:'按订单号核对退款金额',ai:1,c:'python 核对退款.py 退货记录.xlsx --by 订单号',by:'核对退款订单',no:1,of:2}}
// 第二行是 AI 自己说的就写明“AI 说明”，星芒查出来的（直接删除、内容不完整）不加；fl 是主进程认出的情况，有就直接展开命令；inc 拿不到完整内容，只能拒绝
const apcard=(A,o)=>{const raw=A.ox||!A.s||A.fl,cx=raw||o.cx,cmd=A.c&&cx?`<div class="cmdx mono scr wr ${A.inc?'inc':''}">${A.c}${A.inc?' …':''}</div>`:'';return `<div class="card fo cbx qk capc ${A.r?'dng':''}" data-k="ap${o.k}" role="group" aria-labelledby="capt" tabindex="-1">${A.by?`<div class="r qkb">${vav(o.v)}<span class="g nw"><b>${VD[o.v].n} 子智能体</b>${A.by}</span><span class="m3 s">${A.no} / ${A.of}</span></div>`:''}
<div class="r cah"><span class="cai">${I(A.i,19)}</span><div class="g"><b id="capt">${A.t}</b>${A.s?`<span class="${A.inc?'inc':''}">${A.ai?'<i>AI 说明：</i>':''}${A.s}</span>`:''}</div><button class="cad" title="打开文件夹" ${act('dir')}>${I('folder',15)}${o.dir}</button></div>
${A.fl?`<div class="r cfg">${A.fl.map(f=>f[0]=='!'?`<span class="w">${I('triangle-alert',14)}${f.slice(1)}</span>`:`<span>${f}</span>`).join('')}</div>`:''}${A.f?`<div class="cal scr">${A.f.map(f=>cfr(f,'a')).join('')}</div>`:''}${A.d?`<div class="cal scr">${A.d.map(([n,i,z])=>`<div class="cfr">${I(i,17)}<span class="g nw">${n}</span><span class="cfs num2">${z}</span></div>`).join('')}</div>`:''}${cmd}
<div class="r qkf"><button class="b q" ${act(o.stop)}><i class="qsq"></i>停止</button>${A.c&&!raw?`<button class="b q" aria-expanded="${!!cx}" ${act(o.tcx)}>${cx?'收起命令':'查看命令'}</button>`:''}<span class="g"></span><button class="b" ${act(o.no)}>${A.nl||'拒绝'}</button>${A.inc?'':`<button class="b p" ${act(o.yes)}>${A.yl||'允许一次'}</button>`}</div></div>`}
const chap=()=>apcard(CHA[S.ch.ap],{k:S.ch.ap,v:S.ch.v,dir:'客户对账',cx:S.ch.x.cx,tcx:'chx:cx',stop:'chstop',no:'chno',yes:'chok'})
// 对话 1 里的那一条，也用这张卡片
const taoap=id=>apcard({i:'terminal',t:'运行命令',s:'安装短信组件，用于发送预约提醒',ai:1,c:'npm install sms-kit'},{k:id,v:S.cvs[id].v,dir:(PD[id].dir||PD[id].t).split('\\').pop(),cx:S.sg.cx,tcx:'tmcx',stop:'stop:'+id,no:'no',yes:'yes'})
// 停下来的原因：标题说是什么，第二行说接下来怎样，按钮就是要做的那件事
const CHE={
net:()=>['wifi-off','网络连接已断开','已生成的内容已保留',[['chgo','继续',1]]],
res:n=>['circle-alert','回答失败',`${n} 服务暂时无响应`,[['chgo','重试',1]]],
resx:n=>['circle-alert','回答已中断',`${n} 服务暂时无响应，已完成的步骤已保留`,[['chgo','继续',1]]],
bal:()=>['wallet','余额不足','充值后可从当前进度继续',[['chpay','充值',1]]],
paid:()=>['circle-check','充值成功，当前余额 ¥100.08','',[['chgo','继续',1]],'good'],
ins:n=>['package','未安装 '+n,'安装后可继续此对话',[['chins','安装',1]],'soft'],
insr:n=>['loader-circle','正在安装 '+n,'','','busy'],
auth:()=>['log-in','登录已失效','重新登录后可继续此对话',[['chlog','重新登录',1]],'soft'],
full:()=>['fold-vertical','上下文已满','压缩后可继续，较早的内容将保留摘要',[['chzip','压缩并继续',1],['new','新建对话']],'soft'],
mod:()=>['box',vm(S.cvs.chat)[0]+' 暂不可用','更换模型后可重试',[['chmod','更换模型',1]],'soft'],
cut:()=>['circle-pause','回答已中断','星芒 AI 已退出，未完成的部分需要手动继续',[['chgo','继续',1]],'soft']}
const cher=()=>{const [i,t,s,B,c='']=CHE[S.ch.er](chvn());return `<div class="ctk ${c}" data-k="ctk" role="status"><div class="r" style="gap:12px${s?';align-items:flex-start':''}">${c=='busy'?`<span class="spin">${I(i,20,'color:var(--blue)')}</span>`:I(i,21)}<div class="g"><b>${t}</b>${s?`<span>${s}</span>`:''}</div>${c=='busy'?`<span class="num2 m3">${S.ch.pc||42}%</span>`:''}${B&&!s?B.map(b=>`<button class="b p" ${act(b[0])}>${b[1]}</button>`).join(''):''}</div>${c=='busy'?`<div class="cpb"><i style="width:${S.ch.pc||42}%"></i></div>`:''}${B&&s?`<div class="r" style="gap:8px;margin-top:14px">${B.map(b=>`<button class="b ${b[2]?'p':''}" ${act(b[0])}>${b[1]}</button>`).join('')}</div>`:''}</div>`}
// 回答里的排版（Markdown）。代码不分颜色；长代码先收起；宽表格自己左右滚；外面的图片不自动加载
const mdc=(l,t,k='')=>{const n=t.split('\n').length,L=n>24,o=S.ch.x['c'+k];return `<div class="mdc ${L&&!o?'clp':''}"><div class="r mdh"><span class="g">${l}</span><button class="b q" ${act('chcp')}>${I('copy',15)}复制</button></div><pre class="mono scr"><code>${t.replace(/&/g,'&amp;').replace(/</g,'&lt;')}</code></pre>${L?`<button class="mdx" aria-expanded="${!!o}" ${act('chx:c'+k)}>${o?'收起':`展开全部 ${n} 行`}${I(o?'chevron-up':'chevron-down',15)}</button>`:''}</div>`}
const mdt=(H,R,al='')=>`<div class="mdt"><div class="scr"><table><thead><tr>${H.map((h,i)=>`<th class="${al[i]=='r'?'rt':''}">${h}</th>`).join('')}</tr></thead><tbody>${R.map(r=>`<tr>${r.map((c,i)=>`<td class="${al[i]=='r'?'rt':''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div><button class="ib mdy" title="复制表格" aria-label="复制表格" ${act('chct')}>${I('copy',15)}</button></div>`
const chans=()=>`<div class="md"><p>已合并三张表，共 <strong>412 单</strong>，去除重复订单 9 单，涉及 86 位客户。实收金额最高的三位客户：</p>${mdt(['客户','订单','退款','实收金额'],[['木南花艺','38','1','¥12,460'],['青山窑','31','0','¥9,870'],['北野茶室','27','2','¥8,215']],'lrrr')}<p>苏州青木有 2 单的实付金额为 0，已保留并标注，请确认是否为赠品。</p></div>`
// 正在出字：每 50 毫秒最多更新一次，只有这一段在变
const CHP=['已合并三张表，共 412 单，去除重复订单 9 单，涉及 86 位客户。实收金额最高的是木南花艺，38 单，¥12,460；其次是青山窑，31 单，¥9,870。','苏州青木有 2 单的实付金额为 0，已保留并标注，请确认是否为赠品。']
const chtx=n=>{let r=n;return `<div class="md">${CHP.map((p,i)=>{if(r<=0)return '';const t=p.slice(0,r),e=r<p.length||i==CHP.length-1;r-=p.length;return `<p>${t}${e||r<=0?'<i class="crt"></i>':''}</p>`}).join('')}</div>`}
const PYC=`import csv
from collections import defaultdict
from pathlib import Path

import openpyxl

FOLDER = Path("客户对账")
ORDERS = ["订单_11月.xlsx", "订单_12月.xlsx"]
REFUNDS = "退货记录.xlsx"


def read_rows(name):
    sheet = openpyxl.load_workbook(FOLDER / name, read_only=True).active
    rows = sheet.iter_rows(values_only=True)
    header = [str(cell).strip() for cell in next(rows)]
    for row in rows:
        yield dict(zip(header, row))


def merge(orders):
    seen = {}
    for name in orders:
        for row in read_rows(name):
            key = row["订单号"]
            # 同一订单号保留付款时间较早的一条，月底跨月的订单会在两张表里各出现一次，不能直接相加，否则实收金额会偏高
            if key not in seen or row["付款时间"] < seen[key]["付款时间"]:
                seen[key] = row
    return seen


def refunds():
    total = defaultdict(float)
    for row in read_rows(REFUNDS):
        total[row["订单号"]] += float(row["退款金额"] or 0)
    return total


def main():
    orders = merge(ORDERS)
    back = refunds()
    result = defaultdict(lambda: [0, 0, 0.0])
    for key, row in orders.items():
        item = result[row["客户"]]
        item[0] += 1
        item[1] += 1 if back[key] else 0
        item[2] += float(row["实付金额"] or 0) - back[key]
    with open(FOLDER / "客户汇总.csv", "w", newline="", encoding="utf-8-sig") as file:
        writer = csv.writer(file)
        writer.writerow(["客户", "订单", "退款", "实收金额"])
        for name, item in sorted(result.items(), key=lambda pair: -pair[1][2]):
            writer.writerow([name, *item])


if __name__ == "__main__":
    main()`
const chlong=()=>`<div class="md"><p>脚本如下，保存后可重复使用：</p>${mdc('python',PYC,'1')}<p>按月对比：</p>${mdt(['客户','11 月订单','11 月金额','12 月订单','12 月金额','退款订单','退款金额','实收金额','最近下单','地区'],[['木南花艺','17','¥5,820','21','¥6,790','1','¥150','¥12,460','2025-12-24','华东'],['青山窑','14','¥4,310','17','¥5,560','0','¥0','¥9,870','2025-12-22','华东'],['北野茶室','12','¥3,980','15','¥4,655','2','¥420','¥8,215','2025-12-25','华北'],['苏州青木','9','¥2,760','11','¥3,105','0','¥0','¥5,865','2025-12-19','华东']],'lrrrrrrrll')}</div>`
const chmd=()=>`<div class="md"><h1>一级标题：对账结果</h1><p>正文段落，<strong>重点内容</strong>用粗体，<em>补充说明</em>用斜体，<del>作废内容</del>加删除线，文件名写作 <code>客户汇总.xlsx</code>，网址写作<a role="button" tabindex="0" title="example.com/help" ${act('chlk')}>对账说明</a>。</p><h2>二级标题：处理规则</h2><ul><li>重复订单保留付款时间较早的一条</li><li>金额使用实付金额<ul><li>不使用订单金额</li><li>减去已退款金额</li></ul></li></ul><ol><li>核对列名</li><li>合并并去重</li><li>按客户汇总</li></ol><h3>三级标题：待确认</h3><ul class="tk"><li><input type="checkbox" checked disabled aria-label="已完成">合并三张表</li><li><input type="checkbox" disabled aria-label="未完成">确认 2 单赠品</li></ul><blockquote><p>退货记录中没有客户名称，通过订单号关联。</p></blockquote><hr><div class="mdi">${I('image-off',18)}<span class="g"><b>订单趋势图</b><small>来自 example.com，未加载</small></span><button class="b" ${act('chlk')}>查看</button></div></div>`
const CLQ='请根据下面的客户留言整理一份回复：\n1. 木南花艺：上次订的 12 个花器有 1 个口沿有裂，想补发，不想退款。\n2. 青山窑：发票抬头写错了，应该是“青山窑陶艺工作室”。\n3. 北野茶室：春节前能不能再送一批 200 ml 的杯子，数量 60。\n4. 苏州青木：两单赠品什么时候发出？\n5. 小满工作室：想预约 1 月 10 日的团体课，8 人。\n6. 远山陶社：寄卖的 5 件作品卖出了几件？\n7. 林女士：给孩子报的周末班想改到周日上午。\n8. 周先生：定制的壶盖尺寸不合适，想寄回修改。\n每条回复不超过 60 字，语气礼貌，先答复问题，再说明时间。'
const chsk=()=>`<div class="cskl" role="status" aria-label="正在读取对话"><i style="width:46%;align-self:flex-end;height:44px;border-radius:16px"></i><i style="width:82%"></i><i style="width:90%"></i><i style="width:58%"></i><i style="width:34%;align-self:flex-end;height:44px;border-radius:16px;margin-top:18px"></i><i style="width:76%"></i><i style="width:64%"></i></div>`
const chbad=()=>`<div class="cbd">${I('message-circle-x',30)}<b>对话内容读取失败</b><button class="b p" ${act('chre')}>${I('refresh-cw',16)}重新读取</button></div>`
const chpln=()=>`<div class="md"><h3>执行计划</h3><ol><li>核对三张表的列名，确定去重依据</li><li>合并订单并去重，用订单号关联退货记录</li><li>按客户汇总订单数、退款和实收金额，写入 <code>客户汇总.xlsx</code></li><li>补全 <code>客户名单.csv</code> 中缺少的地区和首次下单时间</li></ol><p>不修改原订单表。实付金额为 0 的订单单独标注。</p></div>`
const chw=()=>`<div class="trw gdt" style="cursor:default" data-k="st-w">${I('hand',16,'color:var(--gold)')}等待批准</div>`
// 从哪一步画起。对话里从上到下：问 → 步骤 → 回答 → 改了哪些文件；批准和输入框在下面
const chbody=()=>{const c=S.ch,s=c.st,B={con:()=>`<span class="thk">正在启动 ${chvn()}</span>`,
 thk:()=>cst('a','brain','正在思考',`${c.t||8} 秒`,chp(c.x.a?2:3),'run'),
 run:()=>chst(3)+cst('r','terminal','正在运行命令',`${c.t||12} 秒`,chcm(CMD1,'读取 订单_11月.xlsx：198 行\n读取 订单_12月.xlsx：223 行'),'run'),
 txt:()=>chst(5)+chtx(c.n),
 pln:()=>chst(2)+chpln()+cac(),
 ap:()=>c.ap=='plan'?chst(2)+chpln():chst(c.ap=='cmd'||c.ap=='raw'||c.ap=='sub'?3:4)+(c.ap=='sub'?`<div class="cst" data-k="st-s"><div class="trw">${I('bot',16)}<span class="nw">2 个子智能体</span></div><div class="csb"><div class="csf">${I('hand',15,'color:var(--gold)')}<span class="g">核对退款订单</span><span class="gdt">等待批准</span></div><div class="csf"><span class="spin">${I('loader-circle',15)}</span><span class="g">统一客户名称</span><span class="m3">进行中</span></div></div></div>`:chw()),
 no:()=>chst(4)+cst('n','ban','已拒绝删除 3 个文件','',CHA.del.d.map(d=>`<div class="csf">${I(d[1],15)}${d[0]}</div>`).join(''))+`<div class="md"><p>已保留原文件。新的汇总表已写入 <code>客户汇总.xlsx</code>，旧文件可稍后自行处理。</p></div>`+cac(),
 // 停在哪一步就留到哪一步；动过文件才有清单。什么都还没做时是重新发一遍，叫“重试”
 stop:()=>{const n=c.sn??5;return chst(n)+(n==5?`<div class="md"><p>${CHP[0].slice(0,57)}</p></div>${cfc()}`:'')+`<div class="r" style="gap:12px" data-k="stp"><span class="m3">已停止</span><button class="b" style="height:36px" ${act('chgo')}>${n?'继续':'重试'}</button></div>`},
 err:()=>(/^(net|cut|resx)$/.test(c.er)?chst(5)+`<div class="md"><p>${CHP[0].slice(0,57)}</p></div>${cfc()}`:/^(bal|paid|full)$/.test(c.er)?chst(4):''),
 end:()=>chdone()+chans()+cfc()+cac(),
 long:()=>chlong()+cac(),md:()=>chmd()+cac(),up:()=>chlong()+chtx(24)}
 if(s=='load'||s=='bad')return s=='load'?chsk():chbad()
 const older=c.old?`<div class="cod" data-k="old">${c.old=='bad'?`<span>较早的内容读取失败</span><button class="b q" ${act('chold')}>重新读取</button>`:`<span class="spin">${I('loader-circle',16)}</span><span>正在读取较早的内容</span>`}</div>`:''
 const ask=s=='md'?'用一段示例说明对账结果的排版':s=='long'||s=='up'?'把合并步骤写成脚本，并按月对比各客户的金额':s=='lq'?CLQ:CHQ,files=s=='long'||s=='up'||s=='md'||s=='lq'||c.er=='ins'||c.er=='insr'?[]:CHF
 const inner=s=='lq'?`<div class="md"><p>已按“先答复问题，再说明时间”整理 8 条回复，每条不超过 60 字。涉及补发和改期的 3 条，日期需要确认后再发送。</p></div>`+cac():(B[s]||B.end)()
 return `${older}${files.length?`<div class="r pls2" style="align-self:flex-end;margin:0 0 -14px" data-k="fl">${files.map(f=>`<span class="pil">${I('sheet',15)}<span class="nw">${f}</span></span>`).join('')}</div>`:''}${cme(ask)}${c.un?`<div class="cun" data-k="un">${I('circle-alert',15)}未发送<button class="b q" ${act('chgo')}>重新发送</button></div>`:inner||c.er?`<div class="r" style="gap:12px;align-items:flex-start" data-k="bot">${vav(c.v)}<div class="g c" style="gap:12px;padding-top:4px;min-width:0">${inner}${c.er?cher():''}</div></div>`:''}${c.said.map(t=>cme(t)+vbot(c.v,`<span class="thk">正在思考</span>`)).join('')}`}
S.cvs.chat=cf0('cx',1,1,0,14)
P['p-chat']=()=>{const c=S.ch,k=S.cvs.chat,run=!c.un&&/^(con|thk|run|txt|up)$/.test(c.st),off=/^(load|bad)$/.test(c.st);if(k.v!=c.v)S.cvs.chat=cf0(c.v,0,1,0,14)
 return shell(`${chead(PD.chat.t,tmore())}<div class="a c" style="left:198px;top:64px;width:800px;height:800px"><div class="c g scr btm chl" id="chl" data-k="chl${c.kk||''}" style="padding:22px 10px 24px 4px;gap:24px;margin-right:-8px">${chbody()}</div>${c.up?`<div class="ctl" data-k="ctl"><button ${act('chup')}>${I('arrow-down',16)}回到最新${run?'<i></i>':''}</button></div>`:''}${off?'':c.st=='ap'?chap():box(`向 ${chvn()} 发送消息`,S.cvs.chat,run?'chstop':'')}</div>`)}
// 每一种状态的样子，拍图和点着看都从这里进
const CHS={con:['正在启动'],thk:['正在思考'],thkx:['思考展开',{st:'thk',x:{a:1}}],run:['运行中'],runx:['步骤展开',{st:'run',x:{r:1}}],txt:['正在回答',{st:'txt',n:96}],stop:['已停止'],end:['已完成'],endp:['处理过程',{st:'end',x:{p:1}}],endc:['命令和输出',{st:'end',x:{p:1,c:1}}],endf:['文件改动',{st:'end',x:{'f客户名单.csv':1}}],
 cmd:['运行命令',{st:'ap',ap:'cmd'}],cmdx:['查看命令',{st:'ap',ap:'cmd',x:{cx:1}}],raw:['无说明',{st:'ap',ap:'raw'}],edit:['修改文件',{st:'ap',ap:'edit'}],editx:['查看改动',{st:'ap',ap:'edit',x:{'a客户名单.csv':1}}],del:['删除文件',{st:'ap',ap:'del'}],delx:['未识别',{st:'ap',ap:'delx'}],delc:['删除命令',{st:'ap',ap:'del',x:{cx:1}}],multi:['多条命令',{st:'ap',ap:'multi'}],adm:['管理员',{st:'ap',ap:'adm'}],part:['内容不完整',{st:'ap',ap:'part'}],plan:['计划',{st:'ap',ap:'plan'}],sub:['子智能体',{st:'ap',ap:'sub'}],no:['已拒绝'],
 un:['未发送',{st:'run',un:1}],res:['回答失败',{st:'err',er:'res'}],resx:['中途失败',{st:'err',er:'resx'}],net:['网络中断',{st:'err',er:'net'}],cut:['重启后',{st:'err',er:'cut'}],bal:['余额不足',{st:'err',er:'bal'}],paid:['充值后',{st:'err',er:'paid'}],ins:['未安装',{st:'err',er:'ins',v:'cc'}],insr:['安装中',{st:'err',er:'insr',v:'cc'}],auth:['登录失效',{st:'err',er:'auth'}],full:['上下文已满',{st:'err',er:'full'}],mod:['模型不可用',{st:'err',er:'mod'}],
 endm:['改动不全',{st:'end',pt:1}],load:['读取中'],bad:['读取失败'],old:['较早内容',{st:'end',old:'bad'}],md:['排版'],long:['长代码'],lt:['宽表格',{st:'long'}],longo:['代码展开',{st:'long',x:{c1:1}}],lq:['长提问'],up:['回到最新',{st:'up',up:1}]}
let CHI=0
const chs=(k,x={})=>{clearInterval(CHI);CHI=0;S.ch={st:k,ap:'',er:'',x:{},up:0,said:[],v:'cx',t:0,n:9e9,kk:k,...CHS[k]?.[1],...x};S.cvs.chat=cf0(S.ch.v,S.ch.v=='cc'?0:1,1,0,k=='full'?100:S.ch.st=='con'||S.ch.er=='ins'?null:14);S.balx=k=='bal'?'0.08':k=='paid'?'100.08':''}
// 历史对话页下方的入口，只在能点的稿子里显示
const pjalt=()=>altx('对话页',[['x','各种状态 ›','chk:end']],'','left:640px;top:auto;bottom:6px;z-index:21')
const chalt=()=>`<div class="alt cha" style="left:1250px;width:176px;top:70px;z-index:21">${Object.entries(CHS).map(([k,[t]])=>`<button class="${S.ch.kk==k?'on':''}" style="width:auto;padding:0 6px" ${act('chk:'+k)}>${t}</button>`).join('')}</div>`
// 点着看时真的跑一遍：启动、思考、步骤、等批准、出字、完成
const chplay=(from='con')=>{const c=S.ch;clearInterval(CHI);c.er='';c.un=0;c.ap='';c.up=0;c.kk='';let n=0;c.st=from;c.n=0;c.t=1;CHI=setInterval(()=>{if(S.page!='p-chat'||S.ch!=c)return;n++;if(c.st=='con'&&n>16){c.st='thk';n=0;c.t=1}else if(c.st=='thk'){c.t=1+Math.floor(n/20);if(n>70){c.st='run';n=0;c.t=1}else if(n%20)return}else if(c.st=='run'){c.t=1+Math.floor(n/20);if(n>50){c.st='ap';c.ap='del';c.x={};c.at0=Date.now();clearInterval(CHI)}else if(n%20)return}else if(c.st=='txt'){c.n+=2;if(c.n>CHP.join('').length+6){c.st='end';c.x={};clearInterval(CHI)}}draw()},50)}
function chAct(a){const [v,k]=[a.split(':')[0],a.split(':').slice(1).join(':')]
 if(v=='say'&&S.page=='p-chat'){const e=$('#say'),t=e.value.trim();if(!t||/^(con|thk|run|txt|up)$/.test(S.ch.st))return e.focus(),1;e.value='';S.ch.said=[...S.ch.said,t.replace(/[<&]/g,'')];S.ch.up=0;draw();$('#chl').scrollTop=1e6;return 1}
 if(a=='chfw'){S.fw=S.fw?null:[];draw();return 1}
 if(!/^ch(x|k|go|stop|ok|no|cp|ct|lk|up|re|old|pay|ins|log|zip|mod)$/.test(v))return 0
 const c=S.ch
 if(v=='chk'){chs(k);if(S.page!='p-chat')to('p-chat');draw();chpos();return 1}
 if(v=='chx'){c.x={...c.x,[k]:!c.x[k]};const l=$('#chl'),y=l?.scrollTop;if(l)l._b=0;draw();if(l)l.scrollTop=y;return 1}
 if(v=='chstop'){clearInterval(CHI);c.sn={con:0,thk:1,run:3,ap:4}[c.st]??5;c.st='stop';c.ap='';draw();return 1}
 // 卡片刚换上来的半秒里点到的，多半是冲着别的按钮去的，不算
 if(/^ch(ok|no)$/.test(v)){if(Date.now()-(c.at0||0)<500)return 1;if(v=='chno'){if(c.ap=='plan'){c.st='pln';S.fo='#say'}else c.st='no';c.ap='';draw()}else chplay(c.ap=='plan'?'run':'txt');return 1}
 if(v=='chgo'){chplay(c.st=='stop'&&c.sn!=null&&c.sn<5?c.sn>2?'run':c.sn?'thk':'con':c.st=='stop'||c.er=='net'||c.er=='cut'||c.er=='resx'||c.er=='bal'||c.er=='paid'?'txt':'con');draw();return 1}
 if(v=='chup'){c.up=0;const l=$('#chl');l._b=1;draw();l.scrollTop=1e6;return 1}
 if(v=='chcp'||v=='chct'){toast(v=='chcp'?'已复制':'已复制，可粘贴到 Excel');return 1}
 if(v=='chlk'){toast('将在浏览器中打开 example.com');return 1}
 if(v=='chre'){chs('load');draw();setTimeout(()=>{if(S.ch.st=='load'){chs('end');draw()}},900);return 1}
 if(v=='chold'){c.old='run';draw();setTimeout(()=>{c.old='';draw()},900);return 1}
 if(v=='chpay'){to('set-pay');return 1}
 if(v=='chins'){c.er='insr';c.pc=4;draw();const t=setInterval(()=>{c.pc+=6;if(c.pc>=100||S.ch!=c){clearInterval(t);if(S.ch==c)chplay('con')}draw()},120);return 1}
 if(v=='chlog'){to('login');return 1} if(v=='chzip'){S.cvs.chat.u=18;chplay('txt');draw();toast('上下文已压缩');return 1}
 if(v=='chmod'){const b=$('.cbx .jn [data-dd^=vm]');b?.click();return 1}
 return 0}
// 拍图时要停在的位置
const chpos=()=>{const l=$('#chl');if(!l)return;l._b=0;l.scrollTop=S.ch.kk=='lt'?1e6:/^(up|md|long|lq|endp|endc|old)$/.test(S.ch.kk)?0:1e6;for(const e of document.querySelectorAll('.md .scr'))e.scrollLeft=S.ch.kk=='lt'&&e.closest('.mdt')?9999:0}
// 往上翻了就停在原处，不再跟着往下走；翻回底部自动接上
document.addEventListener('scroll',e=>{const l=e.target;if(l.id!='chl')return;const u=l.scrollHeight-l.scrollTop-l.clientHeight>60?1:0;if(u!=S.ch.up&&!window.NOALT){S.ch.up=u;l._b=!u;draw()}},true)
