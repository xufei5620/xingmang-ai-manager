//! Native edition of renderer-v2/registry/tutorials.ts. Keep the published
//! topic ids and order stable. Describe only operations this build offers.
use super::model::{Category, Destination::*, Step, Topic};

pub(super) fn catalog(linux: bool, legacy: bool) -> Vec<Topic> {
    let login = if legacy {
        Step::new(
            "登录历史账号",
            "点击左下角的账号区域，输入注册邮箱和密码。如果已经显示自己的账号名称，直接看下一步。",
            Account,
        )
    } else {
        Step::new(
            "登录星芒账号",
            "点击左下角的账号区域，输入账号和密码。没有账号可从登录页注册。已经显示账号名称时，直接看下一步。",
            Account,
        )
    };
    let mut topics = vec![
        Topic {
            id: "start",
            title: "首次使用？请按以下 4 步操作",
            lead: if linux { "先找到 Codex CLI，准备一个练习文件夹，再试着向它提问。" } else { "从登录到发出第一条消息，先试试有图形界面的 Codex 桌面端。" },
            category: Category::Start,
            minutes: 5,
            keywords: if linux { "新手 入门 第一次 不会用 安装 登录 首页 Codex CLI 命令行 终端" } else { "新手 入门 第一次 不会用 安装 登录 首页 Codex 桌面端 图形界面" },
            steps: vec![
                login,
                if linux {
                    Step::new("安装 Codex CLI", "在首页找到 Codex CLI。先检查 Node.js 和 Git，再按工具卡片中的步骤准备环境。", Home)
                } else {
                    Step::new("安装 Codex 桌面端", "在首页找到「Codex 桌面端」，先点「重新检测」。如果已有可用版本，不用重复安装。安装前请核对程序名称和位置。", Home)
                        .extra(&[("安装报错怎么办？", "Windows 上先确认磁盘空间，再查看「Codex 桌面端怎么安装？」。使用 Mac 时可查看「Mac 上装桌面端」。桌面端无需预先安装 Codex CLI、Node.js 或 Python。")])
                },
                Step::new("确认使用的账号", "在工具卡上确认账号和配置。若看到「预览」或「示例」，请把它当作练习，示例设置不会连接真实账号。", Home)
                    .extra(&[("配置失败怎么办？", "先确认登录的是预期账号，再核对可用额度和所选工具。请勿把密钥或完整配置发给他人。")]),
                Step::new("打开 Codex 并发送第一条消息", if linux { "选择一个练习文件夹，打开 Codex CLI，在终端中输入以下内容，等它回复。" } else { "在 Codex 窗口左上角选择「Codex」，开始新对话（New chat）。先发一个简单问题，无需添加项目。" }, Home)
                    .example("你好，请用中文告诉我你能帮我做什么。"),
            ],
            reminders: &["AI 生成的代码和结论都可能出错，合并或执行前请自行复核。", "粘贴来源不明的网页、文档或日志时，请留意其中可能包含诱导 AI 执行其他操作的指令。"],
        },
        Topic {
            id: "install",
            title: "Codex 桌面端怎么安装？",
            lead: "先确认工具名称，再按电脑系统选择安装方式。安装完成后回到首页检测。",
            category: Category::Start, minutes: 4,
            keywords: "Codex 桌面端 Windows Mac macOS 苹果 ChatGPT 安装 下载 已安装 未安装 检测失败 商店",
            steps: vec![
                Step::new("确认卡片为「Codex 桌面端」", "首页同时列出 Codex CLI 和 Codex 桌面端。前者在终端中使用，后者有独立窗口。", Home),
                Step::new("在 Windows 上安装", "点开桌面端卡片，阅读安装说明，确认目标位置后再继续。待当前任务结束再点「重新检测」。", Home)
                    .extra(&[("安装报错，或电脑上没有微软商店？", "先记录出错步骤和提示。若卡片提供官方安装包，可按说明安装。仍有问题时，请把提示提供给客服。")]),
                Step::new("在 Mac 上安装", "完成安装后在「应用程序」中查看 ChatGPT。如已安装，请先核对版本和位置，避免出现两份同名应用。", Home)
                    .extra(&[("Mac 需要预先安装 Homebrew 吗？", "桌面端不要求安装 Homebrew、Node.js 或 Codex CLI。命令行工具的环境说明收在「Mac 上准备 Node.js 和 Python」。")]),
                Step::new("已安装但未显示，先重新检测", "确认当前系统账号能正常打开程序，再返回星芒检查入口。若结果仍不符，记录检测页的提示。", Inspect),
            ], reminders: &[],
        },
        Topic {
            id: "config", title: "Codex 怎么连接账号、换模型？",
            lead: "先确认 Codex 用的是哪个账号，再决定是否需要更换密钥或模型。",
            category: Category::Start, minutes: 4,
            keywords: "Codex 桌面端 配置 模型 Key API Key 密钥 分组 自动配置 保存 重置 ChatGPT 官方账号",
            steps: vec![
                Step::new("查看当前配置", "在首页找到 Codex 的工具卡，打开安装与配置，核对程序和账号。Codex CLI 与桌面端可能共用同一份设置。", Home),
                Step::new("确认密钥来源", "密钥是调用 AI 的凭证。预览区只用示例练习，看到「填入示例」时无需输入真实密钥。", Home)
                    .extra(&[("如何使用自己的 ChatGPT 账号？", "请打开官方应用，选择与该 ChatGPT 账号对应的登录方式。")]),
                Step::new("需要时再换模型", "在所用工具中查看可选模型。先用默认选项试发一句话，确认能收到回复后，再按任务需要更换。", Home),
                Step::new("让 Codex 重新读取配置", "先保存当前任务，完全退出 Codex，再重新打开。若未生效，请确认修改的是工具实际读取的那份设置。", Home),
            ], reminders: &[],
        },
        Topic {
            id: "switch-account", title: "官方账号和当前账号怎么切换？",
            lead: "切换账号前先核对登录来源，保存手头的任务并备份设置。",
            category: Category::Account, minutes: 2,
            keywords: if linux { "切换账号 官方账号 当前账号 ChatGPT Claude 账号 中转 切回 登录 401 Please run /login 报错 备份" } else { "切换账号 官方账号 当前账号 ChatGPT Claude 账号 中转 切回 登录 401 Please run /login 报错 备份 Claude Desktop" },
            steps: vec![
                Step::new("确认正在使用的账号", "左下角显示星芒当前登录身份。另行登录的 Claude 或 ChatGPT 可能使用自己的账号，请在对应工具中核对。", Account),
                Step::new("先保留一份原配置", "切换前记下原来的来源。在设置中查看可用备份，确认需要保留的项目文件也有单独副本。", Backups),
                Step::new("重新打开工具", "在工具可用的账号选项中选择所需来源。保存工作，完全退出后再打开，旧窗口可能仍沿用上次的账号。", Home),
                Step::new("按提示完成官方登录", "切回官方账号时，请在工具自己的登录窗口完成验证。检查页可以帮助核对本机入口。", Inspect)
                    .extra(&[("切换后仍提示 401 或「Please run /login」？", "确认打开了正确的程序，并检查当前登录状态。请勿把登录验证码、密钥或配置原文发给客服。")]),
            ], reminders: &[],
        },
        Topic {
            id: "launch", title: "打开 Codex 后，怎么开始用？",
            lead: "先发送一个问题，再尝试处理文件。每次描述清楚一项任务即可。",
            category: Category::Start, minutes: 4,
            keywords: "Codex 桌面端 打开 启动 聊天 文件夹 项目 第一次对话 New chat 记录 权限",
            steps: vec![
                Step::new("打开 Codex 窗口", "从首页找到 Codex 桌面端。若已有窗口，请先回到该窗口，确认左上角选择了「Codex」。", Home),
                Step::new("先发送一条简单消息", "新建对话，复制下面这句话并发送。确认能正常收到回复后再继续。", Home)
                    .example("请帮我列一份今天的工作计划，先问我有哪些事情要做。")
                    .extra(&[("发送后提示「提交消息时出错」？", "切换到「Codex」后重试。ChatGPT 的「聊天」和「工作」需要使用相应的 ChatGPT 账号。")]),
                Step::new("需要处理文件时，再添加本地项目", "选择专门的练习文件夹，先让 Codex 介绍其中的内容。确认操作范围后再要求修改文件。", Home),
                Step::new("下次继续原来的对话", "同一任务请在 Codex 原对话里继续，更换目标时再新建对话。星芒的记录页还可以查看本机导出的对话备份。", Records),
            ], reminders: &[],
        },
        Topic {
            id: "account", title: "账号、充值与额度",
            lead: "确认当前账号，核对余额和每次调用的费用。",
            category: Category::Account, minutes: 4,
            keywords: if legacy { "个人中心 登录 邮箱 密码 余额 充值 订阅 兑换码 订单 Key 费用" } else { "个人中心 登录 注册 QQ邮箱 密码 余额 充值 订阅 兑换码 订单 Key 费用" },
            steps: vec![
                Step::new("在个人中心确认当前账号", "点击左下角的账号区域，核对名称。若窗口中标有「示例」，其中的余额与用量只用于演示。", Account),
                Step::new("分清账号密码、密钥和模型分组", "密码用于登录，密钥是工具调用 AI 的凭证。请在「密钥管理」查看已配置的分组和额度。日常使用通常无需复制密钥。", Keys),
                Step::new("充值或兑换后确认到账", "先在首页查看余额和可用入口。付款后若余额没变化，核对账号和订单状态，再向客服说明情况，请勿重复付款。", Home),
                Step::new("查看每次调用消耗了多少", "登录后打开用量账单。先选时间范围，再查看调用明细，核对时间、模型和消费金额。", Usage)
                    .extra(&[("为什么有多笔费用？", "一次任务可能触发多次调用。请按时间和模型核对，若仍有疑问，联系支持时只提供必要的订单或请求信息。")]),
            ], reminders: &[],
        },
        Topic {
            id: "chat", title: "直接聊天与生成图片",
            lead: "在创作页开始新对话，试着起草文案，或让 AI 帮你整理生成图片的提示。",
            category: Category::Start, minutes: 3,
            keywords: "聊天 问答 文案 图片 生图 发送 停止 分组 模型 新对话 历史",
            steps: vec![
                Step::new("打开聊天，选择模型", "从「创作」进入聊天。先确认当前账号和模型，看到本地示例提示时可以先练习发送消息。", Chat),
                Step::new("先发送一个简单明确的问题", "写明任务内容、面向的读者和希望的输出格式。复制示例后，把其中的进度换成自己的内容。", Chat)
                    .example("请写一封客户进度说明，本周完成首页，下周做支付。语气专业，200 字以内。"),
                Step::new("整理图片提示", "请 AI 帮你写明主体、环境、风格和画面比例。将整理好的提示复制给支持图片生成的工具。", Chat)
                    .example("一只橘猫坐在窗边看雨，温暖的室内灯光，水彩插画，方形构图，不要文字。"),
                Step::new("找回历史，谨慎重试", "在对话列表中搜索标题，打开原来的对话。重新生成或修改后重发可能产生新的调用费用，先确认上一次请求的状态。", Chat),
            ], reminders: &[],
        },
        Topic {
            id: "sessions", title: "记录",
            lead: "在本机打开对话备份，搜索正文，查看或导出需要保留的内容。",
            category: Category::Start, minutes: 3,
            keywords: "记录 会话 历史 搜索 接着聊 继续对话 续接 归档 恢复 导出 Markdown 保留期 本机",
            steps: vec![
                Step::new("找到要查看的对话", "在记录页先打开内置示例，或自行选择 JSON、JSONL 格式的对话备份。这里只读取你选中的文件。", Records),
                Step::new("按关键词查找", "输入标题或项目关键词。勾选正文搜索后，范围会扩展到已经载入的消息。", Records),
                Step::new("查看和导出", "打开一条记录，核对时间和内容。导出前检查有没有账号、个人资料或密钥，再选择保存位置。", Records),
                Step::new("保留原始备份", "清空预览后重新选择原文件即可再次查看。想继续之前的任务，请回到原来的工具和项目。", Records)
                    .extra(&[("为什么没有「继续对话」？", "导入的是对话副本。仅凭副本不能确认原来的工作目录、工具和会话仍然可用。")]),
            ], reminders: &[],
        },
        Topic {
            id: "canvas", title: "画布：从项目到生成结果",
            lead: "从一张文本卡片开始，添加图片、连线，保存第一个工作流。",
            category: Category::Tools, minutes: 5,
            keywords: "画布 节点 工作流 项目 生图 素材 模板 生成 保存 裁剪 宫格切片",
            steps: vec![
                Step::new("打开画布，创建练习项目", "在「创作」选择「新建画布」。已有项目可点「打开画布」，选择 .xmcanvas 文件。", Create),
                Step::new("准备文字和图片", "在画布上按 T 插入文本，按 I 插入图像。选中图片节点，载入示例原图，练习裁剪和宫格切片。", Canvas),
                Step::new("连接卡片", "从卡片右边的圆点拖向下一张卡片，建立连接。再次连接即可断开。在画布内按 / 查看快捷键。", Canvas),
                Step::new("检查结果并保存", "先保存到新的 .xmcanvas 文件，编辑后再保存一次。可在项目文件夹查看上一次的备份，打开备份后请另存。", Create),
            ], reminders: &[],
        },
        Topic {
            id: "video", title: "视频剪辑：一句话生成短视频",
            lead: "先在画布上规划分镜、字幕和配乐，再将素材交给视频工具合成。",
            category: Category::Tools, minutes: 5,
            keywords: "视频 剪视频 剪辑 生成视频 短视频 分镜 字幕 配乐 背景音乐 拼视频 成片 淡入淡出",
            steps: vec![
                Step::new("用一句话描述想法", "写下人物、地点、事件和氛围。让聊天工具把这句话分成几个镜头，每个镜头注明时长和画面。", Home)
                    .extra(&[("为什么没有「分镜视频」？", "当前工作台提供画布和素材整理，可以先保存分镜草稿。生成视频和合成成片需要在支持这些功能的工具里完成。")]),
                Step::new("修改分镜并配图", "按 T 建立每个镜头的文字说明。需要参考图时按 I 添加图像，将文字和对应画面排在一起。", Canvas),
                Step::new("逐段确认画面", "把镜头说明交给可用的视频工具。需要计费时，先核对片段时长和费用，再生成下一段。", Canvas),
                Step::new("整理配乐和字幕", "按镜头顺序标记字幕、音乐进入和结束的位置。保存项目和素材副本，合成后检查衔接、音量和字幕。", Create),
            ], reminders: &[],
        },
        Topic {
            id: "cli", title: "进阶：安装与使用命令行工具",
            lead: if linux { "在终端中用 Codex CLI、Claude Code 或 Grok CLI 处理项目。" } else { "命令行工具让你在终端中处理项目。仅使用 Codex 桌面端可跳过本章。" },
            category: Category::Tools, minutes: 5,
            keywords: "CLI 命令行 终端 Claude Code Codex CLI Grok Node.js npm Python Git 安装 首次命令 接着聊 继续对话",
            steps: vec![
                if linux {
                    Step::new("检查运行环境", "先检查 Node.js 和 Git。若使用 Debian 或 Ubuntu 且缺少 Git，可在终端中确认下方命令后自行安装。命令行工具本身不要求 Python。", Inspect)
                        .example("sudo apt install -y git")
                } else {
                    Step::new("检查运行环境", "先查看 Node.js、Git 的检测结果。命令行工具本身不要求 Python，Windows 版 Grok 也不需要 Node.js。", Inspect)
                        .extra(&[("Claude Code 为什么提示 Git？", "Windows 版 Claude Code 可能需要 Git Bash。安装 Git 后请重新打开终端，再回到检查页核对。")])
                },
                Step::new("准备命令行工具", "从首页选择要用的工具，核对安装与配置页的目标位置。独立预览区可用来练习安装和填写设置。", Home),
                Step::new("选择这次的工作文件夹", "先选择一个具体的练习目录，放入几份可公开的示例文件。不要选择整个磁盘或用户主目录。", Home),
                Step::new("发送第一个任务", "打开工具后输入下方示例。先读回答，确认它理解了项目，再决定是否允许它修改内容。", Home)
                    .example("用中文介绍一下这个项目是做什么的，再指出最值得先读的三个文件。")
                    .extra(&[("自行打开终端时如何启动？", "在工具已安装且能从终端找到时，Claude Code 对应 claude，Codex CLI 对应 codex，Grok CLI 对应 grok。")]),
            ], reminders: &[],
        },
        Topic {
            id: "editor", title: "在 VS Code 或 Cursor 里用 Claude Code",
            lead: "在编辑器中安装官方扩展，再用一个练习项目确认它能读到正确的文件。",
            category: Category::Tools, minutes: 3,
            keywords: "VS Code VSCode Cursor 编辑器 插件 扩展 Claude Code 侧边栏 登录 Anthropic IDE /ide",
            steps: vec![
                Step::new("确认 Claude Code 可用", "先在首页核对 Claude Code 的安装状态。在实际使用的终端中确认可以正常启动。", Home),
                Step::new("在编辑器中安装官方扩展", "打开 VS Code 或 Cursor 的扩展市场，搜索 Claude Code，核对发布者为 Anthropic 后再安装。", Home),
                Step::new("打开一个练习项目", "点击编辑器侧边栏的 Claude 图标，按界面提示确认账号。先让它说明当前文件的用途。", Home),
                Step::new("仍提示登录时检查环境", "确认编辑器和终端使用同一个系统账号和运行环境。修改配置后，完全退出编辑器再打开。", Inspect),
            ], reminders: &[],
        },
        Topic {
            id: "mcp", title: "连接浏览器和文件夹",
            lead: "了解 MCP 插件能访问的内容，在插件目录查看适用工具和权限范围。",
            category: Category::Tools, minutes: 4,
            keywords: "MCP MCP 服务器 浏览器 外接工具 插件 精选 推荐 连接 本地程序 网络服务 授权 JSON",
            steps: vec![
                Step::new("先了解插件能做什么", "在插件目录搜索「浏览器」或「本地文件」。打开详情，查看插件的功能和支持的工具。", Extensions)
                    .extra(&[("读项目文件一定要装插件吗？", "已经在项目目录运行的工具通常能读取允许范围内的文件。需要其他服务时再考虑增加插件。")]),
                Step::new("核对来源和权限", "只使用来源明确的插件。文件夹请选择具体项目目录，并检查读写范围。目录预览不会替你安装或授权。", Extensions),
                Step::new("在目标工具里确认连接", "按目标工具说明连接后，先试一个简单的只读任务，例如读取你指定的公开网页标题。", Extensions)
                    .example("请帮我打开指定的公开页面，并告诉我页面标题。"),
                Step::new("连接失败怎么办", "核对目标工具、插件版本和服务状态。需要授权时仅在对应服务的正式登录窗口处理。", Inspect),
            ], reminders: &[],
        },
        Topic {
            id: "skills", title: "技能",
            lead: "技能是一份可重复使用的操作说明。先了解它的用途和适用范围，再决定是否启用。",
            category: Category::Tools, minutes: 4,
            keywords: "技能 Skill SKILL.md 导入 全局 当前项目 启用 来源 文件夹",
            steps: vec![
                Step::new("先了解什么是技能", "打开插件页，切换到「技能」。查看名称、用途和适配的工具，区分内置技能与自己添加的技能。", Extensions),
                Step::new("查看技能清单", "在目标工具里核对技能目录和 SKILL.md。可以选择导出的清单文件，在星芒中查看已有条目。", Extensions),
                Step::new("确认生效", "在已启用该技能的工具中，提出与它用途相关的任务。检查输出是否遵循说明。", Extensions)
                    .extra(&[("为什么未触发？", "确认当前项目处于技能的适用范围内，名称和用途匹配。调整后请打开新对话再试。")]),
                Step::new("看不到技能怎么办", "核对清单格式、工具筛选和搜索词。查看清单不会替你安装技能，也不会更改原来的技能目录。", Extensions),
            ], reminders: &[],
        },
        Topic {
            id: "plugins", title: "官方插件和插件市场",
            lead: "插件可能包含命令、技能和连接。先选对目标工具，再核对发布者和来源。",
            category: Category::Tools, minutes: 4,
            keywords: "插件 plugin 市场 官方市场 插件市场 Claude 官方 GPT 官方 安装 来源 仓库 更新",
            steps: vec![
                Step::new("确认插件适用的工具", "在插件页分别查看 Claude 官方和 GPT 官方目录。不同工具支持的插件格式可能不同。", Extensions),
                Step::new("选择可信来源", "打开插件详情，核对名称、用途和发布者。目录只用于查看，请在支持该插件的工具中完成安装。", Extensions)
                    .extra(&[("市场入口和来源有什么要求？", "优先通过工具自身的官方目录查找。第三方来源应先核对作者和权限，避免直接执行来历不明的安装指令。")]),
                Step::new("确认安装状态", "在目标工具中检查插件是否启用。若有本机导出的清单，可在插件页打开清单并按名称查找。", Extensions),
                Step::new("安装后无反应怎么办", "重新打开目标工具，检查当前项目和插件所需权限。仍有问题时，请记录插件名称、版本和出错步骤。", Support),
            ], reminders: &[],
        },
        Topic {
            id: "phone-remote", title: "用手机遥控 Codex",
            lead: "在遥控页核对飞书或微信的准备条件，先确认手机任务可以操作的文件夹。",
            category: Category::Tools, minutes: 4,
            keywords: "手机 遥控 远程 飞书 微信 ClawBot 机器人 配对 配对码 不在电脑前",
            steps: vec![
                Step::new("找到「遥控」，选择工作文件夹", "选择一个具体的练习项目。请勿把整个桌面、主目录或磁盘作为工作范围。", Remote),
                Step::new("选择飞书或微信", "查看对应平台的准备说明。当前工作台可核对准备条件，不会替你登录机器人。", Remote),
                Step::new("了解配对范围", "核对允许连接的账号、设备和文件夹。只有选好文件夹还不能接收手机任务，请以工具实际连接状态为准。", Remote),
                Step::new("确认操作再继续", "先用只读任务检查工作目录。遇到文件修改、发送数据等操作，确认任务内容和影响后再授权。", Remote),
            ], reminders: &[],
        },
        Topic {
            id: "safety", title: "备份、更新与数据",
            lead: "修改配置前请先备份，更新前请保存工作，项目文件请另行保管。",
            category: Category::Trouble, minutes: 3,
            keywords: if linux { "备份 恢复 更新 自动更新 退回 授权 重置 数据 隐私 卸载 版本 磁盘满 空间不够 清理 安装窗口 应用菜单" } else { "备份 恢复 更新 自动更新 退回 授权 重置 数据 隐私 卸载 版本 Mac 钥匙串 开机密码 始终允许 C 盘 磁盘满 空间不够 清理" },
            steps: vec![
                Step::new("先备份工具配置", "从设置进入「备份迁移」，核对备份时间、工具和范围。配置备份不包含整个项目或所有聊天记录。", Backups),
                if linux {
                    Step::new("安装新版本", "在设置中核对当前版本。保存工作后退出星芒，用系统安装窗口打开适用的 deb 安装包。完成后从应用菜单打开，再核对版本。", Version)
                        .extra(&[("磁盘空间不足导致无法下载更新？", "先查看下载目录和系统分区的剩余空间。保留项目及备份，确认旧安装包不再需要后再清理。")])
                } else {
                    Step::new("确认星芒与工具的版本", "在设置的「版本更新」核对星芒版本。更新前请保存当前任务。AI 工具的版本要在首页对应卡片中单独核对。", Version)
                        .extra(&[
                            ("磁盘空间不足导致无法下载更新？", "查看系统盘和下载位置的剩余空间。请先保留项目和备份，核对不再需要的旧安装包后再清理。"),
                            ("Mac 更新后弹出钥匙串密码框？", "先核对发起请求的应用和访问项目。不确定来源时请取消，向客服确认后再继续。"),
                        ])
                },
                Step::new("了解哪些数据需要另行保存", "更换电脑或清理文件前，单独保留项目、素材和重要记录。可到「隐私数据」查看账号和文档说明。", Privacy),
            ], reminders: &[],
        },
        Topic {
            id: "runtime-mac", title: "Mac 上准备 Node.js 和 Python",
            lead: "先检查需要哪一项。使用桌面端可跳过，命令行工具本身无需 Python。",
            category: Category::Tools, minutes: 4,
            keywords: "Mac macOS 苹果 CLI 命令行 Node.js npm Python Homebrew brew pkg 环境",
            steps: vec![
                Step::new("确认缺少哪一项", "在检查页核对 Node.js 和 Python。仅在要使用的插件或项目明确需要 Python 时再安装。", Inspect),
                Step::new("选择 Node.js 的安装方式", "先看工具卡片上的准备说明。已经有可用版本时，无需重复安装。需要自行安装时，选择下方一种方式即可。", Home),
                Step::new("已经安装 Homebrew", "打开终端，只执行需要的那一行。第一行用于 Node.js，第二行用于 Python。复制示例不会自动执行。", Home)
                    .example("brew install node\nbrew install python")
                    .extra(&[("不知道 Homebrew 是什么？", "这是 Mac 上的包管理工具。没有安装过时，可以直接使用下一步的官方安装包。")]),
                Step::new("没有安装 Homebrew", "从 Node.js 或 Python 官网选择对应的 macOS 安装包，核对来源后打开 .pkg 文件，按系统提示完成。", Home),
                Step::new("安装后返回重新检测", "关闭旧终端，重新打开星芒并查看检查结果。如果路径仍未生效，先记录版本和提示再联系客服。", Inspect),
            ], reminders: &[],
        },
        Topic {
            id: "mac-desktop-apps", title: "Mac 上装桌面端",
            lead: "选择要用的桌面应用，核对安装位置后再回到星芒检测。",
            category: Category::Tools, minutes: 4,
            keywords: "Mac macOS 苹果 Codex ChatGPT Claude Desktop 桌面端 安装指南 一键安装 dmg pkg 应用程序 arm64 检测不到",
            steps: vec![
                Step::new("选择要使用的桌面端", "Codex 桌面端和 Claude Desktop 可按需要选择。先在首页查看本机是否已经安装。", Home)
                    .extra(&[("Codex 桌面端安装后为何名为 ChatGPT？", "Mac 上可能显示为 ChatGPT。打开应用后再选择 Codex 模式。")]),
                Step::new("核对 Mac 安装包", "通过官方渠道获取 macOS 版。若需要选择芯片类型，请先在「关于本机」核对 Apple 芯片或 Intel。", Home),
                Step::new("安装到「应用程序」文件夹", "打开 .dmg 后按安装说明将应用放入「应用程序」。仅打开磁盘映像不会完成安装。", Home)
                    .extra(&[("放在「下载」文件夹中为何无法识别？", "检测会查找标准安装位置。请确认应用已放入系统或个人的「应用程序」目录。")]),
                Step::new("重新检测，确认已连接", "打开应用确认能正常启动，然后返回星芒重新检测。更换配置后，可先用 ⌘Q 完全退出再打开。", Inspect),
            ], reminders: &[],
        },
        Topic {
            id: "undo", title: "AI 修改出错，如何撤回？",
            lead: "先停止继续修改，核对受影响的文件，再选择合适的恢复方式。",
            category: Category::Trouble, minutes: 2,
            keywords: "撤回 撤销 退回 还原 恢复 改坏了 改错了 回到之前 rewind undo Esc 留一份 复制文件夹",
            steps: vec![
                Step::new("在 Claude Code 中查看回退选项", "输入框为空时可连按两次 Esc，或输入 /rewind。核对可恢复的文件和时间点，保留现有副本后再确认。", Home),
                Step::new("确认回退范围", "终端命令或其他程序造成的更改可能不在恢复范围内。先检查版本管理记录、文件备份和工具自己的历史记录。", Home),
                Step::new("检查 Codex 的修改", "逐个核对文件差异，只恢复本次不需要的修改。工具配置备份和项目文件应分别保管。", Backups),
            ], reminders: &[],
        },
        Topic {
            id: "messages", title: "出现此提示怎么办",
            lead: "查找提示中的关键词，展开对应说明，再按说明处理。",
            category: Category::Trouble, minutes: 4,
            keywords: "报错 提示 安装失败 更新失败 登录过期 密钥失效 余额 证书 网络 配置被改过 检测失败 文件夹 日志",
            steps: vec![
                Step::new("无法安装或更新", "先记下失败提示和工具名称，确认上一次安装已经结束。", Support)
                    .extra(&[
                        ("磁盘可用空间不足", "查看系统盘和安装位置的可用空间。清理之前请单独保留项目和重要备份。"),
                        ("无法写入安装目录", "确认目标位置存在、当前账号可写，并检查是否有其他应用正在使用相关文件。"),
                        ("安装被杀毒软件拦截", "暂停安装，先核实来源和系统提示。不要关闭安全防护。"),
                        ("工具正在运行", "保存当前任务并完全退出对应工具，再尝试更新。"),
                        ("下载超时", "确认网络可用，稍后重试。多次失败请记录失败时间和步骤。"),
                    ]),
                Step::new("无法连接或登录", "区分本机环境、网络状态、账号登录和余额问题。", Inspect)
                    .extra(&[
                        ("网络连接失败或连接被网络拦截", "确认网络能正常使用。在设置中查看当前线路，记录问题发生的时间和工具。"),
                        ("证书日期校验失败", "核对电脑的系统日期、时间和时区。请勿跳过证书校验。"),
                        ("请求次数过多", "暂停重复尝试，按提示等待后再试。"),
                        ("登录已过期", "保存当前工作，在个人中心重新登录，再回到原来的工具。"),
                        ("密钥失效", "核对账号和密钥来源。不要在反馈中粘贴密钥、验证码或完整配置。"),
                        ("余额已用尽", "打开个人中心核对余额与用量，确认当前使用的账号。"),
                    ]),
                Step::new("命令行工具中报错", "请找到报错中的关键词，核对对应的账号或额度。", Account)
                    .extra(&[
                        ("「用户额度不足」或「Insufficient account balance」", "查看当前账号余额和用量，确认费用是否来自预期的工具。"),
                        ("「token quota is not enough」或「Quota exceeded」", "密钥可用额度和账号余额可能不同，请分别核对。"),
                        ("「401 无效的令牌」或「Authentication required … Run /login」", "确认工具正在使用预期的登录方式。需要官方登录时，请在对应工具里完成。"),
                    ]),
                Step::new("首页和打开文件夹时", "确认提醒针对的是程序、配置，还是工作目录。先核对具体位置。", Home)
                    .extra(&[
                        ("配置已变更或连接设置待修复", "先备份现有内容，再确认是哪一个工具修改了配置。"),
                        ("检测失败或无法打开", "核对程序是否完整安装，先从系统中打开它，再回到星芒检查入口。"),
                        ("该文件夹范围过大", "选择一个具体的项目文件夹，避免将磁盘根目录、整个桌面或用户主目录作为操作范围。"),
                    ]),
                Step::new("仍无法解决？", "把失败步骤、系统版本和界面提示整理到「反馈与客服」，核对报告后再自行发送。", Support)
                    .extra(&[("反馈报告里有什么？", "报告可包含版本和本机入口检查结果。发送前请预览，并遮挡截图中的个人资料和凭据。")]),
            ], reminders: &[],
        },
        Topic {
            id: "trouble", title: "出问题怎么办",
            lead: "找到与你遇到的情况相符的步骤，按顺序核对。无需先重装所有工具。",
            category: Category::Trouble, minutes: 4,
            keywords: if linux { "Codex 安装 未识别 终端 打不开 不回复 检查 诊断 网络 密钥 余额 额度 反馈 客服" } else { "Codex 桌面端 安装 未识别 没检测到 当前账号 待连接 英文 中文 报错 失败 打不开 不回复 检查 诊断 网络 密钥 余额 额度 反馈 客服" },
            steps: {
                let mut steps = if linux {
                    vec![Step::new("点击「打开」后未看到终端窗口", "先确认本机终端能正常打开，再核对命令行工具和所选工作文件夹。", Home)]
                } else {
                    vec![
                        Step::new("已安装但未识别", "确认本机可以正常打开 Codex 桌面端，再检查系统账号和安装位置。安装 Codex CLI 并不会同时安装桌面端。", Home),
                        Step::new("已连接但无法打开", "确认程序已安装。保存已有任务，检查是否有仍在运行的窗口，再回到工具卡查看启动结果。", Home),
                        Step::new("发送消息提示「提交消息时出错」", "如见到 Work browser access requires an authenticated account，请检查左上角模式。ChatGPT 的「聊天」和「工作」需要相应账号，使用 Codex 时请切换到「Codex」。", Home),
                    ]
                };
                steps.push(Step::new("可以打开但无回复", "先核对使用的工具和账号，再查看网络、余额和最近的报错。检查页只核对本机入口，不能证明服务已经连通。", Inspect));
                steps.push(Step::new("预览报告后联系客服", "说明在哪一步遇到问题，附上已经遮挡敏感信息的提示。预览无误后，再通过客服入口联系。", Support));
                steps
            }, reminders: &[],
        },
    ];
    if linux {
        topics.retain(|t| {
            !matches!(
                t.id,
                "install" | "config" | "launch" | "runtime-mac" | "mac-desktop-apps"
            )
        });
    }
    topics
}
