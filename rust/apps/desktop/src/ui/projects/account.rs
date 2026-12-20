//! The account list contains only ProjectCenter observations. The file browser
//! separately owns its selected directory, pagination and open commands.
use super::dialog::Action;
use super::*;
use xingmang_storage::project_center::{
    MAX_ACTIVE_PROJECTS, MAX_TOTAL_PROJECTS, ProjectCounts, ProjectSummary,
};

fn opened_label(milliseconds: u64, zone: Option<&TimeZone>) -> String {
    let timestamp = i64::try_from(milliseconds)
        .ok()
        .filter(|&t| t > 0)
        .and_then(|t| Timestamp::from_millisecond(t).ok());
    let Some(stamp) = timestamp else {
        return "最近打开时间未知".into();
    };
    date_label("最近打开", stamp, zone)
}

fn quota(counts: ProjectCounts) -> String {
    format!(
        "当前 {} / {MAX_ACTIVE_PROJECTS}   ·   总计 {} / {MAX_TOTAL_PROJECTS}",
        counts.active,
        counts.total().unwrap_or(usize::MAX)
    )
}

fn tab(
    id: &'static str,
    text: &'static str,
    section: Section,
    selected: bool,
    cx: &Context<Studio>,
) -> Stateful<Div> {
    control(
        id,
        text,
        move |s, w, c| {
            if !s.project_hub.signed_in() || !s.hub_interactive() {
                return;
            }
            if section == Section::Active && s.project_hub.section == Section::Folder {
                s.open_account_projects(w, c);
            } else if s.project_hub.section != section {
                s.project_hub.section = section;
                s.project_hub.notice = None;
                s.files.dialog = Dialog::Projects { page: 0 };
                if section == Section::Folder {
                    s.project_hub.list = None;
                    if s.files.folder.is_some() {
                        s.file_cmd(FileCmd::RefreshFolder, w, c);
                    }
                }
            }
            c.notify();
        },
        cx,
    )
    .h(px(32.))
    .px(px(11.))
    .when(selected, |d| d.bg(rgb(ACTIVE)).text_color(rgb(GOLD)))
    .child(text)
}

impl Studio {
    pub(in crate::ui) fn hub_interactive(&self) -> bool {
        matches!(self.files.dialog, Dialog::Projects { .. })
            && !self.project_hub.busy()
            && !self.project_hub.has_dialog()
            && !self.project_locked()
    }

