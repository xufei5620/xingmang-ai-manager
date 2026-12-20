use super::*;
use gpui_component::scroll::ScrollableElement;
use gpui_kit::base::FocusTrapElement;
use jiff::{Timestamp, tz::TimeZone};
use std::time::SystemTime;
use xingmang_storage::{MAX_DIRECTORY_ENTRIES, ProjectEntry, ProjectKind, ProjectListing};

mod account;
mod actions;
mod dialog;
mod session;
use session::Section;
pub(crate) use session::{CanvasSession, ProjectHub};

const PAGE_LEN: usize = 24;
const CARD_HEIGHT: f32 = 104.;
const GUTTER: f32 = 12.;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ProjectPage {
    number: usize,
    start: usize,
    end: usize,
    total: usize,
}

impl ProjectPage {
    fn new(total: usize, requested: usize) -> Self {
        let number = requested.min(total.saturating_sub(1) / PAGE_LEN);
        let start = number * PAGE_LEN;
        Self {
            number,
            start,
            end: start.saturating_add(PAGE_LEN).min(total),
            total,
        }
    }

    fn range(self) -> String {
        let first = if self.total == 0 { 0 } else { self.start + 1 };
        format!("{first}–{} / {} 个项目", self.end, self.total)
    }

    fn previous(self) -> Option<usize> {
        self.number.checked_sub(1)
    }

    fn next(self) -> Option<usize> {
        (self.end < self.total).then_some(self.number + 1)
    }

    // Keep the storage index throughout. A row-local or page-local index would
    // open a different file when the user chooses a project on a later page.
    fn rows(self) -> impl Iterator<Item = (usize, Option<usize>)> {
        (self.start..self.end)
            .step_by(2)
            .map(move |left| (left, (left + 1 < self.end).then_some(left + 1)))
    }
}

// Directory metadata has no last-opened date. Use each modification instant's
// local offset (including DST), with an explicit UTC fallback.
fn modified_label(modified: Option<SystemTime>, zone: Option<&TimeZone>) -> String {
    let Some(stamp) = modified.and_then(|time| Timestamp::try_from(time).ok()) else {
        return "修改时间未知".into();
    };
    date_label("修改于", stamp, zone)
}

fn date_label(prefix: &str, stamp: Timestamp, zone: Option<&TimeZone>) -> String {
    let suffix = if zone.is_some() { "" } else { " UTC" };
    let date = stamp.to_zoned(zone.cloned().unwrap_or(TimeZone::UTC));
    format!(
        "{prefix} {:04}/{}/{} {:02}:{:02}:{:02}{suffix}",
        date.year(),
        date.month(),
        date.day(),
        date.hour(),
        date.minute(),
        date.second()
    )
}

fn size_label(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{:.1} KiB", bytes as f64 / 1024.),
        _ => format!("{:.1} MiB", bytes as f64 / 1_048_576.),
    }
}

fn kind_style(kind: ProjectKind) -> (&'static str, u32, u32, &'static str, I) {
    match kind {
        ProjectKind::Canvas => ("本地画布", 0x6aceae, 0x162d31, "打开", I::Layers),
        ProjectKind::Backup => ("画布备份", GOLD, ACTIVE, "预览", I::Clock),
        ProjectKind::Legacy => ("旧版工程", 0xada4ff, 0x25223d, "预览", I::FileInput),
    }
}

fn control(
    id: impl Into<ElementId>,
    text: impl Into<SharedString>,
    handler: impl Fn(&mut Studio, &mut Window, &mut Context<Studio>) + 'static,
    cx: &Context<Studio>,
) -> Stateful<Div> {
    project_action(id, text, handler, cx)
        .hover(|s| s.bg(rgb(ROLL)).text_color(rgb(GOLD)))
        .active(|s| s.bg(rgb(ACTIVE)))
}

fn project_action(
    id: impl Into<ElementId>,
    text: impl Into<SharedString>,
    handler: impl Fn(&mut Studio, &mut Window, &mut Context<Studio>) + 'static,
    cx: &Context<Studio>,
) -> Stateful<Div> {
    // GPUI dispatches Enter and Space as clicks on key-up while this
    // element still owns focus. Also handling key-down would submit twice.
    row()
        .id(id)
        .role(Role::Button)
        .aria_label(text.into())
        .focusable()
        .tab_index(0)
        .justify_center()
        .gap(px(6.))
        .rounded(px(7.))
        .text_size(px(13.))
        .text_color(rgb(TEXT))
        .cursor_pointer()
        .focus_visible(|s| s.bg(rgb(ACTIVE)).text_color(rgb(GOLD)))
        .on_click(cx.listener(move |s, _, w, c| handler(s, w, c)))
}

