//! Explicit, single-use project selection for a signed-in CLI. The local
//! trial never acquires a path, creates a project or opens a terminal.
use super::theme::{ButtonKind, Tone, ToolsTheme};
use super::*;
use distribution::launch::{self as terminal, Session};
use profiles::{
    project::{self, Kind, Presence},
    project_note,
    workspace_plan::{self as plan, History, Instructions, Mode, Step, Writability},
};
use xingmang_account_service::{installation::Installation, provision::LaunchReview};
use xingmang_storage::{
    profile_tx::standing_io::directory_id,
    project_write::{self, StarterPlan, StarterReceipt},
};

const CHANGED: &str = "项目或账号状态有变化，请重新选择后再打开。";
const NOT_INSTALLED: &str = "请先安装或复检预览区中的工具。";
const UNSUPPORTED: &str = "当前系统的交互式终端还在适配。";
pub(super) const RUNNING: &str = "该工具正在独立终端中运行，请退出终端后再操作。";

type Identity = (u64, u64);

fn access(result: project_write::Writability) -> Writability {
    match result {
        project_write::Writability::Writable => Writability::Writable,
        project_write::Writability::Denied => Writability::Denied,
        project_write::Writability::ReadOnly => Writability::ReadOnly,
        project_write::Writability::Unknown => Writability::Unknown,
    }
}

fn can_probe(tool: Tool, kind: Kind, requested: bool) -> bool {
    requested
        && profiles::TOOLS.contains(&tool)
        && matches!(
            kind,
            Kind::Ordinary | Kind::Desktop | Kind::Documents | Kind::Downloads
        )
}

enum Folder {
    Existing(PathBuf, bool),
    Created(StarterReceipt),
}

fn outside_preview(root: &Path, path: &Path) -> Result<()> {
    let preview = directory_id(root)?;
    if path.starts_with(root)
        || path
            .ancestors()
            .any(|parent| directory_id(parent).ok() == Some(preview))
    {
        return Err("请在独立预览目录之外选择项目。");
    }
    Ok(())
}

fn starter_plan(
    root: &Path,
    home: &Path,
    documents: Option<&Path>,
    one_drive: &[PathBuf],
) -> Result<StarterPlan> {
    let plan = StarterPlan::prepare(home, documents, one_drive)?;
    // Both locations may be used when Documents denies creation. Do not
    // wait until after mkdir to reject a redirected system folder.
    outside_preview(root, home)?;
    if plan.uses_documents() {
        outside_preview(root, documents.ok_or(CHANGED)?)?;
    }
    Ok(plan)
}

struct Project {
    path: PathBuf,
    home: PathBuf,
    state: project::Preflight,
    identity: Identity,
    display: plan::Plan,
    created: Option<StarterReceipt>,
    access: Option<Writability>,
    note: Option<project_note::Prepared>,
    add_note: bool,
}

impl Project {
    fn review(
        root: &Path,
        tool: Tool,
        home: PathBuf,
        folder: Folder,
        current: impl Fn() -> bool,
    ) -> Result<Self> {
        let (path, requested, created) = match folder {
            Folder::Existing(path, requested) => (path, requested, None),
            Folder::Created(receipt) => {
                receipt.check()?;
                (receipt.path().to_owned(), false, Some(receipt))
            }
        };
        let identity = directory_id(&path)?;
        outside_preview(root, &path)?;
        let state = project::inspect(&path, &home).map_err(|e| e.message())?;
        if !current() || directory_id(&path)? != identity {
            return Err(CHANGED);
        }
        let tested = if let Some(receipt) = &created {
            receipt.check()?;
            if identity != receipt.identity() {
                return Err(CHANGED);
            }
            Some(access(receipt.writability()))
        } else if can_probe(tool, state.kind, requested) {
            Some(access(project_write::inspect(&path, identity)?))
        } else {
            None
        };
        // The note preview already checked the creation record. A failed
        // lookup must never turn into permission to offer another document.
        let prepared = project_note::prepare(root, &path, identity, &home, tool).ok();
        let instructions = prepared
            .as_ref()
            .map_or(Instructions::Unknown, project_note::Prepared::instructions);
        let history = match instructions {
            Instructions::Missing => History::NeverCreated,
            Instructions::Removed => History::Created,
            _ => History::Unknown,
        };
        let mut display = plan::plan(
            tool,
            planner::current_platform().ok_or(UNSUPPORTED)?,
            Mode::New,
            &path,
            &state,
            tested.unwrap_or(Writability::Unknown),
            history,
        )?;
        // prepare() also catches case variants on case-sensitive volumes.
        if instructions == Instructions::Existing && display.instructions != Instructions::Skipped {
            display.instructions = Instructions::Existing;
        }
        let note = prepared.filter(|_| {
            display.instructions == Instructions::Missing
                && !matches!(tested, Some(Writability::Denied | Writability::ReadOnly))
        });
        let item = Self {
            path,
            home,
            state,
            identity,
            display,
            created,
            access: tested,
            note,
            add_note: false,
        };
        item.check()?;
        if !current() {
            return Err(CHANGED);
        }
        Ok(item)
    }

