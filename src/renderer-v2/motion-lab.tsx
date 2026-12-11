import { useEffect, useState } from 'react'
import {
  Bell,
  Check,
  CreditCard,
  Download,
  FolderOpen,
  Home,
  Info,
  Layers,
  Moon,
  Puzzle,
  RotateCcw,
  Send,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Zap,
} from 'lucide-react'
import {
  AnimatedMoney,
  Button,
  Card,
  ChoiceMenu,
  Dialog,
  Drawer,
  Input,
  Logo,
  Menu,
  MotionRoot,
  Pill,
  Popover,
  Progress,
  Segment,
  Select,
  ShinyText,
  Skeleton,
  Switch,
  Tabs,
  ToastProvider,
  ToolCard,
  Tooltip,
  m,
  resolveMotionSpring,
  useReducedMotion,
  useToast,
} from './ui'

type MotionFeel = 'apple' | 'spring' | 'crisp'
type SpeedKey = '1' | '2' | '4'

const feelDescriptions: Record<MotionFeel, string> = {
  apple: '苹果克制风：柔润减速曲线 + 极轻回弹 + 双层环境柔影，稳重耐看，最适合高频工具与收款界面。',
  spring: '灵动微弹风：真实物理过冲弹簧 + 更利落的按压反馈与微抬升，手感和生命力最强。',
  crisp: '极简极速风：参考 Linear 的 110–160ms 零过冲收束，极快、零多余晃动，追求极致效率。',
}

const accountTabItems = [
  { value: 'overview', label: '账号概览' },
  { value: 'recharge', label: '充值订阅' },
  { value: 'usage', label: '用量账单' },
  { value: 'keys', label: '密钥管理' },
  { value: 'security', label: '账号安全' },
  { value: 'invite', label: '邀请返利' },
]

const accountTabDescriptions: Record<string, { title: string; body: string }> = {
  overview: { title: '账号概览', body: '展示当前余额、可用天数、近七日花费趋势与当前登录设备。切换不同宽度的页签时，上方白色胶囊会平滑伸缩滑行。' },
  recharge: { title: '充值订阅', body: '选择快捷金额、自定义金额与支付方式，右侧实时联动结算单，避免跳转打断。' },
  usage: { title: '用量账单', body: '按时间区间查看花费趋势、模型占比与逐笔调用明细，数字列全部等宽右对齐。' },
  keys: { title: '密钥管理', body: '查看每个编程工具的自动签发密钥，支持一键复制或单工具限额管理。' },
  security: { title: '账号安全', body: '修改登录密码、管理两步验证与已保存的本机账号列表。' },
  invite: { title: '邀请返利', body: '复制专属邀请码或链接，邀请好友使用即可自动记录返利。' },
}

const rechargeTiers = [
  { credited: 50, paid: 50, bonus: '' },
  { credited: 100, paid: 100, bonus: '' },
  { credited: 220, paid: 200, bonus: '送 10%' },
  { credited: 560, paid: 500, bonus: '送 12%' },
  { credited: 1150, paid: 1000, bonus: '送 15%' },
  { credited: 2360, paid: 2000, bonus: '送 18%' },
  { credited: 6000, paid: 5000, bonus: '送 20%' },
]

const sidebarDemoItems = [
  { id: 'home', label: '首页', desc: '管理编程工具、自动配密钥与快捷启动', icon: Home },
  { id: 'create', label: '创作', desc: '对话、画布与视频剪辑合一工作区', icon: Sparkles },
  { id: 'extensions', label: '插件', desc: '精选能力、技能与外部工具一站管理', icon: Puzzle },
  { id: 'settings', label: '设置', desc: '外观手感、网络线路、自动更新与备份', icon: SlidersHorizontal },
]

function applyAtomicTheme(next: 'light' | 'dark') {
  const root = document.documentElement
  root.dataset.themeSwitching = 'true'
  root.dataset.theme = next
  root.style.colorScheme = next
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      delete root.dataset.themeSwitching
    })
  })
}