fn button(
    id: &'static str,
    text: &'static str,
    cmd: FileCmd,
    cx: &Context<Studio>,
) -> Stateful<Div> {
    control(id, text, move |s, w, c| s.exec(Cmd::File(cmd), w, c), cx)
        .text_size(px(13.))
        .px(px(10.))
        .h(px(32.))
        .child(text)
}

fn folder_header(name: String, truncated: bool, cx: &Context<Studio>) -> Div {
    let hint = if truncated {
        format!("仅检查了前 {MAX_DIRECTORY_ENTRIES} 项。未列出的项目可通过「打开单个文件」打开。")
    } else {
        "按最近修改时间排列。旧版工程与备份会先预览，再打开独立副本。".into()
    };
    stack()
        .gap(px(4.))
        .px(px(12.))
        .py(px(6.))
        .rounded(px(9.))
        .bg(rgb(NIGHT))
        .border_1()
        .border_color(rgb(BORDER))
        .child(
            row()
                .gap(px(8.))
                .child(glyph(I::FolderOpen, 16.).text_color(rgb(GOLD)))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(name),
                )
                .child(button("refresh-list", "刷新", FileCmd::RefreshFolder, cx))
                .child(button(
                    "choose-folder",
                    "换文件夹",
                    FileCmd::ChooseFolder,
                    cx,
                )),
        )
        .child(
            small(hint)
                .line_height(px(18.))
                .when(truncated, |d| d.text_color(rgb(GOLD))),
        )
}

fn project_choice(
    list: &ProjectListing,
    requested_page: usize,
    index: usize,
    expected: &ProjectEntry,
) -> Option<FileCmd> {
    let visible = ProjectPage::new(list.entries.len(), requested_page);
    // A refresh can put a different file at the same absolute index.
    ((visible.start..visible.end).contains(&index) && list.entries.get(index) == Some(expected))
        .then_some(FileCmd::Replace(Intent::Project(index)))
}