    fn check(&self) -> Result<()> {
        if let Some(receipt) = &self.created {
            receipt.check()?;
        }
        if directory_id(&self.path)? != self.identity
            || project::inspect(&self.path, &self.home).map_err(|e| e.message())? != self.state
            || directory_id(&self.path)? != self.identity
        {
            return Err(CHANGED);
        }
        Ok(())
    }

    fn commit_note(&mut self, current: impl Fn() -> bool) -> Result<()> {
        if !self.add_note {
            return Ok(());
        }
        if self.display.step() != Step::Ready || !current() {
            return Err(CHANGED);
        }
        self.check()?;
        let note = self.note.take().ok_or(CHANGED)?;
        if !note.commit(true, &current)? {
            return Err(CHANGED);
        }
        // Only our own expected change is allowed. Do not silently adopt
        // settings, warnings or a different directory that appeared meanwhile.
        self.state.instructions = Presence::Present;
        self.display.instructions = Instructions::Existing;
        self.add_note = false;
        self.check()?;
        if !current() {
            return Err(CHANGED);
        }
        Ok(())
    }

    fn placement(&self) -> Option<&'static str> {
        let receipt = self.created.as_ref()?;
        Some(if receipt.moved_from_documents() {
            "文档目录无法写入，已改在用户主目录的 XingmangProjects 下新建。"
        } else if receipt.path().parent().and_then(Path::parent) == Some(self.home.as_path()) {
            "已在用户主目录的 XingmangProjects 下新建。"
        } else {
            "已在文档目录的 XingmangProjects 下新建。"
        })
    }
}

// A second permit from the same sign-in remains revocable while LaunchReview
// owns the first one. No model or key lookup occurs before final approval.
enum Route {
    Trial,
    Start(Box<Installation>),
    Choose(Box<Selection>),
    #[cfg(feature = "ui-tests")]
    Example,
}

pub(super) struct Query {
    session: Installation,
    generation: u64,
    route: Route,
    probe: bool,
    selected: Option<PathBuf>,
}

struct Selection {
    root_id: Identity,
    tool: Tool,
    channel: Channel,
    account: LaunchReview,
}

pub(super) struct Starter {
    session: Installation,
    selection: Box<Selection>,
    home: PathBuf,
    home_id: Identity,
    plan: StarterPlan,
}

pub(super) struct Review {
    project: Option<Project>,
    account: LaunchReview,
    channel: Channel,
    version: String,
}

fn installed(root: &Path, tool: Tool, stop: &AtomicBool) -> Result<Channel> {
    directory_id(root).map_err(|_| NOT_INSTALLED)?;
    distribution::active_channel(root, tool, stop)?.ok_or(NOT_INSTALLED)
}

fn live(session: &Installation, stop: &AtomicBool) -> bool {
    !stop.load(Ordering::Acquire) && session.current() && session.account().realm() == realm()
}

impl Query {
    #[cfg(feature = "ui-tests")]
    pub(super) fn example(session: Installation, generation: u64) -> Self {
        Self {
            session,
            generation,
            route: Route::Example,
            selected: None,
            probe: false,
        }
    }

    pub(super) fn probe(&self) -> bool {
        self.probe
    }

    pub(super) fn review(mut self, root: &Path, tool: Tool, stop: &AtomicBool) -> Result<Receipt> {
        if !live(&self.session, stop) || !TOOLS_MANAGED.contains(&tool) {
            return Err(CHANGED);
        }
        match self.route {
            Route::Trial => {
                if self.selected.is_some() || self.probe {
                    return Err(CHANGED);
                }
                let channel = installed(root, tool, stop)?;
                let account = self.session.review_launch(root, tool, self.generation)?;
                if account.online() || account.realm() != realm() {
                    return Err(CHANGED);
                }
                Review::pending(tool, channel, account, None)
            }
            Route::Start(permit) => {
                if !terminal::supported() || cfg!(feature = "ui-tests") {
                    return Err(UNSUPPORTED);
                }
                let channel = installed(root, tool, stop)?;
                let root_id = directory_id(root)?;
                if permit.account() != self.session.account() || !live(&self.session, stop) {
                    return Err(CHANGED);
                }
                let account = permit.review_launch(root, tool, self.generation)?;
                if !account.online() || account.realm() != realm() || !live(&self.session, stop) {
                    return Err(CHANGED);
                }
                self.route = Route::Choose(Box::new(Selection {
                    root_id,
                    tool,
                    channel,
                    account,
                }));
                Ok(Receipt::Pending(Pending::Location(Box::new(self))))
            }
            Route::Choose(selection) => {
                let path = self.selected.ok_or(CHANGED)?;
                selection.recheck(root, tool, &self.session, stop)?;
                let home = dirs::home_dir().ok_or(CHANGED)?;
                let project =
                    Project::review(root, tool, home, Folder::Existing(path, self.probe), || {
                        live(&self.session, stop)
                    })?;
                Review::pending(tool, selection.channel, selection.account, Some(project))
            }
            #[cfg(feature = "ui-tests")]
            Route::Example => Err(UNSUPPORTED),
        }
    }

