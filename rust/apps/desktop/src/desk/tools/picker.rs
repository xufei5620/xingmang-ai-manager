//! Account key metadata and model names are selected in different steps.
//! Neither step can issue a key. The last step re-reads both before writing.
use super::theme::{ButtonKind, LayoutSize, Tone, ToolsTheme};
use super::*;
use xingmang_account_service::{
    Client,
    installation::Installation,
    provision::{KeyMenu, ModelMenu},
};

const PAGE: usize = 4;
pub(super) enum Query {
    Keys(Installation, u64, Line),
    Choose(Box<KeyMenu>, u64),
    Manual(Client, Line, Zeroizing<String>),
}
pub(super) enum Dialog {
    Keys(Box<KeyMenu>, usize),
    Models(Box<ModelMenu>, usize),
}
pub(super) struct Choice {
    pub menu: Box<ModelMenu>,
    pub id: String,
}
impl Choice {
    pub fn apply(self, stop: &AtomicBool) -> Result<Receipt> {
        let summary = self.menu.confirm(&self.id, stop)?;
        Ok(Receipt::Status(
            summary,
            "已复核密钥和可用型号，配置回读一致。请重启已打开的工具。",
        ))
    }
}
impl Query {
    pub fn run(self, root: &Path, tool: Tool, stop: &AtomicBool) -> Result<Receipt> {
        let dialog = match self {
            Self::Keys(session, generation, line) => {
                let menu = session.key_menu(root, tool, generation, line, stop)?;
                if menu.keys().is_empty() {
                    return Err("没有可选的密钥，请检查分组、额度和有效期。");
                }
                Dialog::Keys(Box::new(menu), 0)
            }
            Self::Choose(menu, id) => Dialog::Models(Box::new(menu.choose(id, stop)?), 0),
            Self::Manual(client, line, key) => Dialog::Models(
                Box::new(client.manual_models(root, tool, line, &key, stop)?),
                0,
            ),
        };
        Ok(Receipt::Pending(Pending::Picker(dialog)))
    }
}
impl Dialog {
    fn page(&self) -> usize {
        match self {
            Self::Keys(_, n) | Self::Models(_, n) => *n,
        }
    }
    fn count(&self) -> usize {
        match self {
            Self::Keys(m, _) => m.keys().len(),
            Self::Models(m, _) => m.ids().len(),
        }
    }
    fn active(&self) -> bool {
        match self {
            Self::Keys(m, _) => m.active(),
            Self::Models(m, _) => m.active(),
        }
    }
    fn row(
        &self,
        index: usize,
        compact: bool,
        theme: ToolsTheme,
        cx: &Context<Desk>,
    ) -> Stateful<Div> {
        let (name, detail, mark, current) = match self {
            Self::Keys(keys, _) => {
                let k = &keys.keys()[index];
                let current = Some(k.id()) == keys.current();
                (
                    k.name().to_owned(),
                    format!("{}   ·   {}", k.group(), k.masked()),
                    if current { "正在使用" } else { "查型号" },
                    current,
                )
            }
            Self::Models(menu, _) => (
                menu.ids()[index].clone(),
                menu.chosen()
                    .map(|k| k.group().to_owned())
                    .unwrap_or_else(|| "手动密钥".into()),
                "预览变更",
                false,
            ),
        };
        let icon = match self {
            Self::Keys(..) if current => I::CircleCheck,
            Self::Keys(..) => I::KeyRound,
            Self::Models(..) => I::Box,
        };
        let action = theme.action(
            ("key-choice", index),
            move |s, w, c| s.pick_from_menu(index, w, c),
            cx,
        );
        theme
            .choice_row(action, current)
            .aria_label(format!("{name} {detail} {mark}"))
            .min_h(px(if compact { 50. } else { 56. }))
            .py(px(if compact { 8. } else { 10. }))
            .child(glyph(icon, 15.).text_color(rgb(if current { theme.ok } else { theme.muted })))
            .child(
                stack()
                    .flex_1()
                    .min_w_0()
                    .gap(px(3.))
                    .child(theme.title(name).truncate())
                    .child(theme.note(detail).truncate()),
            )
            .child(theme.badge(mark, if current { Tone::Ok } else { Tone::Info }))
            .child(glyph(I::ChevronRight, 14.).text_color(rgb(theme.muted)))
    }
    pub(super) fn render(
        &self,
        tool: Tool,
        width: f32,
        theme: ToolsTheme,
        cx: &Context<Desk>,
    ) -> Div {
        let size = LayoutSize::from_width(width);
        let compact = size.is_compact();
        let (icon, caption) = match self {
            Self::Keys(..) => (I::KeyRound, "选择已有密钥"),
            Self::Models(..) => (I::Box, "选择可用型号"),
        };
        let page = self.page();
        let count = self.count();
        let header = theme
            .section_header(icon, caption, Some((tool.title(), Tone::Accent)))
            .child(theme.control(
                "picker-dismiss",
                Desk::dismiss_tool,
                Some(I::X),
                "取消",
                ButtonKind::Ghost,
                cx,
            ));

        let mut card = theme.card_for(width).child(header);
        if !self.active() {
            return card.child(theme.banner(
                I::TriangleAlert,
                Tone::Warn,
                "登录已失效，请取消后重新登录。",
            ));
        }

        let detail = match self {
            Self::Keys(..) => "选择后会用这把密钥查询可用型号，不会创建密钥或改动文件。",
            Self::Models(..) => "选择后可预览设置。确认写入时将再次核对可用型号。",
        };
        let list = stack()
            .w_full()
            .gap(px(if compact { 6. } else { 8. }))
            .children(
                (page * PAGE..count.min((page + 1) * PAGE))
                    .map(|index| self.row(index, compact, theme, cx)),
            );
        card = card.child(theme.detail_text(detail)).child(list);
        if count > PAGE {
            let pager = ToolsTheme::wrap_row(8.)
                .child(theme.note(format!("第 {} / {} 页", page + 1, count.div_ceil(PAGE))))
                .child(gap())
                .when(page > 0, |r| {
                    r.child(
                        theme
                            .control(
                                "picker-prev",
                                move |s, _, c| s.picker_page(page - 1, c),
                                Some(I::ChevronLeft),
                                "上一页",
                                ButtonKind::Secondary,
                                cx,
                            )
                            .h(px(30.))
                            .px(px(10.)),
                    )
                })
                .when((page + 1) * PAGE < count, |r| {
                    r.child(
                        theme
                            .control(
                                "picker-next",
                                move |s, _, c| s.picker_page(page + 1, c),
                                Some(I::ChevronRight),
                                "下一页",
                                ButtonKind::Secondary,
                                cx,
                            )
                            .h(px(30.))
                            .px(px(10.)),
                    )
                });
            card = card.child(theme.divider()).child(pager);
        }
        card
    }
}

