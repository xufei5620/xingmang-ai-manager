// 技能插件：发现插件、发现技能、我的。插件是连上别的软件，技能是教会它一种活
const PL=[
['lark','飞书','日历、消息与云文档','办公','t/lark.svg',['读取日历和待办','读写云文档与表格','向群聊发送消息（需确认）'],['整理今天的会议安排','将周报发送到产品群'],1],
['ding','钉钉','待办、日程与工作通知','办公','a/ding.svg',['读取待办和日程','发送工作通知（需确认）','创建群聊、查询联系人'],['列出今天的待办','提醒团队周五前提交报表']],
['notion','Notion','读写页面与数据库','办公','p/notion.svg',['搜索和读取页面','新建和编辑页面','写入数据库记录'],['将会议记录保存到 Notion','列出本周未完成事项']],
['todoist','Todoist','任务创建与优先级管理','办公','p/todoist.svg',['新建任务','调整时间和优先级','标记任务完成'],['将邮件内容转为待办','列出今天最重要的三项任务']],
['airtable','Airtable','查询与更新表格记录','办公','p/airtable.svg',['按条件查询记录','单条或批量更新','新建数据表'],['将新客户添加到客户表','筛选未回访的客户']],
['github','GitHub','代码、议题与合并请求','写代码','p/github.svg',['读取仓库代码','创建议题和评论','创建合并请求（合并需确认）'],['分析这个议题的解决方案','为改动创建合并请求'],1],
['gitee','Gitee','仓库与合并请求管理','写代码','p/gitee.svg',['读取仓库代码','创建议题和评论','创建合并请求'],['查看最近的代码变更','为仓库编写说明文档']],
['chrome','谷歌浏览器','网页浏览、操作与截图','写代码','p/googlechrome.svg',['打开网页并预览效果','点击按钮、填写表单','截图和读取控制台错误'],['测试完整预约流程','检查移动端布局'],1],
['supabase','Supabase','数据表管理与查询','写代码','p/supabase.svg',['创建和修改数据表','查询数据','查看运行日志'],['为预约网页创建数据表','查询昨天的预约人数']],
['sentry','Sentry','错误追踪与定位','写代码','p/sentry.svg',['查看最近的错误','定位出错代码','提供修复方案'],['今天出现最多的错误是什么','修复这个错误']],
['linear','Linear','任务与进度管理','写代码','p/linear.svg',['查看任务和进度','创建和分配任务','更新任务状态'],['列出本周剩余任务','将这个问题创建为任务']],
['vercel','Vercel','网站部署与发布','写代码','p/vercel.svg',['部署网站','查看访问量和错误','回滚到历史版本'],['将小店官网部署上线','回滚到昨天的版本']],
['cloudflare','Cloudflare','域名管理与网站加速','写代码','p/cloudflare.svg',['查看域名和解析记录','修改配置（需确认）','查看访问统计'],['将域名指向新网站','查看昨天的访问来源']],
['alipay','支付宝','收款、订单查询与退款','开店','a/alipay.svg',['创建收款链接','查询订单支付状态','发起退款（需逐笔确认）'],['为预约网页接入收款','查询这笔订单的支付状态']],
['shopify','Shopify','商品、库存与订单管理','开店','p/shopify.svg',['上架和编辑商品','调整库存和价格','查询订单'],['将这 10 张图片上架为商品','列出库存不足的商品']],
['wordpress','WordPress','文章发布与页面编辑','开店','p/wordpress.svg',['撰写和发布文章','编辑页面','上传图片'],['将这篇文章发布到官网','更换首页主图']],
['stripe','Stripe','海外收款与对账','开店','p/stripe.svg',['创建收款链接','查询付款和退款','导出对账单'],['统计本月收款总额','创建 20 美元的收款链接']],
['figma','Figma','读取设计稿并生成网页','设计','p/figma.svg',['读取设计稿尺寸和颜色','根据设计稿生成网页','导出图片'],['根据这一页生成网页','导出全部图标']],
['miro','Miro','白板内容整理','设计','p/miro.svg',['读取白板内容','对便签分类','添加便签和连线'],['将白板整理为会议纪要','按主题对便签分类']],
['wecom','企业微信','消息、日程与客户管理','办公','a/wecom.svg',['向同事和群聊发送消息（需确认）','查看日程、预约会议','查询客户和跟进记录'],['提醒销售群提交周报','列出今天需跟进的客户']],
['tmeet','腾讯会议','会议预约、录制与转写','办公','a/tmeet.svg',['预约会议并发送链接','读取录制转写内容','生成会议纪要'],['预约明天下午 3 点的会议','将昨天的会议整理为纪要']],
['yuque','语雀','知识库文档读写','办公','a/yuque.svg',['搜索和读取文档','创建文档','整理目录'],['将这份方案保存到语雀','在知识库中查找请假流程']],
['gcal','Google 日历','日程查询与安排','办公','p/gcal.svg',['查询空闲时间','创建和修改日程','处理日程冲突'],['查询下周的空闲下午','每周三预留两小时写作时间']],
['gmail','Gmail','邮件搜索与回复','办公','p/gmail.svg',['按联系人和内容搜索邮件','撰写回复（发送需确认）','生成邮件摘要'],['列出未回复的邮件','礼貌地谢绝这个邀请']],
['trello','Trello','看板卡片与进度','办公','p/trello.svg',['新建卡片','移动卡片','查看停滞的任务'],['列出本周未更新的卡片','将会议结论创建为卡片']],
['slack','Slack','频道搜索与消息发送','办公','p/slack.svg',['搜索历史消息','发送消息（需确认）','生成频道摘要'],['总结今天的未读消息','将结论发送到项目频道']],
['drive','Google 云端硬盘','文件搜索与存储','办公','p/gdrive.svg',['按内容搜索文件','上传文件','修改共享权限（需确认）'],['查找去年的报价单','将表格保存到项目文件夹']],
['gitlab','GitLab','代码与合并请求','写代码','p/gitlab.svg',['读取仓库代码','创建合并请求','分析流水线失败原因'],['流水线卡在哪一步','为本次改动编写说明']],
['mysql','MySQL','数据查询与结构管理','写代码','p/mysql.svg',['用自然语言查询数据','编写和优化 SQL','修改表结构（需确认）'],['查询上周新注册用户数','分析这条查询的性能问题']],
['aliyun','阿里云','服务器、域名与账单','写代码','a/aliyun.svg',['查看服务器负载','管理域名解析','查看费用账单'],['分析本月费用构成','将网站部署到服务器']],
['jira','Jira','问题单查询与状态更新','写代码','p/jira.svg',['查看分配给我的问题单','更新进展','修改状态'],['列出未完成的问题单','将这个错误创建为问题单']],
['wxpay','微信支付','收款、订单查询与退款','开店','a/wxpay.svg',['创建收款码','查询订单支付状态','发起退款（需逐笔确认）'],['为这个订单生成收款码','统计今天的收款总额']],
['taobao','淘宝','订单、商品与评价管理','开店','a/taobao.svg',['查看今日订单','修改标题和价格（需确认）','撰写评价回复'],['统计今天未发货的订单','为差评撰写回复']],
['paypal','PayPal','海外收款与退款','开店','p/paypal.svg',['创建收款链接','查询付款记录','发起退款（需逐笔确认）'],['统计本周美元收款','向客户发送账单']],
['wechat','微信公众号','文章撰写、排版与草稿','内容','a/wechat.svg',['撰写和排版文章','保存到草稿箱','查看阅读和关注数据'],['将这篇文章按公众号格式排版','查看上月阅读量最高的文章']],
['xhs','小红书','笔记撰写与数据分析','内容','a/xhs.svg',['撰写标题和正文','生成封面图','查看笔记数据'],['将这段文字改写为小红书笔记','分析近期增长最快的笔记类型']],
['bili','哔哩哔哩','视频简介与数据分析','内容','a/bili.svg',['撰写标题和简介','总结弹幕内容','查看播放和关注数据'],['总结这期视频的弹幕','提供 5 个标题方案']],
['douyin','抖音','脚本撰写与数据分析','内容','a/douyin.svg',['撰写口播脚本','分析完播率','整理评论'],['撰写一条 30 秒脚本','汇总评论中的高频问题']],
['weibo','微博','微博撰写与热搜','内容','a/weibo.svg',['撰写微博（发布需确认）','筛选相关热搜','整理评论'],['查找与咖啡相关的热搜','将新品介绍写成微博']],
['zhihu','知乎','搜索与撰写回答','内容','a/zhihu.svg',['搜索高赞回答','撰写回答草稿','总结不同观点'],['汇总新手选购相机的建议','为这个问题撰写回答']],
['canva','Canva','模板设计与导出','设计','a/canva.svg',['推荐模板','替换文字和图片','导出图片'],['制作一张开业海报','将这张图改为横版']],
['trip','Trip.com','机票、酒店与火车票查询','生活','a/trip.svg',['查询机票和火车票','比较酒店价格','预订（需确认）'],['查询元旦飞三亚的最低价机票','查找西湖附近 500 元以内的酒店']],
['meituan','美团','商家搜索与外卖','生活','a/meituan.svg',['搜索附近商家','汇总商家评价','下单（需确认）'],['查找公司附近适合聚餐的餐厅','推荐清淡的午餐']],
['dianping','大众点评','商家口碑与人均消费','生活','a/dianping.svg',['比较商家评价','查看人均和招牌菜','预订座位（需确认）'],['推荐杭州评分最高的 5 家餐厅','查找周六晚可预订 8 人位的餐厅']],
['netease','网易云音乐','歌单创建与歌曲搜索','生活','a/netease.svg',['按风格推荐歌曲','创建歌单','查看年度听歌数据'],['创建一个驾车歌单','推荐适合写作的音乐']],
['douban','豆瓣','图书与影视评分','生活','a/douban.svg',['搜索图书和电影','查看评分和短评','添加到想看'],['推荐周末观看的电影','查找与《瓦尔登湖》类似的书']],
['maps','Google 地图','地点搜索与路线规划','生活','p/gmaps.svg',['搜索地点','计算通勤时间','规划多点路线'],['规划这 6 个景点的游览顺序','计算酒店到机场的时间']]]
const SK=[
['sheet','表格处理','合并、去重与汇总','table-2','#e1f2e8','#2a7a50',1],['web','网页制作','根据描述生成网页','app-window','#e2ecfb','#2b62b8',1],['read','文档解读','提取 PDF、Word 重点内容','file-text','#fdebe2','#c0592c',1],
['find','资料检索','联网检索并标注来源','globe','#e0f1f6','#1f7690',1],['ppt','演示文稿','生成可编辑的演示文稿','presentation','#fdf0d8','#a56a10',1],['mail','邮件撰写','撰写邮件，发送前确认','mail','#ebe7fa','#5a45b4'],
['img','图片整理','批量重命名、归类与压缩','images','#fbe5ee','#b03a6c',1],['tr','文档翻译','整份文档翻译，保留格式','languages','#e0f3f1','#20776d'],['mic','录音转写','录音转文字并提取要点','mic','#fde5e3','#bb3f34'],
['chart','图表制作','将数据生成图表','chart-column','#e2ecfb','#2b62b8'],['copy','文案撰写','标题、卖点与社交文案','pen-line','#fdebe2','#c0592c'],['meet','会议纪要','生成纪要与待办分工','notebook-pen','#ebe7fa','#5a45b4'],
['inv','发票识别','识别发票并录入表格','receipt-text','#fdf0d8','#a56a10'],['pdf','PDF 处理','合并、拆分与添加页码','file-stack','#fbe5ee','#b03a6c'],['calc','利润核算','核算成本、运费与平台费用','calculator','#e1f2e8','#2a7a50']]
const PS=[['pg_office','办公套件',['lark','ding','notion']],['pg_shop','电商套件',['alipay','shopify','wordpress']],['pg_code','开发套件',['github','chrome','supabase']]]
const plk=k=>PL.find(x=>x[0]==k),has=(k,d)=>S.pl[k]??!!d,mine=()=>PL.filter(x=>has(x[0],x[7])),mysk=()=>SK.filter(x=>has('s_'+x[0],x[6]))
const pic=(f,z=46)=>f[0]=='a'?`<img src="br/${f}" alt="" style="width:${z}px;height:${z}px;border-radius:${z*.27}px;flex:none">`:`<span class="tic" style="width:${z}px;height:${z}px;border-radius:${z*.28}px"><img src="br/${f}" alt="" style="width:${z*.56}px;height:${z*.56}px;object-fit:contain"></span>`
const skc=(x,z=46)=>`<span class="skc" style="width:${z}px;height:${z}px;border-radius:${z*.28}px;--a:${x[4]};--b:${x[5]}">${I(x[3],z*.48)}</span>`
const add=(on,k,t)=>on?`<span class="pls on" title="已添加">${I('check',17)}</span>`:`<button class="pls" title="添加 ${t}" aria-label="添加 ${t}" ${act('padd:'+k)}>${I('plus',18)}</button>`
const prow=(ic,k,t,d,r)=>`<div class="card r plc" role="button" tabindex="0" ${act('pdet:'+k)}>${ic}<div class="g" style="min-width:0"><b class="nw" style="display:block;font-size:16px">${t}</b><span class="m3 nw" style="display:block;font-size:13px;margin-top:1px">${d}</span></div>${r}</div>`
const g3=l=>`<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:13px">${l}</div>`
const none=t=>`<div class="c" style="height:380px;align-items:center;justify-content:center;gap:6px"><img src="img/bird_empty.png" height="150" alt=""><b style="font-size:16px;margin-top:8px">${t}</b><span class="m3">请尝试其他关键词</span></div>`
const CT=['全部','办公','写代码','开店','内容','设计','生活'],CTS={写代码:'开发',开店:'电商'},CTN={办公:'办公协作',写代码:'开发工具',开店:'电商经营',内容:'内容创作',设计:'设计',生活:'生活服务'},inC=c=>PL.filter(x=>x[3]==CT[c])
const sgrid=()=>{const v=S.sg.pv||0,q=S.fq.toLowerCase(),hit=x=>!q||(x[1]+x[2]).toLowerCase().includes(q),pr=(x,r)=>prow(pic(x[4]),x[0],x[1],x[2],r??add(has(x[0],x[7]),x[0],x[1])),sr=(x,r)=>prow(skc(x),'s_'+x[0],x[1],x[2],r??add(has('s_'+x[0],x[6]),'s_'+x[0],x[1]))
 if(q){const a=PL.filter(hit),b=SK.filter(hit);return a.length+b.length?`${a.length?`${sech('插件')}${g3(a.map(x=>pr(x)).join(''))}`:''}${b.length?`<div style="height:${a.length?24:0}px"></div>${sech('技能')}${g3(b.map(x=>sr(x)).join(''))}`:''}`:none('未找到相关结果')}
 if(v==2){const a=mine(),b=mysk();return `${sech('插件')}${a.length?g3(a.map(x=>pr(x,sww('pl_'+x[0],1))).join('')):`<div class="card m3" style="padding:22px">暂无插件</div>`}<div style="height:26px"></div>${sech('技能')}${b.length?g3(b.map(x=>sr(x,sww('sk_'+x[0],1))).join('')):`<div class="card m3" style="padding:22px">暂无技能</div>`}`}
 if(v==1)return g3(SK.map(x=>sr(x)).join(''))
 const c=S.sg.pc||0,tabs=`<div class="r ctb" style="margin:0 0 14px -6px">${CT.map((t,k)=>`<button class="${k==c?'on':''}" ${act('pcat:'+k)}>${CTS[t]||t}</button>`).join('')}</div>`
 if(c)return tabs+g3(inC(c).map(x=>pr(x)).join(''))
 return `${tabs}${g3(PS.map(([f,t,l],k)=>{const all=l.every(i=>has(i,plk(i)[7]));return `<div class="pst im" style="background-image:url(img/${f}.jpg)"><b>${t}</b><div class="r" style="gap:7px;margin-top:9px">${l.map(i=>`<button title="${plk(i)[1]}" aria-label="${plk(i)[1]}" ${act('pdet:'+i)}>${pic(plk(i)[4],30)}</button>`).join('')}</div>${all?`<span class="b">${I('check',16)}已添加</span>`:`<button class="b" ${act('pset:'+k)}>全部添加</button>`}</div>`}).join(''))}
 ${CT.slice(1).map((t,i)=>{const L=inC(i+1);return `<div class="r" style="height:32px;margin:26px 0 10px;padding-left:3px"><button class="r mor" ${act('pcat:'+(i+1))}><h2>${CTN[t]||t}</h2>${I('chevron-right',18)}</button></div>${g3(L.slice(0,6).map(x=>pr(x)).join(''))}`}).join('')}`}