    pub(super) fn prepare_starter(
        self,
        root: &Path,
        tool: Tool,
        stop: &AtomicBool,
    ) -> Result<Receipt> {
        let Route::Choose(selection) = self.route else {
            return Err(CHANGED);
        };
        if self.selected.is_some()
            || !selection.current(tool, &self.session, stop)
            || directory_id(root)? != selection.root_id
        {
            return Err(CHANGED);
        }
        let home = dirs::home_dir().ok_or(CHANGED)?;
        let home_id = directory_id(&home)?;
        let roots: Vec<_> = ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]
            .into_iter()
            .filter_map(std::env::var_os)
            .map(PathBuf::from)
            .collect();
        let plan = starter_plan(root, &home, dirs::document_dir().as_deref(), &roots)?;
        if !selection.current(tool, &self.session, stop) || directory_id(&home)? != home_id {
            return Err(CHANGED);
        }
        Ok(Receipt::Pending(Pending::Starter(Box::new(Starter {
            session: self.session,
            selection,
            home,
            home_id,
            plan,
        }))))
    }
}

impl Selection {
    fn current(&self, tool: Tool, session: &Installation, stop: &AtomicBool) -> bool {
        self.tool == tool
            && self.account.online()
            && self.account.realm() == realm()
            && terminal::supported()
            && !cfg!(feature = "ui-tests")
            && live(session, stop)
    }

    fn recheck(
        &self,
        root: &Path,
        tool: Tool,
        session: &Installation,
        stop: &AtomicBool,
    ) -> Result<()> {
        if !self.current(tool, session, stop)
            || directory_id(root)? != self.root_id
            || installed(root, tool, stop)? != self.channel
            || directory_id(root)? != self.root_id
            || !self.current(tool, session, stop)
        {
            return Err(CHANGED);
        }
        Ok(())
    }
}

impl Starter {
    pub(super) fn uses_documents(&self) -> bool {
        self.plan.uses_documents()
    }

    pub(super) fn create(self, root: &Path, tool: Tool, stop: &AtomicBool) -> Result<Receipt> {
        self.selection.recheck(root, tool, &self.session, stop)?;
        if dirs::home_dir().as_deref() != Some(self.home.as_path())
            || directory_id(&self.home)? != self.home_id
            || !live(&self.session, stop)
        {
            return Err(CHANGED);
        }
        let receipt = self.plan.create(true)?;
        receipt.check()?;
        if !live(&self.session, stop) {
            return Err("项目已新建，操作已取消或账号已变化。请重新选择项目。");
        }
        let project = Project::review(root, tool, self.home, Folder::Created(receipt), || {
            live(&self.session, stop)
        })?;
        Review::pending(
            tool,
            self.selection.channel,
            self.selection.account,
            Some(project),
        )
    }
}

fn writability_status(access: Writability) -> (I, Tone, &'static str) {
    match access {
        Writability::Writable => (I::CircleCheck, Tone::Ok, "已通过临时文件写入检查。"),
        Writability::Denied => (I::TriangleAlert, Tone::Warn, "当前账号无权写入这个项目。"),
        Writability::ReadOnly => (
            I::TriangleAlert,
            Tone::Warn,
            "项目所在磁盘只读，工具无法保存改动。",
        ),
        Writability::Unknown => (I::Info, Tone::Neutral, "尚未确认此项目能否写入。"),
    }
}

impl Review {
    fn pending(
        tool: Tool,
        channel: Channel,
        account: LaunchReview,
        project: Option<Project>,
    ) -> Result<Receipt> {
        if account.online() != project.is_some() || account.realm() != realm() {
            return Err(CHANGED);
        }
        let version = distribution::package_for(tool, channel)?.version;
        Ok(Receipt::Pending(Pending::Launch(Box::new(Self {
            project,
            account,
            channel,
            version,
        }))))
    }

    fn question(&self) -> Option<plan::Prompt> {
        self.project.as_ref().and_then(|p| match p.display.step() {
            Step::Ask(q) => Some(q),
            _ => None,
        })
    }

