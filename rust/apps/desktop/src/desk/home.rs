use super::*;
use xingmang_tool_planner::{Platform, Runtime};

mod cards;
mod creation;
mod inspection;
mod overview;

// Use the same dawn / obsidian palette for Home, Create and Inspect.
#[derive(Clone, Copy)]
struct HomeStyle(bool);

impl HomeStyle {
    fn pick(self, light: u32, dark: u32) -> u32 {
        if self.0 { light } else { dark }
    }
    fn text(self) -> u32 {
        self.pick(0x0d1f3a, 0xecedf0)
    }
    fn detail(self) -> u32 {
        self.pick(0x46566e, 0xa9afba)
    }
    fn muted(self) -> u32 {
        self.pick(0x5c6a80, 0x969da8)
    }
    fn panel(self) -> u32 {
        self.pick(0xffffff, 0x16181e)
    }
    fn line(self) -> u32 {
        self.pick(0xe9ebef, 0x2a2b33)
    }
    fn accent(self) -> u32 {
        self.pick(0x80591b, 0xeacf98)
    }
    fn focus(self) -> u32 {
        self.pick(0xb8862f, 0xe3c285)
    }

    fn note(self, text: impl IntoElement) -> Div {
        div()
            .text_size(px(12.))
            .line_height(px(18.))
            .text_color(rgb(self.muted()))
            .child(text)
    }

    fn title(self, text: impl IntoElement, size: f32) -> Div {
        div()
            .text_size(px(size))
            .line_height(px((size * 1.36).round()))
            .font_weight(FontWeight::SEMIBOLD)
            .child(text)
    }

    fn divider(self) -> Div {
        rule().bg(rgb(self.line()))
    }

    fn subtle(self, view: Stateful<Div>) -> Stateful<Div> {
        view.gap(px(2.))
            .rounded(px(5.))
            .text_color(rgb(self.detail()))
            .text_size(px(12.))
            .line_height(px(18.))
    }

    fn more(self, view: Stateful<Div>, caption: &'static str) -> Stateful<Div> {
        self.subtle(view)
            .h(px(20.))
            .child(caption)
            .child(glyph(I::ChevronRight, 13.))
    }

    fn button(self, view: Stateful<Div>, compact: bool) -> Stateful<Div> {
        self.subtle(view)
            .gap(px(6.))
            .justify_center()
            .h(px(if compact { 32. } else { 36. }))
            .px(px(if compact { 10. } else { 13. }))
            .border_1()
            .border_color(rgb(self.pick(0x808b9c, 0x45474f)))
            .text_color(rgb(self.text()))
            .text_size(px(if compact { 12.5 } else { 13. }))
            .bg(linear_gradient(
                180.,
                linear_color_stop(rgb(self.panel()), 0.),
                linear_color_stop(rgb(self.pick(0xf9f7f3, 0x292b33)), 1.),
            ))
            .shadow(vec![
                BoxShadow::new(
                    px(0.),
                    px(1.),
                    rgba(self.pick(0x0d1f3a12, 0x00000040)).into(),
                )
                .blur_radius(px(2.)),
            ])
    }