P.skill=()=>shell(`${hdr('技能插件',`${find('搜索插件和技能',230)}<button class="b p" style="height:36px" data-dd="addp" aria-haspopup="menu">${I('plus',17)}自定义${I('chevron-down',15)}</button>`,`<span style="margin-left:14px">${seg(['插件','技能','我的'],0,'pv')}</span>`)}<div class="a scr" id="sgrid" data-k="sg${S.sg.pv||0}" style="left:0;right:0;top:66px;bottom:0;padding:10px 24px 28px">${sgrid()}</div>`)
O.pdet=()=>{const s=S.pd.startsWith('s_'),x=s?SK.find(v=>'s_'+v[0]==S.pd):plk(S.pd),on=has(S.pd,s?x[6]:x[7]),can=s?SKC[x[0]]||[x[2]]:x[5],ask=s?[SKA[x[0]]||'使用“'+x[1]+'”处理文件']:x[6]
 return `<div class="dim" data-close></div><div class="a mod" style="left:390px;top:150px;width:660px;padding:30px 32px 28px"><button class="mx" title="关闭 Esc" data-close>${I('x',19)}</button><div class="r" style="gap:20px;align-items:center">${s?skc(x,74):pic(x[4],74)}<div class="g"><h1 style="font-size:24px">${x[1]}</h1><span class="m" style="font-size:15px">${x[2]}</span></div></div>
 <h2 style="margin:28px 0 10px;font-size:16px">支持的功能</h2>${can.map(t=>`<div class="r" style="gap:11px;min-height:36px;font-size:15px"><span class="ok">${I('check',17)}</span>${t}</div>`).join('')}
 <h2 style="margin:22px 0 11px;font-size:16px">示例</h2><div class="c" style="gap:9px">${ask.map(t=>`<button class="r asq" ${act('ask:'+t)}><span class="g" style="text-align:left">${t}</span>${I('arrow-up-right',17)}</button>`).join('')}</div>
 <div class="r" style="margin-top:28px;gap:10px">${on?`<span class="r ok" style="gap:7px;font-weight:500">${I('circle-check',18)}已添加</span><span class="g"></span><button class="b" style="height:40px" ${act('prm:'+S.pd)}>移除</button>`:`<span class="g"></span><button class="b p" style="height:44px;padding:0 26px;font-size:15px" ${act('padd:'+S.pd)}>添加</button>`}</div></div>`}