    pub(super) fn run(self, root: &Path, tool: Tool, stop: &AtomicBool) -> Result<Receipt> {
        let Self {
            project,
            account,
            channel,
            ..
        } = self;
        if let Some(p) = &project {
            if p.display.step() != Step::Ready || !account.online() {
                return Err(CHANGED);
            }
            p.check()?;
        }
        let verified = account.verify(stop)?;
        if !verified.matches(root)
            || verified.tool() != tool
            || verified.online() != project.is_some()
        {
            return Err(CHANGED);
        }
        if let Some(mut p) = project {
            p.check()?;
            if p.add_note {
                if installed(root, tool, stop)? != channel {
                    return Err(CHANGED);
                }
                p.commit_note(|| !stop.load(Ordering::Acquire) && verified.check().is_ok())?;
            }
            let home = verified.prepare_home(stop)?;
            terminal::start(root, tool, channel, home, &p.path, stop, || {
                p.check()?;
                verified.check()
            })
            .map(|session| Receipt::Running(session, p.created.is_some()))
        } else {
            let result = xingmang_cli_trial::run_installed(root, channel, verified, stop)?;
            Ok(Receipt::Pending(Pending::Answer(result)))
        }
    }

    pub(super) fn render(
        &self,
        tool: Tool,
        width: f32,
        theme: ToolsTheme,
        cx: &Context<Desk>,
    ) -> Div {
        if let Some(question) = self.question() {
            let project = self.project.as_ref().unwrap();
            let header = theme.section_header(
                I::TriangleAlert,
                match question {
                    plan::Prompt::Sensitive(_) => "确认项目范围",
                    plan::Prompt::WriteDenied => "文件夹无法写入",
                },
                Some((tool.title(), Tone::Warn)),
            );
            let target = theme.subcard().child(
                ToolsTheme::wrap_row(8.)
                    .child(glyph(I::FolderOpen, 15.).text_color(rgb(theme.info)))
                    .child(theme.title(project.display.name.clone()).flex_1().min_w_0()),
            );
            let body = stack().gap(px(8.)).child(target).child(
                theme
                    .banner(I::TriangleAlert, Tone::Warn, question.message())
                    .id("launch-question-alert")
                    .role(Role::Alert)
                    .flex_shrink_0(),
            );
            let actions = ToolsTheme::wrap_row(10.)
                .child(theme.control(
                    "project-another",
                    |s, w, c| {
                        s.dismiss_tool(w, c);
                        s.request_cli(w, c);
                    },
                    Some(I::FolderOpen),
                    "重新选择",
                    ButtonKind::Primary,
                    cx,
                ))
                .child(theme.control(
                    "project-continue",
                    move |s, w, c| s.confirm_directory(question, w, c),
                    Some(I::Check),
                    "继续检查",
                    ButtonKind::Secondary,
                    cx,
                ))
                .child(theme.control(
                    "project-cancel",
                    Desk::dismiss_tool,
                    Some(I::X),
                    "取消",
                    ButtonKind::Ghost,
                    cx,
                ));
            return theme
                .card_for(width)
                .child(header)
                .child(theme.divider())
                .child(body)
                .child(theme.divider())
                .child(actions);
        }

        let line = match self.account.line() {
            Line::Direct => "线路 2",
            Line::Primary => "线路 1",
        };
        let site = match self.account.realm() {
            Realm::Xingmang => "星芒账号",
            Realm::Legacy => "历史账号",
        };
        let online = self.project.is_some();
        let header = ToolsTheme::wrap_row(10.)
            .child(theme.tool_logo(tool, 30.))
            .child(theme.heading(if online {
                "打开独立终端"
            } else {
                "本机试运行"
            }))
            .child(theme.badge(
                if online {
                    "当前账号"
                } else {
                    "示例账号 · 不扣费"
                },
                if online { Tone::Info } else { Tone::Ok },
            ));

        let connection = theme
            .subcard()
            .flex_shrink_0()
            .child(
                ToolsTheme::wrap_row(8.)
                    .child(theme.title(tool.title()))
                    .child(theme.badge(format!("v{}", self.version), Tone::Neutral))
                    .child(theme.badge(self.account.model().to_owned(), Tone::Accent)),
            )
            .child(
                theme
                    .detail_text(format!(
                        "{site}  ·  {line}  ·  {}",
                        if online {
                            "按当前关联的密钥连接中转"
                        } else {
                            "临时副本将改连本机模拟服务"
                        }
                    ))
                    .w_full(),
            );
        let mut body = stack().gap(px(10.)).child(connection);
        if let Some(p) = &self.project {
            let mut project_card = theme.subcard().flex_shrink_0().child(
                ToolsTheme::wrap_row(8.).justify_between().child(
                    row()
                        .flex_1()
                        .min_w_0()
                        .flex_wrap()
                        .items_center()
                        .gap(px(8.))
                        .child(glyph(I::FolderOpen, 15.).text_color(rgb(theme.info)))
                        .child(theme.title(format!("项目    {}", p.display.name)).min_w_0()),
                ),
            );
            if let Some(placement) = p.placement() {
                project_card = project_card.child(
                    theme
                        .detail_text(placement)
                        .w_full()
                        .text_color(rgb(theme.info)),
                );
            }
            if let Some(access) = p.access {
                let (icon, tone, label) = writability_status(access);
                let (fg, _, _) = theme.tone_colors(tone);
                project_card = project_card.child(
                    row()
                        .w_full()
                        .min_w_0()
                        .items_start()
                        .gap(px(7.))
                        .child(
                            div()
                                .pt(px(2.))
                                .flex_shrink_0()
                                .child(glyph(icon, 14.).text_color(rgb(fg))),
                        )
                        .child(
                            theme
                                .detail_text(label)
                                .flex_1()
                                .min_w_0()
                                .text_color(rgb(fg)),
                        ),
                );
            }
            project_card = project_card.child(
                theme
                    .note(
                        if p.note.is_none() && p.display.instructions == Instructions::Missing {
                            "项目内暂无说明，本次保留原状。"
                        } else {
                            p.display.instructions.message()
                        },
                    )
                    .w_full(),
            );
            if p.note.is_some() {
                project_card = project_card.child(
                    theme
                        .choice_row(
                            theme.action("project-note", Desk::toggle_project_note, cx),
                            p.add_note,
                        )
                        .role(Role::CheckBox)
                        .aria_toggled(if p.add_note {
                            Toggled::True
                        } else {
                            Toggled::False
                        })
                        .aria_label("新建 AGENTS.md 项目说明")
                        .items_start()
                        .child(
                            div().pt(px(2.)).flex_shrink_0().child(
                                glyph(
                                    if p.add_note {
                                        I::CircleCheck
                                    } else {
                                        I::Circle
                                    },
                                    16.,
                                )
                                .text_color(rgb(if p.add_note {
                                    theme.ok
                                } else {
                                    theme.info
                                })),
                            ),
                        )
                        .child(
                            theme
                                .detail_text("确认打开时新建 AGENTS.md（中文模板，不覆盖已有文件）")
                                .flex_1()
                                .min_w_0()
                                .text_color(rgb(theme.text)),
                        ),
                );
            }
            if self.account.has_instructions() {
                project_card =
                    project_card.child(theme.note("会带入星芒管理的语言设置或长期嘱咐。").w_full());
            }
            body = body.child(project_card);

            if matches!(
                p.display.claude_settings,
                Presence::Present | Presence::Unknown
            ) {
                body = body.child(
                    theme
                        .banner(
                            I::TriangleAlert,
                            Tone::Warn,
                            "请在 Claude 内核对项目设置和信任提示。",
                        )
                        .flex_shrink_0(),
                );
            }
            for n in &p.display.notices {
                body = body.child(theme.banner(
                    I::TriangleAlert,
                    Tone::Warn,
                    format!("{}    {}", n.label(), n.source.advice()),
                ));
            }
            body = body.child(
                theme
                    .note("只选择可信项目。工具可读取或修改项目文件，请求可能消耗账号额度。密钥会明文保存在此账号的独立终端配置和备份中。已启动的工具不会随账号退出而关闭。")
                    .w_full()
                    .flex_shrink_0(),
            );
        } else {
            body = body.child(
                theme
                    .banner(
                        I::ShieldCheck,
                        Tone::Info,
                        "将核对安装文件和示例配置，请已安装的工具在临时目录回答一个固定问题。不会发送你自己的文件，也不会向星芒发起模型请求。",
                    )
                    .flex_shrink_0(),
            );
        }

        let actions = ToolsTheme::wrap_row(10.)
            .child(theme.control(
                "run-approved",
                Desk::approve_tool,
                Some(I::Check),
                if self.project.as_ref().is_some_and(|p| p.add_note) {
                    "新建说明并打开"
                } else if online {
                    "确认打开"
                } else {
                    "开始试运行"
                },
                ButtonKind::Primary,
                cx,
            ))
            .child(theme.control(
                "run-cancel",
                Desk::dismiss_tool,
                Some(I::X),
                "取消",
                ButtonKind::Secondary,
                cx,
            ));

        theme
            .card_for(width)
            .child(header)
            .child(theme.divider())
            .child(body)
            .child(theme.divider())
            .child(actions)
    }
}

