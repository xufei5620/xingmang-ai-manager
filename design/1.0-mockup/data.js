// 每个项目一份自己的内容。点哪个项目，看到的就是哪个项目
const N=(a,t,k,p,s,log)=>({a,t,k,p,s,log})
const PD={
tao:{t:'陶艺课预约',i:'calendar-check',c:'#f3ebdd',dir:'D:\\项目\\陶艺课预约',m:'刚刚',left:'约剩 6 分钟',use:'1.86',web:1,ask:'制作一个陶艺课预约网页，支持在线选择时间',
 step:[3,6],
 n:[N('gk','同行调研','ok',1,'已完成',['m调研其他陶艺店的预约方式','o已分析 9 家店的预约页面','o用户最关注剩余名额和改期功能','o已生成 同行调研.md']),
 N('cc','页面开发','run',.66,'4 / 6 步',['m根据 同行调研.md 开发页面','o已创建 page.tsx','o首页、课程、作品页已完成','o已在每个时段显示剩余名额','','m适配移动端','o已适配，手机端每行显示两个时段','r正在添加改期功能']),
 N('cx','预约功能','you',.8,'待确认',['m分析项目结构并给出实现方案','o已读取 14 个文件','o分三步实现：时段管理、预约、满员校验','','m支持选择时段后预约','o已创建 booking.ts、slots.ts','o测试预约 3 次，全部成功','','m添加满员校验并重新运行测试','o满员时段不可预约，并提示用户','o新增 6 项测试，12 项全部通过','','m预约成功后发送短信提醒','o已在 sms.ts 中编写短信模板']),
 N('ag','功能测试','wait',0,'等待中',['w等待前置任务完成'])],
 pl:['同行调研','确定页面设计','页面开发','预约功能','改期功能','移动端测试'],say:[['19:32','已分析 9 家店铺。用户最关注剩余名额和改期功能。'],['19:43','页面已可预览。每个时段显示剩余名额，满员后不可预约。']],
 f:[['booking.ts',5,1,12,` export function seatsLeft(slot: Slot) {
-  return slot.total
+  const booked = slot.bookings.length
+  return Math.max(0, slot.total - booked)
 }
 
 export async function book(slot: Slot) {
+  if (seatsLeft(slot) === 0) {
+    return { ok: false, reason: '已约满' }
+  }
   await save(slot)
   return { ok: true }
 }`],['slots.ts',28,4,1,` export interface Slot {
   start: string
+  total: number
+  bookings: Booking[]
 }
 
-export const slots = []
+export const slots: Slot[] = [
+  slot('10:00', 4),
+  slot('14:00', 4),
+  slot('16:30', 6),
+  slot('19:00', 4)
+]`],['page.tsx',64,12,30,` export function Times({ slots }) {
   return slots.map((slot) => (
-    <button>{slot.start}</button>
+    <button disabled={seatsLeft(slot) === 0}>
+      <b>{slot.start}</b>
+      <small>还剩 {seatsLeft(slot)} 位</small>
+    </button>
   ))
 }`],['sms.ts',19,0,1,`+export function remind(name: string, start: string) {
+  return '【陶艺时间】' + name + '，您已预约 ' + start
+}
+
+export async function send(phone: string, text: string) {
+  // 安装组件后启用短信发送
+}`],['booking.test.ts',47,0,1,`+it('stops when the class is full', async () => {
+  const slot = fullSlot()
+  const result = await book(slot)
+  expect(result.ok).toBe(false)
+  expect(result.reason).toBe('已约满')
+})`]],dirs:['images','tests']},
sale:{t:'每日销售报表',i:'chart-column',c:'#e4ecf6',dir:'D:\\项目\\销售报表',m:'2 分钟前',left:'约剩 3 分钟',use:'0.74',ask:'每天早上生成前一天的销售报表',step:[2,6],
 n:[N('cx','数据汇总','ok',1,'已完成',['m汇总昨天的销售数据','o已读取 订单.xlsx，共 41 单','o销售额 ¥2,386，退款 2 单','o与收款记录一致']),N('cc','生成图表','run',.5,'3 / 6 步',['m根据数据生成报表','o已生成近 7 天柱状图','o已生成核心指标','r正在生成热销排行'])],
 pl:['读取昨日订单','核对收款记录','生成报表','数据校验','保存到文件夹','设置自动任务'],say:[['19:40','昨日共 41 单，销售额 ¥2,386，退款 2 单，与收款记录一致。'],['19:44','指标和图表已完成，正在生成热销排行。']],
 f:[['汇总.csv',7,0,1,`+日期,销售额,订单,退款
+12-17,1420,26,0
+12-18,1980,35,1
+12-19,1260,22,0
+12-20,2140,38,1
+12-21,2610,46,0
+12-22,2386,41,2`],['报表.html',64,0,1,`+<h1>12 月 22 日 销售报表</h1>
+<section class="numbers">
+  <b>¥2,386</b>
+  <b>41 单</b>
+  <b>退 2 单</b>
+</section>`]],dirs:['以前的报表']},
price:{t:'竞品价格表',i:'tag',c:'#e9e8f3',dir:'D:\\项目\\价格表',m:'20 分钟前',left:'',use:'0.21',ask:'查询 4 家同行的价格并生成对比表',step:[2,6],
 n:[N('gk','价格查询','err',.34,'网络中断',['m查询 4 家同行的价格','o云上茶器，已获取 5 项','o老陶家，已获取 5 项','e网络中断，第 3 家未完成']),N('cc','生成表格','wait',0,'等待中',['w等待价格查询完成'])],
 pl:['确定商品清单','查询第 1、2 家','查询第 3、4 家','价格对比','标记差异','导出表格'],say:[['19:20','已获取前两家的价格，可在右侧查看。']],
 f:[['价格表.csv',6,0,1,`+商品,我们,云上茶器,老陶家
+手冲壶,168,175,159
+公道杯,58,62,55
+茶叶罐,96,99,108
+小碗,38,42,36
+花瓶,128,139,120`]],dirs:[]},
order:{t:'订单表格',i:'table-2',c:'#e4ecf6',dir:'D:\\项目\\订单表格',m:'今天',left:'',use:'0.38',ask:'合并 D 盘中的订单表并去重',step:[6,6],
 n:[N('ds','合并表格','ok',1,'已完成',['m合并 D 盘中的订单表','o找到 3 张订单表','o已合并，共 330 行']),N('cx','去重和核对','ok',1,'已完成',['m去重并核对金额','o已移除 18 行重复数据，剩余 312 行','o金额与原表一致'])],
 pl:['读取 3 张表','统一列格式','合并表格','去重','核对金额','保存到 D 盘'],say:[['18:12','已合并 3 张表，共 330 行。'],['18:20','已移除 18 行重复数据，剩余 312 行，金额核对一致。']],
 f:[['订单合并.xlsx',312,0,1,`+12-23  小满  手冲壶    ¥268
+12-23  阿树  公道杯    ¥136
+12-22  林夏  茶具套装  ¥520
+12-22  老周  小碗      ¥88`],['重复的.xlsx',0,18,1,`-12-22  林夏  茶具套装  ¥520
-12-21  可可  花瓶      ¥312
-12-20  木子  茶叶罐    ¥205`]],dirs:['原来的表']},
book:{t:'记账小工具',i:'wallet',c:'#f3ebdd',dir:'D:\\项目\\记账小工具',m:'昨天',left:'',use:'0.92',ask:'记账工具启动时闪退，请定位原因并修复',step:[4,4],
 n:[N('cx','问题定位','ok',1,'已完成',['m定位启动闪退的原因','o已复现闪退','o原因：空月份导致计算异常']),N('cc','修复与验证','ok',1,'已完成',['m修复并验证','o空月份按 0 处理','o重启 10 次，运行正常'])],
 pl:['复现问题','定位原因','修复代码','重启验证'],say:[['昨天 15:08','已定位：上月无记录时计算异常。'],['昨天 15:21','已修复，重启 10 次运行正常。']],
 f:[['summary.ts',4,1,8,` export function monthTotal(items: Item[]) {
-  return items.map(cost).reduce(add)
+  if (items.length === 0) {
+    return 0
+  }
+  return items.map(cost).reduce(add, 0)
 }`],['summary.test.ts',5,0,1,`+it('returns zero for an empty month', () => {
+  expect(monthTotal([])).toBe(0)
+})`]],dirs:['src']},
photo:{t:'照片整理',i:'images',c:'#e6eef0',dir:'E:\\照片\\杭州',m:'昨天',left:'',use:'0.55',ask:'将杭州的照片按地点和时间重命名',step:[3,3],
 n:[N('cc','地点识别','ok',1,'已完成',['m识别每张照片的拍摄地点','o已分析 86 张','o已归类为西湖、灵隐寺、河坊街']),N('cx','重命名','ok',1,'已完成',['m按地点和时间重命名','o已重命名 86 张','o已备份原文件名，可随时还原'])],
 pl:['识别地点','归类文件夹','重命名'],say:[['昨天 11:02','已分析 86 张照片，归类为西湖、灵隐寺、河坊街。'],['昨天 11:05','重命名已完成。原文件名已备份，可随时还原。']],
 f:[['重命名清单.txt',86,86,1,`-IMG_0231.jpg
+西湖-早上-01.jpg
-IMG_0232.jpg
+西湖-早上-02.jpg
-IMG_0305.jpg
+灵隐寺-01.jpg
-IMG_0306.jpg
+灵隐寺-02.jpg`]],dirs:['西湖','灵隐寺','河坊街']},
sign:{t:'活动报名表',i:'clipboard-list',c:'#e9e8f3',dir:'D:\\项目\\报名表',m:'12 月 18 日',left:'',use:'0.31',web:1,ask:'制作一份周末活动报名表，支持手机填写',step:[3,3],
 n:[N('ds','制作报名表','ok',1,'已完成',['m制作支持手机填写的报名表','o包含姓名、电话、人数 3 项','o提交后显示报名成功']),N('cc','填写测试','ok',1,'已完成',['m测试填写流程','o测试 5 次，全部提交成功'])],
 pl:['确定表单字段','生成网页','填写测试'],say:[['12 月 18 日','报名表已完成，共 3 项。测试提交 5 次，全部成功。']],
 f:[['报名表.html',72,0,1,`+<h1>周末陶艺体验</h1>
+<label>姓名 <input name="name"></label>
+<label>电话 <input name="phone"></label>
+<label>参加人数 <input name="count"></label>
+<button>报名</button>`]],dirs:[]},
shop:{t:'小店官网',i:'globe',c:'#e6eef0',dir:'D:\\项目\\小店官网',m:'12 月 15 日',left:'',use:'2.40',web:1,ask:'为香水店制作官网',step:[5,5],
 n:[N('cc','网页开发','ok',1,'已完成',['m为香水店制作官网','o首页和 3 个商品页已完成']),N('ds','图片配置','ok',1,'已完成',['m选择合适的图片','o已使用文件夹中的 4 张图片']),N('cx','功能测试','ok',1,'已完成',['m测试全部按钮','o电脑和手机端均正常'])],
 pl:['首页开发','商品页开发','配置图片','桌面端测试','移动端测试'],say:[['12 月 15 日','首页和 3 个商品页已完成，使用了文件夹中的 4 张图片。'],['12 月 15 日','桌面端和移动端测试通过。']],
 f:[['index.html',120,8,1,`-<h1>欢迎光临</h1>
+<h1>夏天，装进瓶子里</h1>
+<p>淡雅橙花香，持久留香。</p>
+<a href="/shop">查看商品</a>`],['style.css',44,0,1,`+.hero {
+  background: #f8b48e;
+  border-radius: 20px;
+}`]],dirs:['images']}}
// 项目现在的样子：在做、等你、出错、停着、做好了
const sta=id=>{if(qon(id)&&!(id=='new'&&S.nw?.tm)){const x=PD[id]?.step||[0,0];return {k:'you',t:'待回答',s:x[0],n:x[1],h:'待回答'}}if(id=='new')return S.nw?.q?{...f1sta(),s:0,n:0,h:''}:S.nw?.nd?{k:'you',t:'待选择文件夹',s:0,n:0,h:''}:S.nw?.tm&&S.tm?{...tsta(),s:0,n:0,h:''}:S.ov.new=='stop'?{k:'wait',t:'已停止',s:0,n:0,h:''}:{k:'run',t:'进行中',s:0,n:0,h:''};const d=PD[id],[s,n]=d.step,o=S.ov[id],a=d.n.find(x=>x.k!='ok')||d.n[0]
 if(o=='pause')return {k:'wait',t:`已暂停`,s,n,h:''}
 if(o=='stop')return {k:'wait',t:'已停止',s,n,h:''}
 if(id=='tao')return S.asked?{k:'run',t:'进行中',s,n,h:d.left}:{k:'you',t:'待确认',s,n,h:'待确认'}
 if(id=='sale')return {k:'run',t:'进行中',s,n,h:d.left}
 if(id=='price')return o=='run'?{k:'run',t:'进行中',s,n,h:'约剩 4 分钟'}:{k:'err',t:`${CKT[S.cut.price?.k||'off']}`,s,n,h:''}
 return {k:'ok',t:'已完成',s:n,n,h:''}}
const ainfo=(id,x)=>{const o=S.ov[id]||S.ov[id+x.a];if(x.k=='ok'||x.k=='wait')return {k:x.k,s:x.s};if(o=='pause'||o=='stop')return {k:'wait',s:o=='pause'?'已暂停':'已停止'};if(id=='tao'&&x.a=='cx'&&S.asked)return {k:'run',s:S.asked=='no'?'页面提醒':'安装组件'};if(id=='price'&&o=='run')return {k:'run',s:'第 3 家'};return {k:x.k,s:x.s}}
