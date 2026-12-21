//! Native desktop front door. No implicit disk scan and no session restoration.
mod account;
mod announcements;
mod assets;
mod backups;
mod branding;
mod chat;
mod conversation;
mod extensions;
mod help;
mod home_values;
mod images;
mod local_state;
mod movie;
mod remote;
mod settings;
mod shell;
mod storyboard;
mod welcome;
use shell::{Entry, HomeAction, WelcomeAction, home_click, welcome_click};
#[cfg(feature = "ui-tests")]
pub(crate) mod checks;
mod guide;
mod history;
mod home;
mod nav;
mod palette;
mod tools;

use crate::{
    chrome::*,
    paint::*,
    studio::{FileCmd, Intent},
    windows,
};
use gpui::prelude::FluentBuilder;
use gpui::*;
// Keep the standard #[test] attribute in submodules that import super::*.
#[cfg(test)]
use core::prelude::v1::test;
use gpui_component::{
    input::{Input, InputEvent, InputState},
    tooltip::Tooltip,
};
use gpui_kit::assets::IconName as I;
use nav::{Navigation, Page, Target};
use std::sync::Arc;
use xingmang_canvas_ui::preview_image;
use xingmang_tool_planner::{self as planner, Detection, Evidence, RUNTIMES, TOOLS, Tool};

const MINT: u32 = 0x82ceb4;
const HOTKEY: &str = if cfg!(target_os = "macos") {
    "⌘ K"
} else {
    "Ctrl K"
};

pub(crate) struct Desk {
    nav: Navigation,
    entry: Entry,
    light: bool,
    paused: bool,
    settings: settings::Settings,
    backups: backups::Panel,
    extensions: extensions::Extensions,
    help: help::Feedback,
    remote: remote::Remote,
    focus: FocusHandle,
    compact_sidebar: bool,
    drawer: bool,
    scrolls: [ScrollHandle; Page::ALL.len()],
    account: account::Panel,
    announcements: announcements::Panel,
    chat: chat::Chat,
    conversation: conversation::Session,
    image_panel: images::Panel,
    images: images::Session,
    movie_panel: movie::Panel,
    movie: movie::Session,
    story_panel: storyboard::Panel,
    storyboard: storyboard::Session,
    assets: assets::Assets,
    guide: guide::Guide,
    command: palette::CommandBox,
    manager: tools::Manager,
    tools: Vec<Tool>,
    selected: Vec<Tool>,
    local: local_state::LocalState,
    scan: Option<Detection>,
    history: history::History,
    pub(crate) notice: Option<&'static str>,
}

fn page_icon(page: Page) -> I {
    match page {
        Page::Home => I::House,
        Page::Create => I::WandSparkles,
        Page::Remote => I::Smartphone,
        Page::Extensions => I::Puzzle,
        Page::Settings => I::Settings,
        Page::Help => I::Flag,
        Page::Guide => I::BookOpen,
        Page::History => I::Clock,
        Page::Inspect => I::Zap,
        Page::Account => I::CircleUserRound,
        Page::Manage => I::Wrench,
    }
}

fn interactive(
    id: impl Into<ElementId>,
    handler: impl Fn(&mut Desk, &mut Window, &mut Context<Desk>) + Copy + 'static,
    cx: &Context<Desk>,
) -> Stateful<Div> {
    bare_action(id, handler, cx)
        .hover(|s| s.bg(rgb(ROLL)).text_color(rgb(TEXT)))
        .focus_visible(|s| s.bg(rgb(ROLL)).text_color(rgb(GOLD)))
}

fn bare_action(
    id: impl Into<ElementId>,
    handler: impl Fn(&mut Desk, &mut Window, &mut Context<Desk>) + Copy + 'static,
    cx: &Context<Desk>,
) -> Stateful<Div> {
    let id = id.into();
    let row = row();
    #[cfg(feature = "ui-tests")]
    let row = checks::tracked(row, id.clone());
    row.id(id)
        .gap(px(8.))
        .cursor_pointer()
        .rounded(px(8.))
        .flex_shrink_0()
        .focusable()
        .tab_index(0)
        .on_key_down(cx.listener(move |s, e: &KeyDownEvent, w, c| {
            if e.keystroke.modifiers == Modifiers::default()
                && matches!(e.keystroke.key.as_str(), "enter" | "space")
            {
                handler(s, w, c);
                c.stop_propagation();
            }
        }))
        .on_click(cx.listener(move |s, _, w, c| handler(s, w, c)))
}