pub(super) fn answer(
    tool: Tool,
    result: &xingmang_cli_trial::Receipt,
    width: f32,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let header = theme.section_header(
        I::CircleCheck,
        "本机试运行通过",
        Some(("已收到模拟回答", Tone::Ok)),
    );
    let summary = theme
        .subcard()
        .flex_shrink_0()
        .child(
            ToolsTheme::wrap_row(8.)
                .child(theme.tool_logo(tool, 24.))
                .child(theme.title(tool.title()))
                .child(theme.badge(format!("v{}", result.version), Tone::Ok))
                .child(theme.badge(result.model.to_owned(), Tone::Accent)),
        )
        .child(
            ToolsTheme::wrap_row(8.)
                .child(theme.badge(format!("HTTP {} 次", result.http), Tone::Info))
                .child(theme.badge(format!("WebSocket {} 次", result.websocket), Tone::Info)),
        )
        .child(theme.detail_text("请求已匹配示例密钥和型号").w_full());
    let note = theme
        .banner(
            I::Info,
            Tone::Neutral,
            "工具读取了这次安装的配置副本，临时目录已清理。线上连通性和余额扣费需另行验证。",
        )
        .flex_shrink_0();
    let body = stack().gap(px(8.)).child(summary).child(note);
    let footer = ToolsTheme::wrap_row(10.).child(theme.control(
        "run-done",
        Desk::dismiss_tool,
        Some(I::Check),
        "完成",
        ButtonKind::Primary,
        cx,
    ));

    theme
        .card_for(width)
        .child(header)
        .child(theme.divider())
        .child(body)
        .child(theme.divider())
        .child(footer)
}