fn project_card(
    index: usize,
    entry: &ProjectEntry,
    zone: Option<&TimeZone>,
    cx: &Context<Studio>,
) -> Stateful<Div> {
    let (kind, color, tint, verb, icon) = kind_style(entry.kind);
    let name = entry
        .path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let label = format!("{verb}项目「{name}」");
    let expected = entry.clone();
    project_action(
        ("file", index),
        label.clone(),
        move |s, w, c| {
            let Dialog::Projects { page } = &s.files.dialog else {
                return;
            };
            let Some((_, current)) = &s.files.folder else {
                return;
            };
            if let Some(command) = project_choice(current, *page, index, &expected) {
                s.exec(Cmd::File(command), w, c);
            }
        },
        cx,
    )
    .w_full()
    .min_w_0()
    .h(px(CARD_HEIGHT))
    .gap(px(GUTTER))
    .p(px(12.))
    .rounded(px(10.))
    .bg(rgb(NIGHT))
    .border_1()
    .border_color(rgb(BORDER))
    .cursor_pointer()
    .hover(|s| s.bg(rgb(ROLL)).border_color(rgb(0x536580)))
    .active(|s| s.bg(rgb(ACTIVE)).border_color(rgb(GOLD)))
    .tooltip(move |w, c| Tooltip::new(label.clone()).build(w, c))
    .child(
        stack()
            .w(px(96.))
            .h(px(72.))
            .flex_shrink_0()
            .gap(px(6.))
            .rounded(px(7.))
            .bg(rgb(tint))
            .items_center()
            .justify_center()
            .child(glyph(icon, 24.).text_color(rgb(color)))
            .child(small(kind).text_color(rgb(color))),
    )
    .child(
        stack()
            .flex_1()
            .min_w_0()
            .gap(px(6.))
            .child(
                div()
                    .truncate()
                    .text_size(px(14.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(name),
            )
            .child(
                row()
                    .gap(px(6.))
                    .child(small(size_label(entry.bytes)).truncate())
                    .child(gap())
                    .child(small(verb).text_color(rgb(GOLD)))
                    .child(glyph(I::ChevronRight, 14.).text_color(rgb(GOLD))),
            )
            .child(
                small(modified_label(entry.modified, zone))
                    .text_size(px(11.5))
                    .truncate(),
            ),
    )
}

fn project_grid(
    list: &ProjectListing,
    page: ProjectPage,
    height: f32,
    cx: &Context<Studio>,
) -> Div {
    if list.entries.is_empty() {
        return stack()
            .items_center()
            .justify_center()
            .gap(px(8.))
            .py(px(28.))
            .rounded(px(10.))
            .bg(rgb(NIGHT))
            .child(glyph(I::FolderOpen, 26.).text_color(rgb(GOLD)))
            .child(if list.truncated {
                "已检查的文件中没有画布项目"
            } else {
                "当前文件夹没有可列出的画布项目"
            })
            .child(small("可换一个文件夹，或直接打开画布、备份和工作流 JSON。"));
    }
    let zone = TimeZone::try_system().ok();
    let card = |i: usize| {
        div()
            .flex_1()
            .min_w_0()
            .child(project_card(i, &list.entries[i], zone.as_ref(), cx))
    };
    let rows = page.rows().map(|(left, right)| {
        row()
            .w_full()
            .gap(px(GUTTER))
            .flex_shrink_0()
            .child(card(left))
            .child(match right {
                Some(i) => card(i),
                None => gap(),
            })
    });
    let row_count = (page.end - page.start).div_ceil(2);
    let required = row_count as f32 * (CARD_HEIGHT + GUTTER) - GUTTER;
    let available = (height - 264.).clamp(CARD_HEIGHT, 4. * CARD_HEIGHT + 3. * GUTTER);
    let viewport = required.min(available);
    div().h(px(viewport)).flex_shrink_0().child(
        stack()
            .w_full()
            .h_full()
            .pr(px(10.))
            .gap(px(GUTTER))
            .children(rows)
            .overflow_y_scrollbar()
            .id(("folder-page", page.number)),
    )
}

fn page_button(
    id: &'static str,
    text: &'static str,
    target: Option<usize>,
    cx: &Context<Studio>,
) -> Div {
    let holder = div()
        .flex_shrink_0()
        .rounded(px(7.))
        .border_1()
        .border_color(rgb(BORDER))
        .bg(rgb(NIGHT));
    if let Some(page) = target {
        holder.child(button(id, text, FileCmd::ShowPage(page), cx))
    } else {
        holder
            .opacity(0.46)
            .child(row().h(px(32.)).px(px(10.)).text_size(px(13.)).child(text))
    }
}

fn footer(page: ProjectPage, cx: &Context<Studio>) -> Div {
    row()
        .gap(px(8.))
        .child(button("return-board", "返回画布", FileCmd::Back, cx))
        .child(gap())
        .child(small(page.range()))
        .when(page.total > PAGE_LEN, |d| {
            d.child(page_button("file-prev", "上一页", page.previous(), cx))
                .child(page_button("file-next", "下一页", page.next(), cx))
        })
        .child(
            control(
                "open-file",
                "打开单个文件",
                |s, w, c| s.exec(Cmd::File(FileCmd::Replace(Intent::Open)), w, c),
                cx,
            )
            .h(px(35.))
            .px(px(13.))
            .bg(rgb(GOLD))
            .text_color(rgb(0x251e11))
            .text_size(px(13.))
            .font_weight(FontWeight::SEMIBOLD)
            .child(glyph(I::FolderOpen, 16.))
            .child("打开单个文件"),
        )
}

impl Studio {
    pub(super) fn projects_dialog(
        &self,
        page: usize,
        width: f32,
        height: f32,
        cx: &Context<Self>,
    ) -> Div {
        let hub = &self.project_hub;
        let account = hub.signed_in();
        let local = !account || hub.section == Section::Folder;
        let mut shell = stack()
            .w(px(
                (width - 36.).clamp(660., if account { 890. } else { 716. })
            ))
            .p(px(if height < 600. { 14. } else { 20. }))
            .gap(px(if height < 600. { 9. } else { 12. }))
            .rounded(px(14.))
            .bg(rgb(RAIL))
            .border_1()
            .border_color(rgb(0x39465a))
            .occlude()
            .child(self.projects_header(account, cx));
        if local {
            shell = self.local_projects(shell, page, height, cx);
        } else {
            shell = self.account_projects(shell, page, height, cx);
        }
        row()
            .relative()
            .size_full()
            .justify_center()
            .child(
                shell
                    .id("projects-hub")
                    .role(Role::Dialog)
                    .aria_label("星芒画布项目")
                    .focus_trap("projects-hub-shell", &hub.trap),
            )
            .when_some(hub.form.as_ref().filter(|_| account), |d, form| {
                d.child(form.render(self, cx))
            })
    }

    fn local_projects(&self, shell: Div, page: usize, height: f32, cx: &Context<Self>) -> Div {
        let Some((path, list)) = &self.files.folder else {
            return shell
                .child(small("选择存放画布项目的文件夹。"))
                .child(button(
                    "choose-folder",
                    "选择文件夹",
                    FileCmd::ChooseFolder,
                    cx,
                ))
                .child(footer(ProjectPage::new(0, 0), cx));
        };
        let current = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "所选目录".into());
        let page = ProjectPage::new(list.entries.len(), page);
        shell
            .child(folder_header(current, list.truncated, cx))
            .child(project_grid(list, page, height, cx))
            .child(rule())
            .child(footer(page, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn paging_clamps_stale_requests_and_keeps_absolute_indices_for_odd_rows() {
        let page = ProjectPage::new(535, 0);
        assert_eq!(page.range(), "1–24 / 535 个项目");
        assert_eq!(page.previous(), None);
        assert_eq!(page.next(), Some(1));
        let last = ProjectPage::new(535, usize::MAX);
        assert_eq!(last.previous(), Some(21));
        assert_eq!(last.next(), None);
        assert_eq!(last.range(), "529–535 / 535 个项目");
        assert_eq!(last.rows().next(), Some((528, Some(529))));
        assert_eq!(last.rows().last(), Some((534, None)));
        let empty = ProjectPage::new(0, usize::MAX);
        assert_eq!(empty.range(), "0–0 / 0 个项目");
        assert_eq!(empty.rows().count(), 0);
        assert_eq!(empty.previous(), None);
        assert_eq!(empty.next(), None);
    }

    #[test]
    fn paging_covers_each_project_exactly_once() {
        for total in [1, 2, 23, 24, 25, 47, 48, 49, MAX_DIRECTORY_ENTRIES] {
            let mut indices = Vec::new();
            let mut number = Some(0);
            while let Some(requested) = number {
                let page = ProjectPage::new(total, requested);
                for (left, right) in page.rows() {
                    indices.push(left);
                    indices.extend(right);
                }
                number = page.next();
            }
            assert_eq!(indices, (0..total).collect::<Vec<_>>());
        }
    }

    #[test]
    fn project_click_does_not_follow_a_stale_page_or_a_reordered_listing() {
        let mut list = ProjectListing {
            entries: (0..=PAGE_LEN)
                .map(|i| ProjectEntry {
                    path: format!("file-{i}.xmcanvas.bak").into(),
                    kind: ProjectKind::Backup,
                    bytes: 123,
                    modified: None,
                })
                .collect(),
            truncated: false,
        };
        let backup = list.entries[PAGE_LEN].clone();
        assert_eq!(
            project_choice(&list, 1, PAGE_LEN, &backup),
            Some(FileCmd::Replace(Intent::Project(PAGE_LEN)))
        );
        assert_eq!(project_choice(&list, 0, PAGE_LEN, &backup), None);
        list.entries.swap(0, PAGE_LEN);
        assert_eq!(project_choice(&list, 1, PAGE_LEN, &backup), None);
        list.entries.clear();
        assert_eq!(project_choice(&list, 1, PAGE_LEN, &backup), None);
    }

    #[test]
    fn project_times_follow_each_instant_instead_of_the_current_offset() {
        let zone = TimeZone::get("America/New_York").unwrap();
        let local = |stamp: &str| {
            modified_label(
                Some(stamp.parse::<Timestamp>().unwrap().into()),
                Some(&zone),
            )
        };
        assert_eq!(local("2026-01-01T03:09:01Z"), "修改于 2025/12/31 22:09:01");
        assert_eq!(local("2026-07-15T18:30:00Z"), "修改于 2026/7/15 14:30:00");
        assert_eq!(local("2026-07-15T04:05:02Z"), "修改于 2026/7/15 00:05:02");
    }

    #[test]
    fn unknown_dates_and_missing_timezone_do_not_fabricate_local_time() {
        assert_eq!(modified_label(None, Some(&TimeZone::UTC)), "修改时间未知");
        assert_eq!(
            modified_label(Some(SystemTime::UNIX_EPOCH), None),
            "修改于 1970/1/1 00:00:00 UTC"
        );
    }
}