    pub(super) fn projects_header(&self, account: bool, cx: &Context<Self>) -> Div {
        let folder = self.project_hub.section == Section::Folder;
        row()
            .w_full()
            .gap(px(9.))
            .child(glyph(if folder { I::FolderOpen } else { I::Layers }, 19.).text_color(rgb(GOLD)))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_size(px(17.))
                    .child("星芒画布项目"),
            )
            .child(gap())
            .when(account, |d| {
                d.child(
                    row()
                        .p(px(3.))
                        .gap(px(3.))
                        .rounded(px(9.))
                        .bg(rgb(NIGHT))
                        .child(tab(
                            "projects-mode-account",
                            "本账号项目",
                            Section::Active,
                            !folder,
                            cx,
                        ))
                        .child(tab(
                            "projects-mode-folder",
                            "本机目录浏览",
                            Section::Folder,
                            folder,
                            cx,
                        )),
                )
            })
            .child(
                control(
                    "return",
                    "返回画布",
                    |s, w, c| {
                        if s.hub_interactive() {
                            s.file_cmd(FileCmd::Back, w, c);
                        }
                    },
                    cx,
                )
                .size(px(28.))
                .child(glyph(I::X, 16.)),
            )
    }

    fn current_card(&self, index: usize, expected: &ProjectSummary) -> bool {
        let Dialog::Projects { page } = self.files.dialog else {
            return false;
        };
        if !self.hub_interactive() || !self.project_hub.signed_in() {
            return false;
        }
        let entries = self.project_hub.entries();
        let page = ProjectPage::new(entries.len(), page);
        (page.start..page.end).contains(&index)
            && entries
                .get(index)
                .is_some_and(|item| item.same_version(expected))
    }

    fn account_card(
        &self,
        index: usize,
        project: &ProjectSummary,
        zone: Option<&TimeZone>,
        cx: &Context<Self>,
    ) -> Div {
        let archived = project.archived_at.is_some();
        let current = self
            .work_project()
            .account
            .as_ref()
            .is_some_and(|(_, p)| p.same_version(project));
        let content = row()
            .w_full()
            .min_w_0()
            .gap(px(10.))
            .child(
                stack()
                    .size(px(50.))
                    .flex_shrink_0()
                    .rounded(px(8.))
                    .items_center()
                    .justify_center()
                    .bg(rgb(if archived { ACTIVE } else { 0x162d31 }))
                    .child(
                        glyph(if archived { I::Boxes } else { I::Layers }, 22.)
                            .text_color(rgb(if archived { GOLD } else { 0x6aceae })),
                    ),
            )
            .child(
                stack()
                    .flex_1()
                    .min_w_0()
                    .gap(px(3.))
                    .child(
                        row()
                            .gap(px(7.))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(project.name.clone()),
                            )
                            .when(current, |d| {
                                d.child(small("当前画布").flex_shrink_0().text_color(rgb(GOLD)))
                            }),
                    )
                    .child(
                        small(format!(
                            "{} 个节点  ·  {} 个素材",
                            project.node_count, project.asset_count
                        ))
                        .truncate(),
                    )
                    .child(
                        small(opened_label(project.last_opened_at, zone))
                            .text_size(px(11.5))
                            .truncate(),
                    ),
            );
        let primary = if archived {
            div().child(content)
        } else {
            let stamp = project.clone();
            let title = format!("打开项目「{}」", project.name);
            div().child(
                control(
                    ("account-project-open", index),
                    title.clone(),
                    move |s, w, c| {
                        if s.current_card(index, &stamp) {
                            s.choose_account_project(stamp.clone(), w, c);
                        }
                    },
                    cx,
                )
                .w_full()
                .min_w_0()
                .child(content)
                .tooltip(move |w, c| Tooltip::new(title.clone()).build(w, c)),
            )
        };
        let command = |action: Action| {
            let stamp = project.clone();
            let title = format!("{}「{}」", action.title(), project.name);
            let denied = action == Action::Duplicate
                && self
                    .project_hub
                    .list
                    .as_ref()
                    .is_none_or(|list| list.counts().check_create().is_err());
            let button = if denied {
                row()
                    .id((action.id(), index))
                    .opacity(0.46)
                    .tooltip(|w, c| Tooltip::new("项目数已达上限").build(w, c))
            } else {
                control(
                    (action.id(), index),
                    title.clone(),
                    move |s, w, c| {
                        if s.current_card(index, &stamp) {
                            s.open_project_dialog(action, Some(stamp.clone()), w, c);
                        }
                    },
                    cx,
                )
                .tooltip(move |w, c| Tooltip::new(title.clone()).build(w, c))
            };
            button
                .h(px(27.))
                .px(px(7.))
                .gap(px(4.))
                .text_size(px(12.))
                .when(action == Action::Delete, |d| d.text_color(rgb(0xf29984)))
                .child(glyph(action.icon(), 13.))
                .child(action.label())
        };
        let actions = if archived {
            row()
                .child(command(Action::Restore))
                .child(command(Action::Delete))
        } else {
            row()
                .child(command(Action::Rename))
                .child(command(Action::Duplicate))
                .child(command(Action::Archive))
        };
        stack()
            .flex_1()
            .min_w_0()
            .h(px(121.))
            .p(px(11.))
            .justify_between()
            .rounded(px(10.))
            .bg(rgb(NIGHT))
            .border_1()
            .border_color(rgb(if current { GOLD } else { BORDER }))
            .child(primary)
            .child(actions.w_full().gap(px(3.)).justify_end())
    }

    pub(super) fn account_projects(
        &self,
        shell: Div,
        requested: usize,
        height: f32,
        cx: &Context<Self>,
    ) -> Div {
        let hub = &self.project_hub;
        let entries = hub.entries();
        let page = ProjectPage::new(entries.len(), requested);
        let archived = hub.section == Section::Archived;
        let counts = hub.list.as_ref().map(|list| list.counts());
        let create_error = counts.and_then(|n| n.check_create().err());
        let create = if counts.is_some() && create_error.is_none() {
            control(
                "account-project-create",
                "新建项目",
                |s, w, c| {
                    if s.hub_interactive()
                        && s.project_hub.section != Section::Folder
                        && s.project_hub.list.is_some()
                    {
                        s.open_project_dialog(Action::Create, None, w, c);
                    }
                },
                cx,
            )
        } else {
            row()
                .id("account-project-create")
                .justify_center()
                .opacity(0.42)
        };
        let refresh = |s: &mut Studio, w: &mut Window, c: &mut Context<Studio>| {
            if s.hub_interactive() && s.project_hub.section != Section::Folder {
                s.refresh_projects(None, w, c);
            }
        };
        let toolbar = row()
            .gap(px(6.))
            .child(tab(
                "account-tab-recent",
                "最近项目",
                Section::Active,
                !archived,
                cx,
            ))
            .child(tab(
                "account-tab-archived",
                "已归档",
                Section::Archived,
                archived,
                cx,
            ))
            .child(gap())
            .child(
                control("account-project-refresh", "刷新", refresh, cx)
                    .h(px(32.))
                    .px(px(11.))
                    .child("刷新"),
            )
            .child(
                create
                    .h(px(32.))
                    .px(px(12.))
                    .gap(px(5.))
                    .rounded(px(7.))
                    .text_size(px(13.))
                    .bg(rgb(GOLD))
                    .text_color(rgb(0x251e11))
                    .child(glyph(I::Plus, 14.))
                    .child("新建项目"),
            );
        let message = hub
            .notice
            .clone()
            .or_else(|| create_error.map(|e| e.to_string()))
            .unwrap_or_else(|| "项目保存在本机，浏览目录不占账号项目名额。".into());
        let status = row()
            .gap(px(12.))
            .when_some(counts, |d, n| {
                d.child(
                    small(quota(n))
                        .flex_shrink_0()
                        .when(create_error.is_some(), |d| d.text_color(rgb(GOLD))),
                )
            })
            .child(
                small(message)
                    .min_w_0()
                    .when(hub.notice.is_some() || create_error.is_some(), |d| {
                        d.text_color(rgb(GOLD))
                    }),
            );
        let content = if entries.is_empty() {
            let (title, hint) = if hub.list.is_none() {
                if hub.busy() {
                    ("正在读取项目列表…", "")
                } else {
                    ("暂时无法读取项目", "请刷新列表，或切换到本机目录浏览。")
                }
            } else if archived {
                (
                    "还没有已归档的项目",
                    "归档的项目保留工作流和素材，仍计入项目总数。",
                )
            } else {
                (
                    "还没有画布项目",
                    "新建项目开始创作，或在本机目录中打开已有画布。",
                )
            };
            stack()
                .h(px(142.))
                .items_center()
                .justify_center()
                .gap(px(8.))
                .rounded(px(10.))
                .bg(rgb(NIGHT))
                .child(glyph(I::Layers, 24.).text_color(rgb(GOLD)))
                .child(title)
                .child(small(hint))
                .when(hub.list.is_none() && !hub.busy(), |d| {
                    d.child(
                        control("account-project-retry", "重新读取项目", refresh, cx)
                            .h(px(29.))
                            .px(px(10.))
                            .text_color(rgb(GOLD))
                            .child("重新读取项目"),
                    )
                })
        } else {
            let zone = TimeZone::try_system().ok();
            let card = |i: usize| self.account_card(i, &entries[i], zone.as_ref(), cx);
            let rows = page.rows().map(|(left, right)| {
                row()
                    .w_full()
                    .flex_shrink_0()
                    .gap(px(GUTTER))
                    .child(card(left))
                    .child(right.map(card).unwrap_or_else(gap))
            });
            let required = (page.end - page.start).div_ceil(2) as f32 * (121. + GUTTER) - GUTTER;
            let viewport = required.min((height - 275.).clamp(121., 520.));
            div().h(px(viewport)).flex_shrink_0().child(
                stack()
                    .w_full()
                    .h_full()
                    .pr(px(10.))
                    .gap(px(GUTTER))
                    .children(rows)
                    .overflow_y_scrollbar()
                    .id((
                        if archived {
                            "account-archived-page"
                        } else {
                            "account-recent-page"
                        },
                        page.number,
                    )),
            )
        };
        shell
            .child(toolbar)
            .child(status)
            .child(content.id(("account-page", page.number)))
            .child(rule())
            .child(
                row()
                    .gap(px(8.))
                    .child(button("return-board", "返回画布", FileCmd::Back, cx))
                    .child(gap())
                    .child(small(page.range()))
                    .when(page.total > PAGE_LEN, |d| {
                        d.child(page_button(
                            "account-page-prev",
                            "上一页",
                            page.previous(),
                            cx,
                        ))
                        .child(page_button(
                            "account-page-next",
                            "下一页",
                            page.next(),
                            cx,
                        ))
                    })
                    .child(tab(
                        "switch-to-folder",
                        "浏览本机目录",
                        Section::Folder,
                        false,
                        cx,
                    )),
            )
    }
}