fn go(id: impl Into<ElementId>, target: Target, cx: &Context<Desk>) -> Stateful<Div> {
    interactive(id, move |s, w, c| s.run(target, w, c), cx)
}
fn heading(text: impl IntoElement) -> Div {
    div()
        .text_size(px(18.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(text)
}

fn badge(text: impl IntoElement, tint: u32) -> Div {
    small(text)
        .flex_shrink_0()
        .px(px(8.))
        .py(px(3.))
        .text_color(rgb(tint))
        .bg(rgba(tint << 8 | 0x17))
        .rounded(px(6.))
}

impl Desk {
    pub fn new(w: &mut Window, cx: &mut Context<Self>) -> Self {
        let weak = cx.weak_entity();
        w.on_window_should_close(cx, move |window, c| {
            weak.update(c, |s, c| {
                if s.announcements.saving()
                    || s.local.saving_appearance()
                    || s.local.saving_network()
                    || s.local.saving_guide()
                {
                    s.notice = Some("正在保存设置或阅读进度，请稍后再关闭。");
                    c.notify();
                    return false;
                }
                if s.manager.busy() {
                    s.notice = Some("请等工具操作结束，或在安装与配置页取消下载");
                    c.notify();
                    return false;
                }
                if s.manager.has_terminal() {
                    s.notice = Some("请先退出星芒打开的终端，再关闭工作台");
                    c.notify();
                    return false;
                }
                if s.history.writing {
                    s.notice = Some("导出完成后再关闭工作台");
                    c.notify();
                    return false;
                }
                if s.assets.writing() {
                    s.notice = Some("素材正在保存，请稍后再关闭工作台。");
                    c.notify();
                    return false;
                }
                s.story_close(window, c)
                    && s.movie_close(window, c)
                    && s.images_close(window, c)
                    && s.conversation_close(window, c)
                    && s.account_close(window, c)
            })
            .unwrap_or(true)
        });
        let focus = cx.focus_handle();
        w.focus(&focus, cx);
        let tools = planner::current_platform()
            .map(|platform| {
                TOOLS
                    .into_iter()
                    .filter(|t| t.visible(platform, std::env::consts::ARCH))
                    .collect()
            })
            .unwrap_or_default();
        let command = palette::CommandBox::new(w, cx);
        let history = history::History::new(w, cx);
        let account = account::Panel::new(w, cx);
        let mut desktop = Self {
            nav: Navigation::default(),
            entry: Entry::Welcome,
            light: true,
            paused: false,
            settings: settings::Settings::new(w, cx),
            help: help::Feedback::new(w, cx),
            extensions: extensions::Extensions::new(w, cx),
            remote: remote::Remote::default(),
            backups: Default::default(),
            focus,
            compact_sidebar: false,
            drawer: false,
            scrolls: std::array::from_fn(|_| ScrollHandle::new()),
            command,
            manager: tools::Manager::new(w, cx),
            tools,
            scan: None,
            selected: Vec::new(),
            local: local_state::LocalState::default(),
            history,
            chat: chat::Chat::new(w, cx),
            conversation: Default::default(),
            images: Default::default(),
            image_panel: images::Panel::new(w, cx),
            movie: Default::default(),
            movie_panel: movie::Panel::new(w, cx),
            story_panel: storyboard::Panel::new(w, cx),
            storyboard: Default::default(),
            assets: assets::Assets::new(w, cx),
            guide: guide::Guide::new(w, cx),
            account,
            announcements: Default::default(),
            notice: None,
        };
        desktop.restore_local_state(w, cx);
        desktop
    }
    fn sync_after_account_switch(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.account.reset_wallet();
        self.account.reset_invite();
        self.sync_announcements(w, cx);
        self.sync_conversation(w, cx);
        self.sync_assets(w, cx);
        self.sync_images(w, cx);
        self.sync_movie(w, cx);
        self.sync_story(w, cx);
    }

    fn leave_creation(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.leave_chat(w, cx);
        self.leave_images(w, cx);
        self.leave_movie(w, cx);
        self.leave_story(w, cx);
        self.leave_assets(w, cx);
    }

    fn composing(&self, cx: &App) -> bool {
        self.command.input.read(cx).is_composing()
            || self.history.input.read(cx).is_composing()
            || (self.nav.page() == Page::Create
                && (self.chat.composing(cx)
                    || self.image_panel.composing(cx)
                    || self.movie_panel.composing(cx)
                    || self.story_panel.composing(cx)
                    || self.assets.composing(cx)))
            || (self.nav.page() == Page::Guide && self.guide.composing(cx))
            || (self.nav.page() == Page::Account && self.account.composing(cx))
            || (self.nav.page() == Page::Settings && self.settings.composing(cx))
            || (self.nav.page() == Page::Help && self.help.composing(cx))
            || (self.nav.page() == Page::Extensions && self.extensions.composing(cx))
            || (self.nav.page() == Page::Manage && self.manager.composing(cx))
    }
    fn visit(&mut self, p: Page, w: &mut Window, cx: &mut Context<Self>) {
        if self.nav.page() == Page::Account && p != Page::Account && !self.leave_account(w, cx) {
            return;
        }
        if self.nav.page() == Page::Create && p != Page::Create {
            self.leave_creation(w, cx);
        }
        if self.nav.page() == Page::Manage && p != Page::Manage {
            self.manager.leave(w, cx);
        }
        if self.nav.page() == Page::Settings && p != Page::Settings {
            self.backups.leave();
        }
        if self.nav.page() == Page::Remote && p != Page::Remote {
            self.remote.leave();
        }
        self.nav.visit(p);
        self.drawer = false;
        self.notice = None;
        w.focus(&self.focus, cx);
        cx.notify()
    }
    fn run(&mut self, t: Target, w: &mut Window, cx: &mut Context<Self>) {
        if self.composing(cx) {
            return;
        }
        self.drawer = false;
        self.command.active = None;
        self.notice = None;
        w.focus(&self.focus, cx);
        use Target::*;
        match t {
            Page(p) => self.visit(p, w, cx),
            Detect => self.detect(w, cx),
            Manage(tool) => {
                self.visit(nav::Page::Manage, w, cx);
                if self.nav.page() == nav::Page::Manage {
                    self.choose_manager_tool(tool, w, cx);
                }
            }
            Tool(tool) => {
                if self.tools.contains(&tool) {
                    if !self.selected.contains(&tool) {
                        self.selected.push(tool)
                    }
                    self.visit(nav::Page::Inspect, w, cx);
                    self.scrolls[nav::Page::Inspect as usize].scroll_to_item(0);
                }
            }
            target => {
                let command = match target {
                    Canvas => None,
                    Open => Some(FileCmd::Replace(Intent::Open)),
                    New => Some(FileCmd::Replace(Intent::New)),
                    Import => Some(FileCmd::Replace(Intent::Import)),
                    Projects => Some(FileCmd::Projects),
                    _ => unreachable!(),
                };
                self.notice = windows::show_canvas(command, cx);
            }
        }
        cx.notify()
    }

    fn key(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.announcement_key(e, w, cx) {
            return;
        }
        let k = e.keystroke.key.as_str();
        let m = e.keystroke.modifiers;
        if self.composing(cx) {
            return;
        }
        if self.entry != Entry::Workspace {
            if self.entry == Entry::Auth && k == "escape" && m == Modifiers::default() {
                if !self.account_back(w, cx) {
                    self.return_to_welcome(w, cx);
                }
                cx.stop_propagation();
            }
            return;
        }
        if self.command.active.is_some() {
            if !m.control && !m.alt && !m.platform && !m.shift {
                self.palette_key(k, w, cx)
            }
            return;
        }
        let cmd = if cfg!(target_os = "macos") {
            m.platform
        } else {
            m.control
        };
        if self.nav.page() == Page::Account
            && !self.drawer
            && k == "escape"
            && self.account_back(w, cx)
        {
            cx.stop_propagation();
            return;
        }
        if self.nav.page() == Page::Create
            && !self.drawer
            && (self.images_key(e, w, cx)
                || self.movie_key(e, w, cx)
                || self.story_key(e, w, cx)
                || self.assets_key(e, w, cx)
                || self.chat_key(e, w, cx))
        {
            cx.stop_propagation();
            return;
        }
        let editing = self.history.input.read(cx).focus_handle(cx).is_focused(w)
            || (self.nav.page() == Page::Create
                && (self.chat.editing(w, cx)
                    || self.image_panel.editing(w, cx)
                    || self.movie_panel.editing(w, cx)
                    || self.story_panel.editing(w, cx)
                    || self.assets.editing(w, cx)))
            || (self.nav.page() == Page::Guide && self.guide.editing(w, cx))
            || (self.nav.page() == Page::Account && self.account.editing(w, cx))
            || (self.nav.page() == Page::Settings && self.settings.editing(w, cx))
            || (self.nav.page() == Page::Extensions && self.extensions.editing(w, cx))
            || (self.nav.page() == Page::Help && self.help.editing(w, cx))
            || (self.nav.page() == Page::Manage && self.manager.editing(w, cx));
        if k == "escape" {
            if self.drawer {
                self.drawer = false
            } else if editing {
                w.focus(&self.focus, cx)
            } else if self.nav.page() == Page::Manage && self.manager.confirming() {
                self.dismiss_tool(w, cx);
            } else if self.nav.page() == Page::History && self.history.open.is_some() {
                self.history.open = None
            } else if self.nav.page() == Page::Settings && self.backups.dismiss() {
                w.focus(&self.focus, cx);
            } else if (self.nav.page() == Page::Extensions && self.extensions_escape(w, cx))
                || (self.nav.page() == Page::Guide && self.guide_back(w, cx))
            {
                cx.stop_propagation();
                return;
            } else if self.notice.take().is_none() {
                return;
            }
        } else if editing {
            return;
        } else if cmd && !m.shift && !m.alt && k == "k" {
            self.show_palette(w, cx)
        } else if cmd
            && !m.shift
            && !m.alt
            && !self.drawer
            && self.nav.page() == Page::Home
            && shell::numbered_tool(k).is_some()
        {
            let Some(tool) = shell::numbered_tool(k) else {
                return;
            };
            if !self.tools.contains(&tool) || !self.home_installed(tool) {
                return;
            }
            self.home_main(tool, w, cx)
        } else if (cfg!(target_os = "macos") && m.platform && k == "[")
            || (!cfg!(target_os = "macos") && m.alt && k == "left")
        {
            self.drawer = false;
            if self.nav.page() == Page::Account && !self.leave_account(w, cx) {
                return;
            }
            if self.nav.page() == Page::Manage {
                self.manager.leave(w, cx);
            }
            if self.nav.page() == Page::Settings {
                self.backups.leave();
            }
            if self.nav.page() == Page::Remote {
                self.remote.leave();
            }
            if self.nav.page() == Page::Create {
                self.leave_creation(w, cx);
            }
            if self.nav.back() {
                w.focus(&self.focus, cx);
                self.notice = None
            }
        } else if m == Modifiers::default()
            && k == "/"
            && !self.drawer
            && self.nav.page() == Page::Guide
        {
            self.focus_guide_search(w, cx);
        } else if m == Modifiers::default() && k == "/" && self.nav.page() == Page::Settings {
            self.focus_settings_search(w, cx);
        } else if !m.shift
            && !m.alt
            && !m.platform
            && !m.control
            && k == "/"
            && self.nav.page() == Page::History
            && self.history.searchable()
        {
            self.history.input.update(cx, |f, c| f.focus(w, c));
        } else {
            return;
        }
        cx.notify();
        cx.stop_propagation();
    }
}

impl Render for Desk {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.window_content(w, cx)
    }
}