impl Manager {
    pub(in crate::desk) fn has_terminal(&self) -> bool {
        !self.sessions.is_empty()
    }
    pub(super) fn running_cli(&self) -> bool {
        self.sessions.iter().any(|(t, _)| *t == self.tool)
    }
    pub(super) fn blocks_running(&self, activity: Activity) -> bool {
        self.running_cli()
            && matches!(
                activity,
                Activity::Install | Activity::Remove | Activity::Launch
            )
    }
}

impl Desk {
    pub(super) fn request_cli(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let m = &self.manager;
        if self.nav.page() != Page::Manage
            || m.busy()
            || m.confirming()
            || m.composing(cx)
            || !TOOLS_MANAGED.contains(&m.tool)
        {
            return;
        }
        if m.default_mode() == ProfileMode::Original {
            self.manager.mark(
                "预览区已撤回中转配置。请选择来源并确认设置，再试运行。",
                false,
            );
            cx.notify();
            return;
        }
        if m.running_cli() {
            self.manager.mark(RUNNING, true);
            cx.notify();
            return;
        }
        let Some((session, generation, online)) = self.account.installation() else {
            self.require_install_login(w, cx);
            return;
        };
        let route = if online {
            if !terminal::supported() || cfg!(feature = "ui-tests") {
                self.manager.mark(UNSUPPORTED, true);
                cx.notify();
                return;
            }
            let Some((permit, same_generation, true)) = self.account.installation() else {
                return;
            };
            if generation != same_generation || permit.account() != session.account() {
                return;
            }
            Route::Start(Box::new(permit))
        } else {
            Route::Trial
        };
        let query = Box::new(Query {
            session,
            generation,
            route,
            selected: None,
            probe: false,
        });
        self.work_on_tool(Work::ReviewLaunch(query), w, cx);
    }

    fn take_location(&mut self, cx: &mut Context<Self>) -> Option<Box<Query>> {
        let m = &mut self.manager;
        if cfg!(feature = "ui-tests")
            || self.nav.page() != Page::Manage
            || m.busy()
            || m.composing(cx)
            || m.running_cli()
            || !matches!(&m.pending, Some(Pending::Location(_)))
        {
            return None;
        }
        let Some(Pending::Location(query)) = m.pending.take() else {
            return None;
        };
        if !matches!(&query.route, Route::Choose(selection) if selection.tool == m.tool)
            || !query.session.current()
            || !self
                .account
                .installation()
                .is_some_and(|(permit, generation, online)| {
                    online
                        && generation == query.generation
                        && permit.account() == query.session.account()
                })
        {
            m.mark(CHANGED, true);
            cx.notify();
            return None;
        }
        Some(query)
    }

    pub(super) fn toggle_probe(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let m = &mut self.manager;
        if self.nav.page() != Page::Manage
            || m.busy()
            || m.composing(cx)
            || !profiles::TOOLS.contains(&m.tool)
        {
            return;
        }
        if let Some(Pending::Location(query)) = &mut m.pending {
            query.probe = !query.probe;
            w.focus(&self.focus, cx);
            cx.notify();
        }
    }

    pub(super) fn prepare_starter(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(query) = self.take_location(cx) {
            self.work_on_tool(Work::PrepareStarter(query), w, cx);
        }
    }