const SKC={sheet:['合并多个表格','去除重复项、标记空值','计算总数、平均值和占比'],web:['根据描述生成网页','适配电脑和手机','支持对话修改样式'],read:['批量读取文件','提取重点和风险项','标注所在页码'],find:['检索最新信息','逐条标注来源','提示信息冲突'],ppt:['根据文字生成演示文稿','自动配图、排版并撰写讲稿','导出为 PPT 文件'],mail:['匹配个人写作风格','生成长邮件摘要','发送前需确认'],img:['按时间和地点重命名','自动归类到文件夹','无损压缩']}
const SKA={sheet:'合并 D 盘中的订单表',web:'制作一个陶艺课预约网页',read:'列出这份合同的风险条款',find:'分析 5 家同行的定价',ppt:'将这段内容制作成 6 页演示文稿',mail:'回复这封邮件，将会议推迟到下周',img:'将相机照片按日期归类',tr:'将这份说明书翻译成英文',mic:'提取这段录音的要点',chart:'将上月销售数据生成图表',copy:'为新品撰写 5 个标题',meet:'将今天的会议整理为纪要',inv:'将这些发票录入表格',pdf:'合并这几份 PDF',calc:'计算这件商品售价 99 元时的利润'}

// 自动任务：上面是自己的，中间是推荐任务，点一下就填好，改两笔就能用
const FQ=['每天','工作日','每周','每月'],WD=['一','二','三','四','五','六','日']
const RC=[
['news','每日资讯','工作','精选行业资讯，附原文链接','检索与我所在行业相关的新闻，精选 5 条，每条一句话概括并附原文链接。',0,'8:30'],
['plan','每日日程','工作','汇总日历与待办，按优先级排序','读取我的日历和待办，按优先级排列今天的事项，并提示时间冲突。',1,'8:00'],
['prep','会议准备','工作','会前 1 小时整理会议资料','会议开始前 1 小时，列出上次会议结论、相关文件和待讨论的问题。',1,'9:00'],
['week','每周周报','工作','汇总本周工作并生成周报','汇总本周完成的任务和文件，生成一页周报，发送前由我确认。',2,'17:00',4],
['review','差评提醒','电商','识别新差评并撰写回复草稿','筛选店铺新增差评，分析原因并逐条撰写回复，由我确认后发送。',0,'10:00'],
['stock','库存预警','电商','列出库存不足的商品','分析库存表，列出三天内将售罄的商品，并计算建议补货量。',0,'18:00'],
['bill','每日对账','电商','核对收款与订单','核对今天的收款与订单，标记不一致的记录并说明原因。',0,'23:00'],
['story','睡前故事','生活','3 分钟读完，附插画','为 5 岁孩子创作一个 3 分钟的睡前故事，风格温和，附一张插画。',0,'20:30'],
['word','每日单词','学习','5 个新单词，附例句','每天提供 5 个新单词及例句，并复习前一天的内容。',0,'7:30'],
['hist','历史上的今天','学习','每天一则历史事件','从科技、电影、音乐领域选取一则历史上的今天，简要介绍并附图。',0,'7:50'],
['rain','天气提醒','生活','天气、穿衣与带伞建议','查询今天的天气，提供穿衣和带伞建议。',0,'7:00'],
['mom','家人联系提醒','生活','每周提醒，附聊天话题','提醒我给父母打电话，附当地天气和两个聊天话题。',2,'10:00',6],
['tidy','文件整理','系统','按类型归类，执行前确认','将下载文件夹按类型和月份归类，无法判断的文件由我确认。',2,'21:00',6],
['clean','磁盘清理','系统','查找大文件和重复文件','查找大文件和重复文件并列表展示，由我确认后删除。',3,'20:00'],
['night','夜间测试','系统','自动运行测试并分析失败原因','运行项目测试，如有失败，分析原因并在早上汇报。',0,'2:00'],
['bday','生日提醒','生活','提前 3 天提醒，附礼物建议','家人朋友生日前 3 天提醒我，并推荐三种礼物。',0,'9:00'],
['check','体检提醒','生活','时间、证件与空腹要求','体检前一天提醒我到达时间、所需证件和禁食时间。',3,'20:00'],
['wall','每周壁纸','生活','根据照片生成新壁纸','每周一根据我家猫的照片，生成一张不同画风的手机壁纸。',2,'8:00',0]]
const RU={plan:['lark'],review:['chrome'],bill:['alipay'],night:['github'],week:['lark'],prep:['lark','tmeet'],mom:[]}
const RT=['全部','工作','电商','系统','学习','生活']
const fr=a=>a.f==2?'每周'+WD[a.d||0]:a.f==3?'每月 1 日':FQ[a.f]
// 自动任务问的那一题停在“每日销售报表”上；没答之前到点不再开始，记录里写明
S.auw=null
const aud=()=>{const w=S.auw,R=AUD.filter(x=>x[5]||!S.nod);if(!w)return R;const s=w.st=='ask'?['qst','待回答']:w.st=='run'?['run','进行中']:['wait','已停止'],q=[w.skip?'昨天 9:00':'今天 9:00','每日销售报表',...s,'','p-sale'],o=R.filter(x=>x[5]!='p-sale'),i=o.findIndex(x=>x[0]=='今天 8:30');o.splice(w.skip?i+1:i,0,q);if(w.skip)o.splice(i,0,['今天 9:00','每日销售报表','wait','未运行，上次待回答','','-']);return o}
const auc=(a,i)=>`<div class="card auc" role="button" tabindex="0" data-k="au${a.k}" ${act('aed:'+i)}><div class="r">${a.img?`<span class="im" style="width:40px;height:40px;border-radius:12px;background-image:url(img/at_${a.img}.jpg);background-size:auto 150%"></span>`:`<span style="width:40px;height:40px;border-radius:12px;background:${PD[a.k].c};color:#22375a;display:grid;place-items:center">${I(PD[a.k].i,20)}</span>`}<span class="g"></span><button class="sw ${a.on?'on':''}" aria-label="${a.t}" ${act('asw:'+i)}></button></div><div class="r" style="align-items:baseline;gap:8px;margin-top:14px;${a.on?'':'opacity:.72'}"><b style="font-size:24px;font-weight:600;letter-spacing:.2px">${a.h}</b><span class="m s">${fr(a)}</span>${a.k=='sale'&&S.auw?.st=='ask'?`<span class="g"></span><button class="wt" ${go('p-sale')}>待回答</button>`:''}</div><span class="nw" style="font-size:15px;${a.on?'':'opacity:.72'}">${a.t}</span></div>`
const rcc=(x,k)=>{const i=S.au.findIndex(a=>a.img==x[0]),on=i>=0;return `<div class="card r rcc" role="button" tabindex="0" ${/^(news|tidy)$/.test(x[0])?act('bpre:'+x[0]):on?act('aed:'+i):act('rec:'+k)}><span class="rcp" style="background-image:url(img/at_${x[0]}.jpg)"></span><div class="g" style="min-width:0"><b class="nw" style="display:block;font-size:16px">${x[1]}</b><span class="m3 nw" style="display:block;font-size:13px;margin-top:1px">${x[3]}</span></div><span class="pls ${on?'on':''}" title="${on?'已添加':'加上'}">${I(on?'check':'plus',18)}</span></div>`}
const AUD=[['今天 19:40','每周壁纸','you','待确认','',''],['今天 9:00','每日销售报表','ok','已完成','¥0.31','p-sale'],['今天 8:30','昨日订单检查','ok','2 笔订单待退款','¥0.12','p-order'],['昨天 3:00','夜间测试','you','运行满 1 小时，已暂停','¥0.52','hour'],['昨天 22:30','备份照片','ok','已备份 86 张','¥0.04','p-photo'],['12 月 18 日','竞品价格监测','err','网络中断','¥0.21','p-price']]
P.auto=()=>{const c=S.sg.rt||0;return shell(`${hdr('自动任务',`<button class="b p" style="height:36px" ${act('newauto')}>${I('plus',17)}新建任务</button>`)}
<div class="a scr" data-k="au" style="left:0;right:0;top:66px;bottom:0;padding:10px 24px 28px">${S.au.length?`<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:14px">${S.au.map(auc).join('')}</div>`:`<div class="r" style="height:156px;justify-content:center;gap:22px"><img src="img/ic_time.png" height="128" alt=""><div><b style="font-size:18px;display:block">暂无自动任务</b><span class="m">从推荐任务开始，或新建任务</span></div></div>`}
<div class="r" style="margin:22px 0 12px;height:36px;gap:16px"><h2 style="font-size:18px">推荐任务</h2>${seg(RT,0,'rt')}</div>
${g3(RC.map((x,k)=>!c||x[2]==RT[c]?rcc(x,k):'').join(''))}
${S.au.length?`<div style="margin-top:26px">${sech('执行记录')}</div><div class="card" style="overflow:hidden">${aud().map(([h,t,k,r,m,g])=>`<div class="row" style="height:64px;padding:0 16px 0 22px"><span class="m" style="width:112px">${h}</span><b style="width:230px;font-size:16px">${t}</b><span class="g">${g=='hour'&&S.nhr?st('run','进行中'):st(k,r)}</span><span class="m3 s" style="width:70px">${m}</span>${k=='err'?`<button class="b" style="height:36px" ${act('run:price')}>继续</button>`:g=='hour'?S.nhr?'':`<button class="b" style="height:36px" ${act('nhr')}>继续</button>`:g=='-'?'':k=='qst'?`<button class="b p" style="height:36px" ${go(g)}>回答</button>`:g?`<button class="b" style="height:36px" ${go(g)}>查看</button>`:`<button class="b q" style="height:36px" ${act('nodno')}>跳过</button><button class="b p" style="height:36px;margin-left:-8px" ${act('nod')}>确认</button>`}</div>`).join('')}</div>`:''}</div>`)}
S.pl={};S.pd='';S.ae=null
S.au=[{k:'order',t:'昨日订单检查',say:'检查昨天的订单，筛选待退款和未发货的订单。',f:1,h:'8:30',on:1},{k:'sale',t:'每日销售报表',say:'将昨天的销售数据生成一页报表，并与前一天对比。',f:0,h:'9:00',on:1},{k:'photo',t:'备份照片',say:'将手机新照片备份到 E 盘。',f:0,h:'22:30',on:1},{k:'price',t:'竞品价格监测',say:'监测 8 家同行的价格，标记变动。',f:2,d:4,h:'18:00',on:0}]
const TO=[['folder','保存到本机'],['message-circle','发到飞书']]
O.aed=()=>{const a=S.ae,nw=a.i==null;return `<div class="dim" data-close></div><div class="a mod" role="dialog" aria-label="${nw?'新建任务':'编辑任务'}" style="left:390px;top:${a.f==2?36:60}px;width:660px;overflow:hidden"><div class="im" style="height:184px;background-image:url(img/${a.img?'at_'+a.img:'hero_c'}.jpg);background-position:50% ${a.img?38:82}%;position:relative">${a.rst?`<span class="aedr">已恢复未完成的内容<button ${act('aeclr')}>清空</button></span>`:''}</div><button class="mx" title="关闭 Esc" data-close>${I('x',19)}</button><div class="c" style="padding:22px 30px 26px">
<input data-ae="t" class="aet" aria-label="任务名称" placeholder="任务名称" value="${a.t}">
<span class="ael">任务内容</span><div class="aeb"><textarea data-ae="say" class="aes" aria-label="任务内容" placeholder="描述需要执行的任务">${a.say}</textarea><div class="r" style="gap:8px">${(a.u||[]).map(k=>{const x=plk(k),on=has(k,x[7]);return `<span class="r use">${pic(x[4],24)}${x[1]}${on?`<button title="移除 ${x[1]}" aria-label="移除 ${x[1]}" ${act('aun:'+k)}>${I('x',14)}</button>`:`<button class="lk" ${act('padd:'+k)}>连接</button>`}</span>`}).join('')}${dd('use','添加插件',I('puzzle',16),'background:none')}<span class="g"></span>${dd('av',NM[a.v||'ds'],lo(a.v||'ds',17),'background:none')}</div></div>
<span class="ael">执行时间</span><div class="r" style="gap:12px"><span class="seg">${FQ.map((t,k)=>`<button class="${k==a.f?'on':''}" ${act('af:'+k)}>${t}</button>`).join('')}</span><span class="r stp"><button title="提前 30 分钟" aria-label="提前 30 分钟" ${act('atm:-30')}>${I('minus',16)}</button><b>${a.h}</b><button title="推后 30 分钟" aria-label="推后 30 分钟" ${act('atm:30')}>${I('plus',16)}</button></span></div>${a.f==2?`<div class="r" style="gap:7px;margin-top:11px">${WD.map((t,k)=>`<button class="wd ${k==(a.d||0)?'on':''}" ${act('awd:'+k)}>${t}</button>`).join('')}</div>`:''}
<span class="m3" style="font-size:13px;margin:10px 0 0 2px">执行时电脑需保持开机，错过的任务将在开机后补充执行。</span><span class="ael" style="margin-top:16px">完成后</span><div class="r" style="gap:12px"><span class="seg">${TO.map(([i,t],k)=>`<button class="${k==(a.to||0)?'on':''}" ${act('ato:'+k)}>${I(i,16)}${t}</button>`).join('')}</span></div>
<div class="r" style="gap:10px;margin-top:26px">${nw?'':`<button class="b q err" style="height:44px;padding:0 10px" ${act('adel')}>删除</button>`}<span class="g"></span><button class="b" style="height:44px;padding:0 18px" ${act('atry')}>${I('play',16)}试运行</button><button class="b p" style="height:44px;padding:0 26px;font-size:15px" ${act('asave')}>${nw?'创建':'保存'}</button></div></div></div>`}
// 这两页的按钮，办完返回 true
function plugAct(a){const [v,id]=a.split(':'),q=S.ae,s=id?.startsWith?.('s_'),nm=()=>(s?SK.find(x=>'s_'+x[0]==id):plk(id))[1]
 if(v=='pdet'){S.pd=id;S.pop='pdet';draw();return 1}
 if(v=='padd'||v=='prm'){const on=v=='padd';S.pl[id]=on;if(!on)S.pop='';draw();S.back=()=>S.pl[id]=!on;toast(on?(s?`已添加“${nm()}”|撤销`:`请在${nm()}中完成授权|撤销`):`已移除${nm()}|撤销`);return 1}
 if(v=='pset'){const o={...S.pl};PS[id][2].forEach(k=>S.pl[k]=true);draw();S.back=()=>S.pl=o;toast(`已添加 3 个插件|撤销`);return 1}
 if(v=='ask'||a=='mksk'){S.txt=v=='ask'?a.slice(4):'创建一个技能，用于';S.pop='';S.fo='#ask';to(HV);return 1}
 if(v=='pcat'){S.sg.pc=+id;draw();const e=$('#sgrid');if(e)e.scrollTop=0;return 1}
 if(v=='rec'){const x=RC[id];S.ae={k:x[0],img:x[0],t:x[1],say:x[4],f:x[5],h:x[6],d:x[7]||0,u:RU[x[0]]||[]};S.pop='aed';draw();return 1}
 if(a=='aeclr')S.ae0=null;if(a=='newauto')$('.toast')?.remove();
 if(a=='newauto'||a=='aeclr'){S.ae=S.ae0?{...S.ae0,rst:1}:{k:'n'+S.au.length,t:'',say:'',f:0,h:'9:00',d:0,bl:1};S.pop='aed';S.fo='.aes';draw();return 1}
 if(v=='aed'){S.ae={...S.au[id],i:+id};S.pop='aed';draw();return 1}
 if(v=='asw'){const x=S.au[id];x.on=x.on?0:1;draw();S.back=()=>x.on=x.on?0:1;toast(x.on?`已启用，${fr(x)} ${x.h} 执行|撤销`:`已停用 ${x.t}|撤销`);return 1}
 if(v=='af'){q.f=+id;draw();return 1} if(v=='awd'){q.d=+id;draw();return 1} if(v=='ato'){q.to=+id;draw();return 1}
 if(v=='aun'){q.u=q.u.filter(x=>x!=id);draw();return 1}
 if(v=='atm'){let [h,m]=q.h.split(':').map(Number),t=(h*60+m+ +id+1440)%1440;q.h=(t/60|0)+':'+String(t%60).padStart(2,'0');draw();return 1}
 if(a=='atry'){toast('正在试运行|取消');return 1}
 if(a=='adel'){const o=S.au;S.au=S.au.filter((_,i)=>i!=q.i);S.pop='';draw();S.back=()=>S.au=o;toast(`已删除 ${q.t}|撤销`);return 1}
 if(a=='asave'){if(!q.say.trim()){$('.aes').focus();toast('请输入任务内容');return 1}const o=S.au,x={...q,t:q.t.trim()||q.say.trim().slice(0,8),on:q.i==null?1:q.on};delete x.i;if(!x.img&&!PD[x.k])x.img='plan';if(q.i==null)S.ae0=null;S.au=q.i==null?[...S.au,x]:S.au.map((y,i)=>i==q.i?x:y);S.pop='';draw();S.back=()=>S.au=o;toast(q.i==null?`已创建，${fr(x)} ${x.h} 首次执行|撤销`:'已保存|撤销');return 1}}
DD.addp=()=>['对话创建技能','从文件夹导入','连接 MCP 服务']
DD.use=()=>[...mine().filter(x=>!(S.ae?.u||[]).includes(x[0])).map(x=>x[1]),'更多插件']
// 菜单里选了什么；办完返回 true
function plugPick(k,v){if(k=='av'){S.ae.v=v;S.dd=null;draw();return 1}if(k=='addp'){S.dd=null;if(/^对话创建/.test(v)){doit('mksk')}else{draw();toast(/文件夹/.test(v)?'选择包含技能的文件夹':'请输入 MCP 服务地址')}return 1}
 if(k=='use'){S.dd=null;const x=PL.find(y=>y[1]==v);if(x)S.ae.u=[...(S.ae.u||[]),x[0]];else{S.sg.pv=0;to('skill');return 1}S.ae.dirt=1;draw();return 1}}