    fn logo(self, tool: Tool, size: f32) -> Div {
        row()
            .size(px(size))
            .flex_shrink_0()
            .justify_center()
            .rounded(px(7.))
            .bg(rgb(self.panel()))
            .border_1()
            .border_color(rgb(self.pick(0xe3e6ec, 0x34363f)))
            .child(branding::tool_icon(tool, (size * 0.62).round(), !self.0))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Primary {
    Install,
    Configure,
    Verify,
    Detect,
    Open,
    OpenDesktop,
    Trial,
}

impl Primary {
    fn for_tool(
        tool: Tool,
        installed: bool,
        evidence: Option<Evidence>,
        online: bool,
        trial: bool,
    ) -> Self {
        if tool == Tool::WorkBuddy && !installed {
            Self::Detect
        } else if installed {
            match tool {
                _ if tools::desktop_open::supported(tool) => Self::OpenDesktop,
                Tool::Claude | Tool::Codex | Tool::Grok | Tool::AntigravityCli => {
                    if online {
                        Self::Open
                    } else if trial {
                        Self::Trial
                    } else {
                        Self::Configure
                    }
                }
                _ => Self::Configure,
            }
        } else {
            match evidence {
                Some(Evidence::Found) => Self::Verify,
                Some(Evidence::Unconfirmed) => Self::Detect,
                _ => Self::Install,
            }
        }
    }

    fn caption(self) -> &'static str {
        match self {
            Self::Install => "安装",
            Self::Configure => "配置",
            Self::Verify => "核对",
            Self::Detect => "重新检测",
            Self::Open | Self::OpenDesktop => "打开",
            Self::Trial => "本机试运行",
        }
    }

    fn icon(self) -> I {
        match self {
            Self::Install => I::Download,
            Self::Configure => I::Settings,
            Self::Verify => I::ScanLine,
            Self::Detect => I::RefreshCw,
            Self::Open | Self::OpenDesktop | Self::Trial => I::Play,
        }
    }

    fn control(self, id: impl Into<ElementId>, tool: Tool, cx: &Context<Desk>) -> Stateful<Div> {
        let view = match self {
            Self::Detect if tool != Tool::WorkBuddy => go(id, Target::Detect, cx),
            Self::Configure
                if matches!(
                    tool,
                    Tool::Claude | Tool::Codex | Tool::Grok | Tool::AntigravityCli
                ) =>
            {
                home_click(id, HomeAction::More(tool), cx)
            }
            _ => home_click(id, HomeAction::Main(tool), cx),
        };
        view.aria_label(format!("{} {}", self.caption(), tool.title()))
    }
}

pub(super) fn symbol(t: Tool) -> (I, u32, &'static str) {
    use Tool::*;
    match t {
        Claude => (I::Asterisk, 0xf2a481, "命令行"),
        ClaudeDesktop => (I::Asterisk, 0xf2a481, "桌面应用"),
        Codex => (I::SquareTerminal, 0x90c8ff, "命令行"),
        CodexDesktop => (I::AppWindow, 0x90c8ff, "桌面应用"),
        AntigravityCli => (I::Triangle, 0xb4abff, "命令行"),
        AntigravityDesktop => (I::Triangle, 0xb4abff, "桌面应用"),
        Grok => (I::Orbit, 0xd6dee9, "命令行"),
        WorkBuddy => (I::MessagesSquare, 0x82ceb4, "桌面应用"),
    }
}

impl HomeStyle {
    fn entry_icon(self, icon: I, size: f32) -> Div {
        row()
            .size(px(size))
            .flex_shrink_0()
            .rounded(px(9.))
            .justify_center()
            .bg(rgb(self.pick(0xf8efdf, 0x302c2a)))
            .child(glyph(icon, 18.).text_color(rgb(self.accent())))
    }
}
pub(super) fn frame() -> Div {
    stack()
        .p(px(19.))
        .gap(px(14.))
        .rounded(px(13.))
        .bg(rgb(RAIL))
        .border_1()
        .border_color(rgb(BORDER))
}
impl Desk {
    fn evidence(&self, t: Tool) -> Option<Evidence> {
        self.scan.as_ref().map(|s| s.tool(t))
    }
    pub(super) fn home(&self, width: f32, _height: f32, cx: &Context<Self>) -> Div {
        let theme = HomeStyle(self.light);
        let display = self.home_display();
        let (installed, remaining): (Vec<_>, Vec<_>) = self
            .tools
            .iter()
            .copied()
            .partition(|&tool| self.home_installed(tool));

        stack()
            .gap(px(14.))
            .text_color(rgb(theme.text()))
            .child(self.home_heading(&display, installed.len(), theme, cx))
            .child(self.home_overview(width, &installed, &display, theme, cx))
            .child(self.home_tools(width, &installed, &remaining, theme, cx))
            .children(self.first_card(cx))
            .child(self.home_wells(width, theme, cx))
    }
}