pub(super) fn supported(tool: Tool) -> bool {
    TOOLS_MANAGED.contains(&tool) || matches!(tool, Tool::CodexDesktop | Tool::AntigravityDesktop)
}
impl Desk {
    pub(super) fn open_choices(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let m = &self.manager;
        if m.busy()
            || m.confirming()
            || m.composing(cx)
            || !supported(m.tool)
            || m.mode.platform().is_some()
        {
            return;
        }
        let query = if m.mode == ProfileMode::Manual {
            let key = Zeroizing::new(m.fields.key.read(cx).value().to_string());
            if key.trim().is_empty() {
                self.manager.mark("请先输入密钥。", true);
                cx.notify();
                return;
            }
            let line = m.line;
            self.manager.fields = Fields::new(w, cx);
            Query::Manual(self.account.tool_client(), line, key)
        } else {
            let Some((permit, generation, _)) = self.account.installation() else {
                self.require_install_login(w, cx);
                return;
            };
            Query::Keys(permit, generation, m.line)
        };
        self.work_on_tool(Work::Query(Box::new(query)), w, cx);
    }
    fn picker_page(&mut self, page: usize, cx: &mut Context<Self>) {
        let Some(Pending::Picker(menu)) = &mut self.manager.pending else {
            return;
        };
        if page >= menu.count().div_ceil(PAGE) {
            return;
        }
        let (Dialog::Keys(_, pos) | Dialog::Models(_, pos)) = menu;
        *pos = page;
        self.scrolls[Page::Manage as usize].scroll_to_item(0);
        cx.notify();
    }
    pub(super) fn pick_from_menu(&mut self, index: usize, w: &mut Window, cx: &mut Context<Self>) {
        let Some(Pending::Picker(p)) = &self.manager.pending else {
            return;
        };
        if index >= p.count() || index / PAGE != p.page() || self.manager.busy() {
            return;
        }
        let Some(Pending::Picker(p)) = self.manager.pending.take() else {
            return;
        };
        if !p.active() {
            self.manager.mark("登录已失效，请重新登录。", true);
            cx.notify();
            return;
        }
        match p {
            Dialog::Keys(keys, _) => {
                let id = keys.keys()[index].id();
                self.work_on_tool(Work::Query(Box::new(Query::Choose(keys, id))), w, cx);
            }
            Dialog::Models(menu, _) => {
                let id = menu.ids()[index].clone();
                self.manager.pending = Some(Pending::Choose(Box::new(Choice { menu, id })));
                self.scrolls[Page::Manage as usize].scroll_to_item(0);
                w.focus(&self.focus, cx);
                cx.notify();
            }
        }
    }
}
