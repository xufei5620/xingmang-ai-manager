//! Native window entry and shared navigation actions. Opening the preview
//! never signs the user in, probes tools, or provisions a sample configuration.
use super::*;
use xingmang_account_service::Legal;

mod rail;
mod workspace;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Entry {
    Welcome,
    Auth,
    Workspace,
}

#[derive(Clone, Copy)]
pub(super) enum WelcomeAction {
    Login,
    Register,
    Steps,
    Terms,
    Privacy,
    Motion,
    Support,
    Preview,
}

#[derive(Clone, Copy)]
pub(super) enum HomeAction {
    Main(Tool),
    More(Tool),
    Folder(Tool),
    RefreshWallet,
    Billing,
    TopUp,
    Recent(usize),
    Guide,
    Help,
}

pub(super) fn numbered_tool(key: &str) -> Option<Tool> {
    match key {
        "1" => Some(Tool::Claude),
        "2" => Some(Tool::Codex),
        "3" if cfg!(target_os = "linux") => Some(Tool::Grok),
        "3" => Some(Tool::CodexDesktop),
        "4" if !cfg!(target_os = "linux") => Some(Tool::Grok),
        _ => None,
    }
}

// Welcome and home provide their own background states. A border on keyboard
// focus keeps the control visible on both dark and light surfaces.
pub(super) fn welcome_click(
    id: &'static str,
    action: WelcomeAction,
    cx: &Context<Desk>,
) -> Stateful<Div> {
    bare_action(id, move |s, w, c| s.welcome_action(action, w, c), cx)
        .focus_visible(|s| s.border_1().border_color(rgb(0xc28a35)))
}

pub(super) fn home_click(
    id: impl Into<ElementId>,
    action: HomeAction,
    cx: &Context<Desk>,
) -> Stateful<Div> {
    bare_action(
        id,
        move |s, w, c| {
            if s.entry != Entry::Workspace
                || s.nav.page() != Page::Home
                || s.drawer
                || s.command.active.is_some()
                || s.composing(c)
            {
                return;
            }
            match action {
                HomeAction::Main(t) => s.home_main(t, w, c),
                HomeAction::More(t) => s.home_more(t, w, c),
                HomeAction::Folder(t) => s.home_folder(t, w, c),
                HomeAction::RefreshWallet => s.home_wallet(true, w, c),
                HomeAction::Billing => s.home_wallet(false, w, c),
                HomeAction::TopUp => s.open_top_up(w, c),
                HomeAction::Recent(index) => s.home_recent(index, w, c),
                HomeAction::Guide => s.visit(Page::Guide, w, c),
                HomeAction::Help => s.visit(Page::Help, w, c),
            }
        },
        cx,
    )
}

impl Desk {
    pub(in crate::desk) fn toggle_theme(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.light = !self.light;
        self.save_appearance(local_state::Change::Theme, w, cx);
        cx.notify();
    }

    pub(in crate::desk) fn return_to_welcome(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.account.profile().is_some() || self.composing(cx) {
            return;
        }
        self.visit(Page::Home, w, cx);
        if self.nav.page() != Page::Home {
            return;
        }
        self.command.active = None;
        self.nav = Navigation::default();
        self.drawer = false;
        self.entry = Entry::Welcome;
        cx.notify();
    }

    pub(in crate::desk) fn welcome_action(
        &mut self,
        action: WelcomeAction,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.entry != Entry::Welcome {
            return;
        }
        match action {
            WelcomeAction::Motion => {
                self.paused = !self.paused;
                self.save_appearance(local_state::Change::Animation, w, cx);
            }
            WelcomeAction::Preview | WelcomeAction::Steps | WelcomeAction::Support => {
                self.entry = Entry::Workspace;
                let page = match action {
                    WelcomeAction::Steps => Page::Guide,
                    WelcomeAction::Support => Page::Help,
                    _ => Page::Home,
                };
                self.visit(page, w, cx);
            }
            WelcomeAction::Login
            | WelcomeAction::Register
            | WelcomeAction::Privacy
            | WelcomeAction::Terms => {
                if matches!(action, WelcomeAction::Register) && cfg!(feature = "legacy-account") {
                    return;
                }
                self.entry = Entry::Auth;
                self.visit(Page::Account, w, cx);
                let cmd = match action {
                    WelcomeAction::Terms => Some(account::Do::Legal(Legal::Terms)),
                    WelcomeAction::Privacy => Some(account::Do::Legal(Legal::Privacy)),
                    WelcomeAction::Register => Some(account::Do::OpenRegister),
                    _ => None,
                };
                if let Some(cmd) = cmd {
                    self.account_do(cmd, w, cx);
                }
                self.focus_auth_input(w, cx);
            }
        }
        cx.notify();
    }

    fn open_top_up(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.visit(Page::Account, w, cx);
        if self.nav.page() == Page::Account {
            if self.account.profile().is_some() {
                self.account_do(account::Do::Wallet, w, cx);
            } else {
                self.notice = Some("请先登录查看账户余额。预览版不会发起付款。");
                cx.notify();
            }
        }
    }
}

#[derive(Clone, Copy)]
struct Colors {
    bg: u32,
    side: u32,
    panel: u32,
    text: u32,
    faint: u32,
    line: u32,
    hover: u32,
    accent: u32,
}
impl Colors {
    fn new(light: bool) -> Self {
        if light {
            Self {
                bg: 0xfbf9f6,
                side: 0xf3f0e9,
                panel: 0xffffff,
                text: 0x0b2040,
                faint: 0x495f7c,
                line: 0xe8e5df,
                hover: 0xe9e4dc,
                accent: 0xac701a,
            }
        } else {
            Self {
                bg: NIGHT,
                side: RAIL,
                panel: CARD,
                text: TEXT,
                faint: GREY,
                line: BORDER,
                hover: ROLL,
                accent: GOLD,
            }
        }
    }
    fn quiet(self, v: Stateful<Div>) -> Stateful<Div> {
        v.text_color(rgb(self.faint))
            .hover(move |s| s.bg(rgb(self.hover)).text_color(rgb(self.text)))
            .focus_visible(move |s| {
                s.bg(rgb(self.hover))
                    .text_color(rgb(self.text))
                    .border_1()
                    .border_color(rgb(self.accent))
            })
    }
}

const COMPACT_AT: f32 = 1272.;
const RAIL_WIDTH: f32 = 224.;
const STRIP: f32 = 60.;

#[cfg(test)]
mod tests {
    use super::{Tool, numbered_tool};
    #[test]
    fn shortcuts_follow_the_host_platform() {
        assert_eq!(numbered_tool("1"), Some(Tool::Claude));
        assert_eq!(numbered_tool("2"), Some(Tool::Codex));
        if cfg!(target_os = "linux") {
            assert_eq!(numbered_tool("3"), Some(Tool::Grok));
            assert_eq!(numbered_tool("4"), None);
        } else {
            assert_eq!(numbered_tool("3"), Some(Tool::CodexDesktop));
            assert_eq!(numbered_tool("4"), Some(Tool::Grok));
        }
        assert_eq!(numbered_tool("0"), None);
        assert_eq!(numbered_tool(""), None);
    }
}