function LabWorkspace() {
  useReducedMotion()
  const toast = useToast()

  // 导演控制台全局开关
  const [theme, setTheme] = useState<'light' | 'dark'>(() => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'))
  const [feel, setFeel] = useState<MotionFeel>('apple')
  const [speed, setSpeed] = useState<SpeedKey>('1')
  const [highContrast, setHighContrast] = useState(false)
  const [lowEnd, setLowEnd] = useState(false)
  const [reducedMotion, setReducedMotion] = useState(false)

  // 第 1 站：滑块页签、分段器与主导航物理胶囊
  const [pillTab, setPillTab] = useState('recharge')
  const [lineTab, setLineTab] = useState('all')
  const [rangeSeg, setRangeSeg] = useState('7d')
  const [sidebarActive, setSidebarActive] = useState('home')

  // 第 2 站：按钮、开关与表单
  const [savePhase, setSavePhase] = useState<'idle' | 'saving' | 'done'>('idle')
  const [autoRoute, setAutoRoute] = useState(true)
  const [desktopAlert, setDesktopAlert] = useState(false)
  const [amountInput, setAmountInput] = useState('200')
  const [routeChoice, setRouteChoice] = useState('auto')
  const [secretText, setSecretText] = useState('xm-demo-8820')

  // 第 3 站：工具进度
  const [installProgress, setInstallProgress] = useState(64)

  // 第 4 站：浮层状态
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogDirty, setDialogDirty] = useState(true)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [modelGroup, setModelGroup] = useState('default')
  const [modelName, setModelName] = useState('claude-sonnet-4-5')

  // 第 5 站：充值与余额单字符滚轮
  const [selectedTierIndex, setSelectedTierIndex] = useState(2)
  const [balance, setBalance] = useState(4.65)
  const [paidFlash, setPaidFlash] = useState(false)

  // 第 6 站：AI 创作思考态
  const [chatMode, setChatMode] = useState('chat')
  const [promptDraft, setPromptDraft] = useState('帮我把今天的客户问题整理成 3 条简明回复模板')
  const [thinking, setThinking] = useState(false)

  useEffect(() => {
    document.documentElement.dataset.motionFeel = feel
  }, [feel])

  useEffect(() => {
    document.documentElement.style.setProperty('--motion-scale', speed)
  }, [speed])

  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('hc', highContrast)
    root.dataset.contrast = highContrast ? 'high' : 'normal'
  }, [highContrast])

  useEffect(() => {
    if (lowEnd) document.documentElement.dataset.lowEnd = 'true'
    else delete document.documentElement.dataset.lowEnd
  }, [lowEnd])

  useEffect(() => {
    if (reducedMotion) document.documentElement.dataset.reducedMotion = 'true'
    else delete document.documentElement.dataset.reducedMotion
  }, [reducedMotion])

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    applyAtomicTheme(next)
  }

  function runSaveDemo() {
    if (savePhase === 'saving') return
    setSavePhase('saving')
    window.setTimeout(() => {
      setSavePhase('done')
      toast.show('配置已安全保存并自动备份', 'ok')
      window.setTimeout(() => setSavePhase('idle'), 1600)
    }, 800)
  }

  function simulateTopup() {
    const tier = rechargeTiers[selectedTierIndex]
    setBalance((prev) => Number((prev + tier.credited).toFixed(2)))
    setPaidFlash(true)
    toast.show(`已成功到账 $${tier.credited}，余额已自动刷新`, 'ok')
    window.setTimeout(() => setPaidFlash(false), 1800)
  }

  const currentTier = rechargeTiers[selectedTierIndex]
  const activeTabCopy = accountTabDescriptions[pillTab] ?? accountTabDescriptions.overview
  const activeSidebarItem = sidebarDemoItems.find((item) => item.id === sidebarActive) ?? sidebarDemoItems[0]

  return (
    <div className="lab-shell">
      <header className="lab-bar">
        <div className="lab-bar-inner">
          <div className="lab-brand">
            <Logo kind="symbol" height={28} />
            <div className="lab-brand-copy">
              <strong>星芒组件与动效样板间</strong>
              <span>基于 0.2.27 真实组件库 · 实时调手感</span>
            </div>
          </div>
          <div className="lab-controls">
            <div className="lab-control-group">
              <span className="lab-control-label">手感风格</span>
              <Segment
                label="手感风格"
                value={feel}
                onChange={(value) => setFeel(value as MotionFeel)}
                options={[
                  { value: 'apple', label: '苹果克制' },
                  { value: 'spring', label: '灵动微弹' },
                  { value: 'crisp', label: '极简极速' },
                ]}
              />
            </div>
            <div className="lab-control-group">
              <span className="lab-control-label">动效倍速</span>
              <Segment
                label="动效倍速"
                value={speed}
                onChange={(value) => setSpeed(value as SpeedKey)}
                options={[
                  { value: '1', label: '1x 真实' },
                  { value: '2', label: '0.5x 细看' },
                  { value: '4', label: '0.25x 慢放' },
                ]}
              />
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon={theme === 'dark' ? Sun : Moon}
              onClick={toggleTheme}
            >
              {theme === 'dark' ? '切浅色' : '切深色'}
            </Button>
          </div>
        </div>
        <div className="lab-guard-row">
          <span className="lab-feel-note">
            <i aria-hidden="true" />
            <span>{feelDescriptions[feel]}</span>
          </span>
          <div className="lab-guard-pills" role="group" aria-label="红线降级自检">
            <button
              type="button"
              className="lab-toggle-pill"
              aria-pressed={highContrast}
              onClick={() => setHighContrast((value) => !value)}
            >
              高对比度
            </button>
            <button
              type="button"
              className="lab-toggle-pill"
              aria-pressed={lowEnd}
              onClick={() => setLowEnd((value) => !value)}
            >
              低配机降级
            </button>
            <button
              type="button"
              className="lab-toggle-pill"
              aria-pressed={reducedMotion}
              onClick={() => setReducedMotion((value) => !value)}
            >
              减少动画
            </button>
          </div>
        </div>
      </header>

      <main className="lab-main">
        <section className="lab-hero">
          <div className="lab-hero-top">
            <Pill tone="accent" dot>可交互真实零件</Pill>
            <Pill tone="ok">全部通过高对比度与键盘无障碍门禁</Pill>
          </div>
          <h1>用手指直接戳一戳，挑出星芒自己的大厂手感</h1>
          <p>
            这里展示的每一个按钮、滑块、开关、折叠卡片和浮层，都是星芒客户端里的真实组件，不是静态假图。
            建议先切到右上角「0.25x 慢放」体验细节，再在「苹果克制 / 灵动微弹 / 极简极速」三套手感里来回切换对比——定好哪套最顺手，就能一键同步铺满整个软件。
          </p>
          <nav className="lab-anchors" aria-label="样板间分区导航">
            <a className="lab-anchor-link" href="#station-1">1. 流体滑块页签</a>
            <a className="lab-anchor-link" href="#station-2">2. 按压按钮与弹性开关</a>
            <a className="lab-anchor-link" href="#station-3">3. 光影卡片与平滑折叠</a>
            <a className="lab-anchor-link" href="#station-4">4. 空间浮层全家桶</a>
            <a className="lab-anchor-link" href="#station-5">5. 充值与余额到账动效</a>
            <a className="lab-anchor-link" href="#station-6">6. AI 创作输入与思考态</a>
          </nav>
        </section>

        {/* 第 1 站：流体滑块与主导航物理胶囊 */}
        <section id="station-1" className="lab-station">
          <div className="lab-station-head">
            <div className="lab-station-title">
              <span className="lab-station-index">1</span>
              <h2>物理弹簧滑块：侧栏主导航 + 胶囊页签 + 分段器</h2>
            </div>
            <p className="lab-station-tip">点选下方侧栏导航与跨格页签，开启右上角「0.25x 慢放」可清晰观察真实阻尼弹簧滑行轨迹</p>
          </div>
          <div className="lab-two-col-wide">
            <Card title="个人中心 · 内凹胶囊页签" meta="Motion 物理弹簧跟手滑块">
              <div className="lab-card-stack">
                <Tabs
                  label="个人中心页签示例"
                  variant="pill"
                  items={accountTabItems}
                  value={pillTab}
                  onChange={setPillTab}
                />
                <div key={pillTab} className="lab-demo-pane">
                  <strong>{activeTabCopy.title}</strong>
                  <p>{activeTabCopy.body}</p>
                </div>
              </div>
            </Card>
            <Card title="主导航侧栏 · 共享元素物理胶囊" meta="LazyMotion 异步投影引擎驱动">
              <div className="lab-sidebar-demo">
                <div className="lab-sidebar-nav" role="navigation" aria-label="样板间主导航演示" data-testid="lab-sidebar-nav">
                  {sidebarDemoItems.map((item) => {
                    const Icon = item.icon
                    const active = item.id === sidebarActive
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`lab-sidebar-item${active ? ' is-active' : ''}`}
                        aria-current={active ? 'page' : undefined}
                        data-testid={`lab-sidebar-${item.id}`}
                        onClick={() => setSidebarActive(item.id)}
                      >
                        <Icon size={16} strokeWidth={1.9} aria-hidden="true" />
                        <span>{item.label}</span>
                        {active && (
                          <m.span
                            className="lab-sidebar-pill"
                            layoutId="lab-sidebar-active"
                            transition={resolveMotionSpring('sidebar')}
                            style={{ borderRadius: 8 }}
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    )
                  })}
                </div>
                <div key={sidebarActive} className="lab-demo-pane">
                  <strong>{activeSidebarItem.label}</strong>
                  <p>{activeSidebarItem.desc}</p>
                </div>
              </div>
            </Card>
          </div>
          <Card title="经典下划线页签 & 分段筛选" meta="金线与胶囊统一阻尼弹簧节奏">
            <div className="lab-two-col">
              <div>
                <div className="lab-label">下划线页签（底部金线弹簧跟随）</div>
                <Tabs
                  label="任务视图切换"
                  items={[
                    { value: 'all', label: '全部记录' },
                    { value: 'running', label: '进行中' },
                    { value: 'completed', label: '已完成与历史归档' },
                  ]}
                  value={lineTab}
                  onChange={setLineTab}
                />
              </div>
              <div>
                <div className="lab-label">时间分段器（点击感受真实弹簧惯性）</div>
                <div style={{ marginTop: 8 }}>
                  <Segment
                    label="统计周期"
                    value={rangeSeg}
                    onChange={setRangeSeg}
                    options={[
                      { value: '24h', label: '24 小时' },
                      { value: '7d', label: '最近 7 天' },
                      { value: '30d', label: '最近 30 天' },
                      { value: 'all', label: '全部累计' },
                    ]}
                  />
                </div>
              </div>
            </div>
          </Card>
        </section>

        {/* 第 2 站：按钮、开关与输入框 */}
        <section id="station-2" className="lab-station">
          <div className="lab-station-head">
            <div className="lab-station-title">
              <span className="lab-station-index">2</span>
              <h2>按压按钮、苹果弹性开关与前缀输入框</h2>
            </div>
            <p className="lab-station-tip">按住按钮和开关圆点半秒再松手，留意按压下沉与开关圆点的横向微拉伸</p>
          </div>
          <div className="lab-two-col">
            <Card title="按钮材质与物理按压反馈" meta="主/次/幽灵/警示统一触感">
              <div className="lab-card-stack">
                <div className="lab-inline-row">
                  <Button
                    variant="primary"
                    icon={savePhase === 'done' ? Check : Download}
                    loading={savePhase === 'saving'}
                    onClick={runSaveDemo}
                  >
                    {savePhase === 'saving' ? '正在保存…' : savePhase === 'done' ? '已保存' : '点我体验提交动效'}
                  </Button>
                  <Button variant="secondary" icon={Settings} onClick={() => toast.show('点击了次要按钮', 'neutral')}>
                    次要操作
                  </Button>
                  <Button variant="ghost" onClick={() => toast.show('点击了轻量操作', 'neutral')}>
                    幽灵按钮
                  </Button>
                  <Button variant="danger" icon={Trash2} onClick={() => toast.show('危险操作已提示确认', 'warn')}>
                    清空缓存
                  </Button>
                </div>
                <div className="lab-inline-row">
                  <Button variant="primary" size="sm" icon={Zap}>小号主按钮</Button>
                  <Button variant="secondary" size="sm" icon={FolderOpen}>打开目录</Button>
                  <Button variant="secondary" size="xs">超小号</Button>
                  <Button variant="primary" disabled>不可用态</Button>
                </div>
              </div>
            </Card>
            <Card title="苹果拉伸开关 & 货币前缀表单" meta="聚焦柔光环 + 矢量下拉箭头">
              <div className="lab-card-stack">
                <Switch
                  checked={autoRoute}
                  onChange={setAutoRoute}
                  label="自动选择最快连接线路"
                  description="按住开关圆点拖动或点击，体验平滑弹性拉伸。"
                />
                <Switch
                  checked={desktopAlert}
                  onChange={setDesktopAlert}
                  label="生成任务完成时发桌面提醒"
                  description="切去其他软件时不错过出图和视频结果。"
                />
                <div className="lab-fields-grid">
                  <Input
                    label="自定义充值金额"
                    leading="$"
                    type="number"
                    value={amountInput}
                    onChange={(event) => setAmountInput(event.target.value)}
                    hint="点击输入框体验聚焦柔光环"
                  />
                  <Select
                    label="优先线路策略"
                    value={routeChoice}
                    onChange={(event) => setRouteChoice(event.target.value)}
                    options={[
                      { value: 'auto', label: '自动择优（推荐）' },
                      { value: 'direct', label: '洛杉矶直连线路' },
                      { value: 'primary', label: '全球加速入口' },
                    ]}
                  />
                </div>
                <Input
                  label="访问凭据（可切显隐）"
                  password
                  mono
                  value={secretText}
                  onChange={(event) => setSecretText(event.target.value)}
                />
              </div>
            </Card>
          </div>
        </section>

        {/* 第 3 站：光影卡片与平滑折叠 */}
        <section id="station-3" className="lab-station">
          <div className="lab-station-head">
            <div className="lab-station-title">
              <span className="lab-station-index">3</span>
              <h2>高定光影卡片 & 零跳跃平滑折叠</h2>
            </div>
            <p className="lab-station-tip">点右上角箭头收起/展开卡片，再把鼠标划过下方 3 张工具卡感受微抬与光影变化</p>
          </div>
          <div className="lab-two-col">
            <Card title="可折叠高级设置（点击右侧箭头）" meta="0px ↔ 自适应高度平滑展开" collapsible defaultOpen>
              <div className="lab-card-stack">
                <p style={{ margin: 0, color: 'var(--text-2)', fontSize: 13.5, lineHeight: 1.65 }}>
                  原来的折叠面板一按就瞬间闪现或消失，现在通过 CSS 网格行高过渡与箭头平滑旋转，展开和收起都有了呼吸感——而且收起后会自动锁住内部键盘焦点，不会误按。
                </p>
                <Progress value={installProgress} label={`组件安装进度 · ${installProgress}%`} />
                <div className="lab-inline-row">
                  <Button size="xs" onClick={() => setInstallProgress((value) => (value >= 100 ? 18 : Math.min(100, value + 22)))}>
                    推进进度条
                  </Button>
                </div>
              </div>
            </Card>
            <Card title="默认收起态示例（点箭头展开）" meta="展开时底边线同步渐显" collapsible defaultOpen={false}>
              <div className="lab-card-stack">
                <p style={{ margin: 0, color: 'var(--text-2)', fontSize: 13.5, lineHeight: 1.65 }}>
                  把「0.25x 慢放」打开再来回点箭头，能清晰看到标题下方的分隔细线、箭头角度与内容高度三条曲线严丝合缝同步完成。
                </p>
              </div>
            </Card>
          </div>
          <div className="lab-tool-grid">
            <ToolCard
              tool="claude"
              meta="线路 2 · claude-sonnet-4-5 · v2.1.20"
              badge={<Pill tone="ok" dot>当前账号</Pill>}
              actions={<Button variant="primary" size="sm" onClick={() => toast.show('正在打开 Claude Code…', 'ok')}>打开</Button>}
              menu={[
                { label: '修改模型与配置', onSelect: () => toast.show('打开工具配置', 'neutral') },
                { label: '查看安装目录', onSelect: () => toast.show('已打开所在文件夹', 'neutral') },
              ]}
            />
            <ToolCard
              tool="codex"
              meta="线路 2 · gpt-5.4 · 已同步桌面端配置"
              badge={<Pill tone="ok" dot>已就绪</Pill>}
              actions={<Button variant="primary" size="sm" onClick={() => toast.show('正在打开 Codex CLI…', 'ok')}>打开</Button>}
              menu={[
                { label: '修改模型与配置', onSelect: () => toast.show('打开工具配置', 'neutral') },
                'divider',
                { label: '卸载工具', danger: true, onSelect: () => toast.show('触发卸载二次确认', 'warn') },
              ]}
            />
            <ToolCard
              tool="grok"
              off
              meta="轻量命令行编程助手，一键自动安装并配好凭据"
              badge={<Pill tone="neutral">未安装</Pill>}
              actions={<Button variant="secondary" size="sm" onClick={() => toast.show('开始一键安装 Grok CLI', 'ok')}>安装</Button>}
            />
          </div>
        </section>

        {/* 第 4 站：空间浮层全家桶 */}
        <section id="station-4" className="lab-station">
          <div className="lab-station-head">
            <div className="lab-station-title">
              <span className="lab-station-index">4</span>
              <h2>空间浮层全家桶（弹窗 / 抽屉 / 毛玻璃菜单 / 轻提示）</h2>
            </div>
            <p className="lab-station-tip">点开毛玻璃菜单后再点顶栏「低配机降级」，可以立刻看到高配毛玻璃与老电脑实色降级</p>
          </div>
          <Card title="点击下方按钮逐一体验空间层级与进出场动效" meta="全部原生顶层渲染，不遮挡不串焦">
            <div className="lab-card-stack">
              <div className="lab-inline-row">
                <Button variant="primary" icon={Layers} onClick={() => setDialogOpen(true)}>
                  打开居中弹窗（带滚动线与防丢抖动）
                </Button>
                <Button variant="secondary" onClick={() => setDrawerOpen(true)}>
                  打开右侧抽屉
                </Button>
                <Menu
                  label="示例快捷菜单"
                  align="start"
                  heading="将当前配置应用到"
                  anchor={<Button variant="secondary">毛玻璃下拉菜单</Button>}
                  items={[
                    { label: 'Claude Code', hint: '在用', onSelect: () => toast.show('已选择 Claude Code', 'ok') },
                    { label: 'Codex CLI', hint: '已就绪', onSelect: () => toast.show('已选择 Codex CLI', 'ok') },
                    'divider',
                    { label: '恢复上次备份', onSelect: () => toast.show('已恢复备份配置', 'ok') },
                    { label: '清除本地缓存', danger: true, onSelect: () => toast.show('已提示清理确认', 'warn') },
                  ]}
                />
                <ChoiceMenu
                  label="模型选择器"
                  align="start"
                  anchor={<Button variant="secondary">{modelName}</Button>}
                  sections={[
                    {
                      label: '计费分组',
                      value: modelGroup,
                      keepOpen: true,
                      onChange: setModelGroup,
                      options: [
                        { value: 'default', label: '默认高速分组', hint: '按量计费 · 稳定低延迟' },
                        { value: 'premium', label: '旗舰模型分组', hint: '适合复杂长代码与推理' },
                      ],
                    },
                    {
                      label: '可用模型',
                      value: modelName,
                      onChange: (next) => { setModelName(next); toast.show(`已切换模型为 ${next}`, 'ok') },
                      options: [
                        { value: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5', hint: '日常写代码首选' },
                        { value: 'claude-opus-4-1', label: 'claude-opus-4-1', hint: '复杂架构与深度审查' },
                        { value: 'gpt-5.4', label: 'gpt-5.4', hint: '通用全能与高速响应' },
                      ],
                    },
                  ]}
                />
                <Popover title="配置保护说明" anchor={<Button variant="secondary" icon={Info}>气泡说明</Button>}>
                  <p style={{ margin: '0 0 10px', color: 'var(--text-2)', fontSize: 13, lineHeight: 1.6 }}>
                    每次修改编程工具配置前都会自动留存一份本机备份，写坏随时一键还原。
                  </p>
                  <Button size="sm" variant="primary" onClick={() => toast.show('已打开备份列表', 'ok')}>查看备份</Button>
                </Popover>
              </div>
              <div className="lab-inline-row">
                <span className="lab-label">轻提示通知：</span>
                <Button size="sm" variant="ghost" icon={Bell} onClick={() => toast.show('已复制配置信息到剪贴板', 'ok')}>
                  成功提示（自动淡出）
                </Button>
                <Button size="sm" variant="ghost" onClick={() => toast.show('当前网络波动，已自动切换至备用线路', 'warn')}>
                  警示提示（需手动关闭）
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    toast.show('配置已备份到本机安全目录', 'ok')
                    toast.show('线路测速完成，已优先切换最快入口', 'neutral')
                    toast.show('检测到 1 项待确认更新，请留意设置', 'warn')
                  }}
                >
                  连发 3 条（弹性堆叠与重排）
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => toast.show('专属邀请码 XM-8892 已准备好', 'ok', { label: '立即复制', onSelect: (dismiss) => { dismiss() } })}
                >
                  带按钮提示
                </Button>
              </div>
              <div className="lab-inline-row">
                <span className="lab-label">防误触悬停提示（快扫不闪、停住出现、移去隔壁秒衔接）：</span>
                <Tooltip text="按 ⌘K 或 Ctrl+K 随时快速跳转页面与设置">
                  <Button size="sm" variant="secondary">悬停图标 1</Button>
                </Tooltip>
                <Tooltip text="查看官方公告与最新上线模型通知">
                  <Button size="sm" variant="secondary">悬停图标 2</Button>
                </Tooltip>
                <Tooltip text="一键切换深色黑金与浅色晨曦主题">
                  <Button size="sm" variant="secondary">悬停图标 3</Button>
                </Tooltip>
              </div>
            </div>
          </Card>
        </section>

        {/* 第 5 站：充值与余额到账真场景 */}
        <section id="station-5" className="lab-station">
          <div className="lab-station-head">
            <div className="lab-station-title">
              <span className="lab-station-index">5</span>
              <h2>真实收款场景：7 档键帽卡 + 金融级单字符数字滚轮</h2>
            </div>
            <p className="lab-station-tip">点选不同金额档位，观察右侧到账/实付/充后余额独立逐位滚动；再点「模拟支付到账」体验主余额滚轮</p>
          </div>
          <div className="lab-recharge-grid">
            <Card
              title="充值到账号余额"
              meta={<span>当前余额 <AnimatedMoney value={balance} prefix="$" decimals={2} /></span>}
            >
              <div className="lab-card-stack">
                <div className="lab-tiers">
                  {rechargeTiers.map((tier, index) => {
                    const selected = index === selectedTierIndex
                    return (
                      <button
                        type="button"
                        key={tier.credited}
                        className={`lab-tier${selected ? ' is-selected' : ''}`}
                        aria-pressed={selected}
                        data-testid={`lab-tier-${tier.credited}`}
                        onClick={() => setSelectedTierIndex(index)}
                      >
                        {tier.bonus && <span className="lab-tier-badge">{tier.bonus}</span>}
                        <span className="lab-tier-amount">
                          <small>到账</small>${tier.credited}
                        </span>
                        <span className="lab-tier-paid">实付 ¥{tier.paid.toFixed(2)}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            </Card>
            <aside className="lab-checkout">
              <div className="lab-checkout-head">
                <strong>当前账号余额</strong>
                <Button size="xs" variant="ghost" icon={RotateCcw} onClick={() => { setBalance(4.65); setPaidFlash(false) }}>
                  重置余额
                </Button>
              </div>
              <div className="lab-balance-hero">
                <span className={`lab-balance-num${paidFlash ? ' is-flash' : ''}`}>
                  <AnimatedMoney value={balance} prefix="$" decimals={2} data-testid="lab-balance-money" />
                </span>
                <Pill tone={balance < 20 ? 'warn' : 'ok'}>{balance < 20 ? '余额偏低' : '额度充裕'}</Pill>
              </div>
              <div className="lab-receipt">
                <div className="lab-receipt-row">
                  <span>本次选择到账</span>
                  <b><AnimatedMoney value={currentTier.credited} prefix="$" decimals={0} data-testid="lab-tier-credited" /></b>
                </div>
                <div className="lab-receipt-row">
                  <span>实付金额</span>
                  <b><AnimatedMoney value={currentTier.paid} prefix="¥" decimals={2} data-testid="lab-tier-paid" /></b>
                </div>
                {currentTier.bonus && (
                  <div className="lab-receipt-row">
                    <span>活动加赠</span>
                    <b className="is-gold">
                      <AnimatedMoney value={currentTier.credited - currentTier.paid} prefix="+$" decimals={0} />
                      {`（${currentTier.bonus}）`}
                    </b>
                  </div>
                )}
                <div className="lab-receipt-row">
                  <span>充值后余额</span>
                  <b><AnimatedMoney value={balance + currentTier.credited} prefix="$" decimals={2} data-testid="lab-after-balance" /></b>
                </div>
              </div>
              {paidFlash && (
                <div className="lab-paid-badge" role="status">
                  <svg className="lab-check-svg" viewBox="0 0 24 24" aria-hidden="true">
                    <path className="lab-check-path" d="M5 12.5 L10 17.5 L19 7.5" />
                  </svg>
                  <span>已到账 +${currentTier.credited}，额度已实时生效</span>
                </div>
              )}
              <Button variant="primary" icon={CreditCard} onClick={simulateTopup} testId="lab-simulate-topup">
                模拟支付成功到账（+${currentTier.credited}）
              </Button>
            </aside>
          </div>
        </section>

        {/* 第 6 站：AI 创作输入舱与思考态 */}
        <section id="station-6" className="lab-station">
          <div className="lab-station-head">
            <div className="lab-station-title">
              <span className="lab-station-index">6</span>
              <h2>AI 创作悬浮输入舱 & 思考态呼吸光</h2>
            </div>
            <p className="lab-station-tip">点击输入框查看聚焦柔光，点「模拟 AI 思考」对比呼吸光效与低配/减动效降级</p>
          </div>
          <div className="lab-two-col">
            <Card title="悬浮输入舱体验" meta="16px 超椭圆 + 流体模式切换">
              <div className="lab-card-stack">
                <div className="lab-composer">
                  <textarea
                    aria-label="创作输入框示例"
                    value={promptDraft}
                    onChange={(event) => setPromptDraft(event.target.value)}
                    placeholder="输入想让 AI 帮忙完成的事…"
                  />
                  <div className="lab-composer-bar">
                    <Segment
                      label="创作模式"
                      value={chatMode}
                      onChange={setChatMode}
                      options={[
                        { value: 'chat', label: '智能对话' },
                        { value: 'image', label: '图片生成' },
                        { value: 'video', label: '视频生成' },
                      ]}
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      icon={Send}
                      onClick={() => setThinking((value) => !value)}
                    >
                      {thinking ? '停止模拟思考' : '模拟 AI 思考'}
                    </Button>
                  </div>
                </div>
              </div>
            </Card>
            <Card title="银金扫光思考态 & Shimmer 骨架屏" meta="切后台自动暂停，零后台耗电">
              <div className="lab-card-stack">
                {thinking ? (
                  <>
                    <div className="lab-thinking-box" role="status">
                      <span className="lab-orb" aria-hidden="true" />
                      <ShinyText>正在梳理要点并组织最简洁的回复结构…</ShinyText>
                    </div>
                    <button
                      type="button"
                      className="lab-bg-capsule"
                      onClick={() => toast.show('已一键回到正在进行的创作任务', 'ok')}
                    >
                      <span className="lab-orb" aria-hidden="true" />
                      <ShinyText>正在合成视频成片 · 点击返回查看</ShinyText>
                    </button>
                    <Skeleton rows={3} />
                  </>
                ) : (
                  <div className="lab-demo-pane">
                    <strong><Sparkles size={14} style={{ verticalAlign: -2, marginRight: 6 }} />等待触发预览</strong>
                    <p>点左侧「模拟 AI 思考」，即可查看柔和的银金扫光文字、Arc 迷你后台任务胶囊与低饱和 Shimmer 骨架条；切到「减少动画」或「高对比度」时它们会自动静帧。</p>
                  </div>
                )}
              </div>
            </Card>
          </div>
        </section>
      </main>

      <Dialog
        open={dialogOpen}
        title="弹窗质感、滚动发丝线与草稿防丢"
        subtitle="向下滚动正文时，上下边缘会自动出现 1px 分隔线；若开启「模拟未保存草稿」，直接点关闭会弹出防丢条，再点一次会轻抖提醒。"
        dirty={dialogDirty}
        onClose={() => setDialogOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDialogOpen(false)}>取消</Button>
            <Button variant="primary" onClick={() => { setDialogOpen(false); toast.show('弹窗修改已保存', 'ok') }}>保存设置</Button>
          </>
        }
      >
        <Switch
          checked={dialogDirty}
          onChange={setDialogDirty}
          label="模拟「有未保存的修改」"
          description="开启后点击右上角 × 或按 Esc，体验防丢确认条和二次轻抖动效。"
        />
        <div className="lab-dialog-scroll-copy">
          <p>第一段示例内容：弹窗外框在首帧保持零尺寸畸变，内部内容做 6px 轻抬浮现，兼顾丝滑体感与自动化首帧像素门禁。</p>
          <p>第二段示例内容：背板遮罩使用温和的 4px 柔焦模糊；当用户电脑开启「低配机降级」或「高对比度」时，模糊会自动退回纯色半透明，保障帧率与清晰度。</p>
          <p>第三段示例内容：继续往下滚到底部，你会注意到上边线保持显示，底边线则自动柔和隐去，像 macOS 系统设置窗口一样克制自然。</p>
          <p>第四段示例内容：键盘焦点完全锁在弹窗内部，按 Tab 不会跑去背后页面；关闭后焦点自动回到刚才点开弹窗的那颗按钮上。</p>
        </div>
      </Dialog>

      <Drawer
        open={drawerOpen}
        title="右侧非模态详情抽屉"
        subtitle="从右边缘顺滑滑入；背后主页面依然可以直接点击交互。"
        onClose={() => setDrawerOpen(false)}
        footer={<Button variant="primary" onClick={() => setDrawerOpen(false)}>完成并收起</Button>}
      >
        <div className="lab-card-stack">
          <p style={{ margin: 0, color: 'var(--text-2)', fontSize: 13.5, lineHeight: 1.65 }}>
            在「0.25x 慢放」下点击「打开右侧抽屉」，可以清楚观察它按当前选定的手感曲线（苹果克制 / 灵动微弹 / 极简极速）从右侧滑入的完整轨迹。
          </p>
          <Progress value={84} label="同步状态 · 84%" />
        </div>
      </Drawer>
    </div>
  )
}

export function MotionLab() {
  return (
    <MotionRoot>
      <ToastProvider testId="lab-toasts">
        <LabWorkspace />
      </ToastProvider>
    </MotionRoot>
  )
}
