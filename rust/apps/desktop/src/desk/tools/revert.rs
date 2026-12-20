use super::theme::{ButtonKind, Tone, ToolsTheme};
use super::*;

pub(super) fn action(
    t: Tool,
    from: Channel,
    to: Channel,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Option<Div> {
    let current = distribution::package_for(t, from).ok()?;
    let target = distribution::package_for(t, to).ok()?;
    Some(
        ToolsTheme::wrap_row(8.)
            .justify_between()
            .child(theme.note(format!("已安装 v{}", current.version)))
            .child(
                theme
                    .control(
                        "rollback-previous",
                        move |s, w, c| s.request_rollback(from, to, w, c),
                        Some(I::RotateCcw),
                        format!("回退到 v{}", target.version),
                        ButtonKind::Link,
                        cx,
                    )
                    .aria_label("回退到更新前的版本"),
            ),
    )
}

pub(super) fn confirm(
    t: Tool,
    from: Channel,
    to: Channel,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let (Ok(current), Ok(target)) = (
        distribution::package_for(t, from),
        distribution::package_for(t, to),
    ) else {
        return theme
            .card()
            .gap(px(15.0))
            .child(theme.heading("暂无法回退"))
            .child(div().child(format!(
                "未能解析 {} 更新前的安装包，暂时无法回退。",
                t.title(),
            )))
            .child(theme.note("现有配置、备份和历史会话均未改动。"))
            .child(theme.divider())
            .child(ToolsTheme::wrap_row(9.).child(theme.control(
                "tool-dismiss",
                Desk::dismiss_tool,
                Some(I::X),
                "返回",
                ButtonKind::Secondary,
                cx,
            )));
    };
    let to_ver = format!("v{}", target.version);
    let from_ver = format!("v{}", current.version);
    let detail = format!("将重新下载并核验 {} 的旧版安装包。", t.title());
    theme
        .card()
        .gap(px(15.0))
        .child(theme.heading("回退到更新前的版本"))
        .child(
            row()
                .flex_wrap()
                .items_center()
                .gap(px(6.0))
                .child(theme.badge(from_ver, Tone::Neutral))
                .child(theme.note("→"))
                .child(theme.badge(to_ver, Tone::Ok)),
        )
        .child(div().child(detail))
        .child(
            stack()
                .gap(px(6.0))
                .child(theme.note("配置、备份和历史会话都会保留，安装后可随时再选新版本。"))
                .child(theme.note("通过星芒更新后，14 天内可回退一次。")),
        )
        .child(theme.divider())
        .child(
            ToolsTheme::wrap_row(9.)
                .child(theme.control(
                    "tool-confirm",
                    Desk::approve_tool,
                    Some(I::Check),
                    "确认回退",
                    ButtonKind::Primary,
                    cx,
                ))
                .child(theme.control(
                    "tool-dismiss",
                    Desk::dismiss_tool,
                    Some(I::X),
                    "取消",
                    ButtonKind::Secondary,
                    cx,
                )),
        )
}

impl Desk {
    pub(super) fn request_rollback(
        &mut self,
        from: Channel,
        to: Channel,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.nav.page() != Page::Manage
            || self.manager.busy()
            || self.manager.composing(cx)
            || self.manager.confirming()
            || self.manager.reversion != Some((from, to))
            || from == to
            || self.require_install_login(w, cx)
        {
            return;
        }
        self.manager.pending = Some(Pending::Revert(from, to));
        self.scrolls[Page::Manage as usize].scroll_to_item(0);
        w.focus(&self.focus, cx);
        cx.notify();
    }
}