    pub(super) fn choose_existing(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(mut query) = self.take_location(cx) else {
            return;
        };
        let tag = self.manager.start(Activity::Pick);
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("选择可信的项目文件夹".into()),
        });
        cx.spawn_in(w, async move |this, cx| {
            let answer = picker.await;
            let _ = this.update_in(cx, |s, w, c| {
                if s.manager.serial != tag || s.nav.page() != Page::Manage {
                    return;
                }
                s.manager.active = None;
                if !query.session.current() {
                    s.manager.mark(CHANGED, true);
                    c.notify();
                    return;
                }
                match answer {
                    Ok(Ok(Some(mut paths))) if paths.len() == 1 => {
                        query.selected = paths.pop();
                        s.work_on_tool(Work::ReviewLaunch(query), w, c);
                    }
                    Ok(Ok(None)) => s.manager.pending = Some(Pending::Location(query)),
                    Ok(Ok(Some(paths))) if paths.is_empty() => {
                        s.manager.pending = Some(Pending::Location(query));
                    }
                    _ => s.manager.mark("未能选择单个项目，或登录状态已变化。", true),
                }
                c.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn toggle_project_note(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let m = &mut self.manager;
        if self.nav.page() != Page::Manage || m.busy() || m.composing(cx) {
            return;
        }
        if let Some(Pending::Launch(review)) = &mut m.pending
            && let Some(p) = &mut review.project
            && p.display.step() == Step::Ready
            && p.note.is_some()
        {
            p.add_note = !p.add_note;
            w.focus(&self.focus, cx);
            cx.notify();
        }
    }

    fn confirm_directory(
        &mut self,
        question: plan::Prompt,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(Pending::Launch(review)) = &mut self.manager.pending
            && let Some(p) = &mut review.project
        {
            p.display.answer(question, plan::Choice::Continue);
            w.focus(&self.focus, cx);
            cx.notify();
        }
    }

    pub(super) fn wait_terminal(
        &mut self,
        tool: Tool,
        session: Session,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.manager.sessions.push((tool, session));
        self.manager
            .mark("独立终端已打开。配置变动在下次启动时生效。", false);
        cx.spawn_in(w, async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(800))
                    .await;
                let active = this.update_in(cx, |s, _, c| {
                    let m = &mut s.manager;
                    let Some(i) = m.sessions.iter().position(|(t, _)| *t == tool) else {
                        return false;
                    };
                    let (message, bad) = match m.sessions[i].1.poll() {
                        Ok(None) => return true,
                        Ok(Some(true)) => ("独立终端已退出。", false),
                        Ok(Some(false)) => ("工具以非零状态退出，请检查终端提示。", true),
                        Err(error) => (error, true),
                    };
                    m.sessions.remove(i);
                    m.first.forget(tool);
                    if m.tool == tool && !m.busy() && !m.confirming() {
                        m.mark(message, bad);
                    }
                    c.notify();
                    false
                });
                if !matches!(active, Ok(true)) {
                    break;
                }
            }
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Folder, Instructions, Kind, Project, Step, Tool, Writability, can_probe, starter_plan,
    };
    use std::{fs, path::PathBuf};

    struct Fixture {
        _temp: tempfile::TempDir,
        root: PathBuf,
        home: PathBuf,
        selected: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("preview");
            let home = temp.path().join("user");
            let selected = home.join("project");
            for path in [&root, &home, &selected] {
                fs::create_dir(path).unwrap();
            }
            Self {
                _temp: temp,
                root,
                home,
                selected,
            }
        }

        fn review(&self, tool: Tool, probe: bool) -> Project {
            Project::review(
                &self.root,
                tool,
                self.home.clone(),
                Folder::Existing(self.selected.clone(), probe),
                || true,
            )
            .unwrap()
        }
    }

    #[test]
    fn only_the_reviewed_directory_can_be_used_and_its_settings_are_rechecked() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let root = base.join("preview");
        let selected = base.join("project");
        let home = base.join("user");
        for p in [&root, &selected, &home] {
            std::fs::create_dir(p).unwrap();
        }
        let create = || {
            Project::review(
                &root,
                Tool::Claude,
                home.clone(),
                Folder::Existing(selected.clone(), false),
                || true,
            )
            .unwrap()
        };
        let review = create();
        assert_eq!(review.display.step(), Step::Ready);
        std::fs::create_dir(selected.join(".claude")).unwrap();
        std::fs::write(selected.join(".claude/settings.json"), "{}").unwrap();
        assert!(review.check().is_err());
        let review = create();
        std::fs::rename(&selected, base.join("old")).unwrap();
        std::fs::create_dir(&selected).unwrap();
        std::fs::create_dir(selected.join(".claude")).unwrap();
        std::fs::write(selected.join(".claude/settings.json"), "{}").unwrap();
        assert!(review.check().is_err());
        let home_plan = Project::review(
            &root,
            Tool::Claude,
            home.clone(),
            Folder::Existing(home.clone(), true),
            || true,
        )
        .unwrap();
        assert!(matches!(home_plan.display.step(), Step::Ask(_)));
        assert!(home_plan.access.is_none());
        assert!(home_plan.note.is_none());
        assert!(
            Project::review(
                &root,
                Tool::Claude,
                home,
                Folder::Existing(root.clone(), true),
                || true
            )
            .is_err()
        );
    }

    #[test]
    fn probe_is_scoped_to_an_approved_supported_folder() {
        let f = Fixture::new();
        assert!(f.review(Tool::Grok, false).access.is_none());
        let agy = f.review(Tool::AntigravityCli, true);
        assert!(agy.access.is_none() && agy.note.is_none());
        assert_eq!(agy.display.instructions, Instructions::Skipped);
        for kind in [
            Kind::Ordinary,
            Kind::Documents,
            Kind::Downloads,
            Kind::Desktop,
        ] {
            assert!(can_probe(Tool::Codex, kind, true));
            assert!(!can_probe(Tool::Codex, kind, false));
            assert!(!can_probe(Tool::AntigravityCli, kind, true));
        }
        for kind in [
            Kind::Root,
            Kind::Users,
            Kind::Home,
            Kind::AppData,
            Kind::System,
            Kind::ProviderConfig,
            Kind::OneDrive,
        ] {
            assert!(!can_probe(Tool::Claude, kind, true));
        }
        let probed = f.review(Tool::Claude, true);
        assert_eq!(probed.access, Some(Writability::Writable));
        assert_eq!(fs::read_dir(&f.selected).unwrap().count(), 0);
    }

    #[test]
    fn consent_is_single_use_and_a_removed_note_is_not_recreated() {
        let f = Fixture::new();
        let path = f.selected.join("AGENTS.md");
        let mut p = f.review(Tool::Codex, false);
        assert_eq!(p.display.instructions, Instructions::Missing);
        assert!(p.note.is_some() && !p.add_note);
        p.commit_note(|| true).unwrap();
        assert!(!path.exists());
        assert_eq!(fs::read_dir(&f.root).unwrap().count(), 0);
        p.add_note = true;
        p.commit_note(|| true).unwrap();
        assert!(path.is_file() && p.note.is_none() && !p.add_note);
        assert_eq!(p.display.instructions, Instructions::Existing);
        p.check().unwrap();
        fs::remove_file(path).unwrap();
        assert!(p.check().is_err());
        let next = f.review(Tool::Claude, false);
        assert_eq!(next.display.instructions, Instructions::Removed);
        assert!(next.note.is_none());
    }

    #[test]
    fn revoked_confirmation_or_a_new_document_blocks_the_write() {
        let f = Fixture::new();
        let mut p = f.review(Tool::Claude, false);
        p.add_note = true;
        assert!(p.commit_note(|| false).is_err());
        assert_eq!(fs::read_dir(&f.selected).unwrap().count(), 0);
        assert_eq!(fs::read_dir(&f.root).unwrap().count(), 0);
        let mut p = f.review(Tool::Claude, false);
        p.add_note = true;
        let path = f.selected.join("AGENTS.md");
        fs::write(&path, "已有说明").unwrap();
        assert!(p.commit_note(|| true).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "已有说明");
        assert!(f.review(Tool::Claude, false).note.is_none());
    }

    #[test]
    fn system_folder_inside_preview_is_rejected_before_any_write() {
        let f = Fixture::new();
        let nested = f.root.join("Documents");
        fs::create_dir(&nested).unwrap();
        assert!(starter_plan(&f.root, &nested, None, &[]).is_err());
        if !cfg!(target_os = "macos") {
            assert!(starter_plan(&f.root, &f.home, Some(&nested), &[]).is_err());
        }
        assert_eq!(fs::read_dir(nested).unwrap().count(), 0);
    }

    #[test]
    fn starter_is_read_only_until_approved_and_the_receipt_stays_bound() {
        let f = Fixture::new();
        let container = f.home.join("XingmangProjects");
        let plan = starter_plan(&f.root, &f.home, None, &[]).unwrap();
        assert!(!plan.uses_documents() && !container.exists());
        assert!(plan.create(false).is_err());
        assert!(!container.exists());
        let created = starter_plan(&f.root, &f.home, None, &[])
            .unwrap()
            .create(true)
            .unwrap();
        let path = created.path().to_owned();
        let project = Project::review(
            &f.root,
            Tool::Codex,
            f.home.clone(),
            Folder::Created(created),
            || true,
        )
        .unwrap();
        assert!(project.placement().unwrap().contains("用户主目录"));
        assert_eq!(fs::read_dir(&path).unwrap().count(), 0);
        fs::rename(&path, container.join("moved")).unwrap();
        fs::create_dir(path).unwrap();
        assert!(project.check().is_err());
    }
}
