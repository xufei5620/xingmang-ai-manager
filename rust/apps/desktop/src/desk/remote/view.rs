use super::*;

#[derive(Clone, Copy)]
struct Style(bool);

impl Style {
    fn pick(self, light: u32, dark: u32) -> u32 {
        if self.0 { light } else { dark }
    }
    fn ink(self) -> u32 {
        self.pick(0x0d1f3a, 0xecedf0)
    }
    fn muted(self) -> u32 {
        self.pick(0x526077, 0xa9afba)
    }
    fn accent(self) -> u32 {
        self.pick(0x80591b, 0xeacf98)
    }
    fn focus(self) -> u32 {
        self.pick(0xb8862f, 0xe3c285)
    }
    fn line(self) -> u32 {
        self.pick(0xe6e5e4, 0x303139)
    }
    fn soft(self) -> u32 {
        self.pick(0xf8f2e7, 0x30291e)
    }
    fn heading(self, title: impl IntoElement, size: f32) -> Div {
        div()
            .text_size(px(size))
            .line_height(px(size + 7.))
            .font_weight(FontWeight::SEMIBOLD)
            .child(title)
    }
    fn note(self, text: impl IntoElement) -> Div {
        div()
            .text_size(px(13.))
            .line_height(px(20.))
            .text_color(rgb(self.muted()))
            .child(text)
    }
    fn card(self) -> Div {
        stack()
            .p(px(18.))
            .flex_shrink_0()
            .gap(px(13.))
            .bg(rgb(self.pick(0xffffff, 0x16181e)))
            .border_1()
            .border_color(rgb(self.line()))
            .rounded(px(13.))
    }
    fn button(self, element: Stateful<Div>, label: &'static str) -> Stateful<Div> {
        element
            .h(px(32.))
            .justify_center()
            .px(px(11.))
            .gap(px(5.))
            .border_1()
            .border_color(rgb(self.pick(0xb7bfca, 0x494b55)))
            .text_size(px(13.))
            .text_color(rgb(self.ink()))
            .hover(|s| s.bg(rgb(self.soft())).text_color(rgb(self.ink())))
            .focus_visible(|s| {
                s.bg(rgb(self.soft()))
                    .text_color(rgb(self.accent()))
                    .border_color(rgb(self.focus()))
            })
            .child(label)
    }
}

fn status(
    available: bool,
    scanning: bool,
    evidence: Option<Evidence>,
) -> (&'static str, &'static str) {
    if !available {
        return ("暂不支持", "当前系统暂不支持通过星芒管理 Codex。");
    }
    if scanning {
        return ("检查中…", "正在检查本机工具的常用入口。");
    }
    match evidence {
        None => (
            "未检查",
            "仅检查本机工具的常用入口，不会运行程序或读取账号配置。",
        ),
        Some(Evidence::Found) => ("发现入口", "已找到 Codex 入口，尚未验证能否运行。"),
        Some(Evidence::NotDetected) => (
            "未检测到",
            "常用位置没有找到 Codex，可前往「安装与配置」核对。",
        ),
        Some(Evidence::Unconfirmed) => (
            "未确认",
            "暂时无法确认 Codex 入口，请重试或前往「安装与配置」核对。",
        ),
    }
}

fn local_check(desk: &Desk, width: f32, style: Style, cx: &Context<Desk>) -> Div {
    let available = desk.tools.contains(&Tool::Codex) && tools::managed(Tool::Codex);
    let evidence = desk.scan.as_ref().map(|scan| scan.tool(Tool::Codex));
    let (label, body) = status(available, desk.scanning(), evidence);
    let detail = stack()
        .min_w_0()
        .gap(px(4.))
        .when(width >= 690., |d| d.flex_1())
        .child(
            row()
                .gap(px(9.))
                .child(style.heading("本机 Codex", 15.))
                .child(
                    badge(label, style.accent())
                        .id("remote-codex-status")
                        .role(Role::Status),
                ),
        )
        .child(style.note(body))
        .when(desk.home_installed(Tool::Codex), |d| {
            d.child(style.note("星芒预览区另有安装记录，可在安装与配置页复检。"))
        });
    let actions = row()
        .gap(px(8.))
        .flex_wrap()
        .when(!desk.scanning(), |d| {
            let caption = if evidence.is_some() {
                "重新检查"
            } else {
                "检查本机"
            };
            d.child(style.button(go("remote-check", Target::Detect, cx), caption))
        })
        .child(
            style.button(
                go("remote-manage", Target::Manage(Tool::Codex), cx)
                    .aria_label("前往 Codex 安装与配置"),
                "安装与配置",
            ),
        );
    style
        .card()
        .when(width >= 690., |d| d.flex_row().items_center())
        .child(detail)
        .when(available, |d| d.child(actions))
}

fn methods(desk: &Desk, width: f32, style: Style, cx: &Context<Desk>) -> Stateful<Div> {
    row()
        .id("remote-methods")
        .role(Role::TabList)
        .aria_label("连接方式和通用设置")
        .tab_group()
        .gap(px(9.))
        .children(Tab::ALL.map(|tab| {
            let selected = desk.remote.tab == tab;
            let (icon, hint) = match tab {
                Tab::Feishu => (I::MessagesSquare, "推荐长期使用"),
                Tab::Weixin => (I::MessageSquare, "实验功能"),
                Tab::General => (I::Settings2, "本机预选"),
            };
            let focus = desk
                .remote
                .handle(tab, cx)
                .clone()
                .tab_index(0)
                .tab_stop(selected);
            interactive(
                ("remote-tab", tab as usize),
                move |s, w, c| s.remote_tab(tab, w, c),
                cx,
            )
            .track_focus(&focus)
            .role(Role::Tab)
            .aria_selected(selected)
            .aria_label(format!("{}，{hint}", tab.title()))
            .on_key_down(cx.listener(move |s, e: &KeyDownEvent, w, c| {
                if e.keystroke.modifiers == Modifiers::default()
                    && let Some(next) = tab.next(&e.keystroke.key)
                {
                    s.remote_tab(next, w, c);
                    c.stop_propagation();
                }
            }))
            .flex_1()
            .min_w_0()
            .justify_center()
            .h(px(if width < 690. { 43. } else { 58. }))
            .border_1()
            .border_color(rgb(if selected {
                style.focus()
            } else {
                style.line()
            }))
            .when(selected, |d| {
                d.bg(rgb(style.soft())).text_color(rgb(style.accent()))
            })
            .hover(|d| d.bg(rgb(style.soft())).text_color(rgb(style.ink())))
            .focus_visible(|d| {
                d.bg(rgb(style.soft()))
                    .text_color(rgb(style.accent()))
                    .border_color(rgb(style.accent()))
            })
            .when(width >= 460., |d| d.child(glyph(icon, 17.)))
            .child(style.heading(tab.title(), 14.))
            .when(width >= 690., |d| {
                d.child(style.note(hint).text_size(px(12.)))
            })
        }))
}

fn channel(desk: &Desk, style: Style, cx: &Context<Desk>) -> Div {
    let weixin = desk.remote.tab == Tab::Weixin;
    let (name, text) = if weixin {
        (
            "微信设置",
            "微信通过手机扫码登录，在微信里的机器人对话中使用。实验通道可能随时中断。",
        )
    } else {
        (
            "飞书设置",
            "飞书使用官方接口，适合长期使用。需要先在飞书开放平台创建自己的机器人。",
        )
    };
    stack()
        .gap(px(9.))
        .child(row().gap(px(8.)).child(style.heading(name, 15.)).child(badge("未接入", style.muted())))
        .child(style.note(text))
        .when(weixin, |d| d.child(style.note("当前版本不提供微信扫码登录和手机配对。")))
        .when(!weixin, |d| {
            let expanded = desk.remote.guide;
            d.child(
                interactive("remote-feishu-guide", |s, _, c| {
                    if s.remote_active() && s.remote.tab == Tab::Feishu {
                        s.remote.guide = !s.remote.guide;
                        c.notify();
                    }
                }, cx)
                    .aria_expanded(expanded)
                    .text_color(rgb(style.accent()))
                    .text_size(px(13.))
                    .py(px(5.))
                    .gap(px(6.))
                    .hover(|s| s.bg(rgb(style.soft())).text_color(rgb(style.ink())))
                    .focus_visible(|s| s.bg(rgb(style.soft())).text_color(rgb(style.accent())))
                    .child(glyph(if expanded { I::Minus } else { I::ChevronRight }, 15.))
                    .child("飞书机器人说明"),
            )
            .when(expanded, |d| {
                d.child(style.note("飞书机器人属于你的企业自建应用，发布后可以在飞书中找到它。当前版本不接受应用密钥，也不会登录或配对。"))
            })
        })
}

fn workspace(desk: &Desk, width: f32, style: Style, cx: &Context<Desk>) -> Div {
    let choices = &desk.remote.folders;
    let pending = desk.remote.picking.is_some();
    let count = choices.items.len();
    let actions = row()
        .gap(px(8.))
        .flex_wrap()
        .when(pending, |d| {
            d.child(
                style
                    .note("正在选择或检查文件夹…")
                    .id("remote-folder-picking")
                    .role(Role::Status),
            )
        })
        .when(!pending && count < folders::MAX, |d| {
            d.child(style.button(
                interactive("remote-folder-add", Desk::pick_remote_folder, cx),
                if count == 0 {
                    "选择文件夹"
                } else {
                    "添加文件夹"
                },
            ))
        })
        .when(!pending && count > 0, |d| {
            d.child(style.button(
                interactive(
                    "remote-folder-clear",
                    |s, _, c| s.remote_choice(FolderChoice::Clear, c),
                    cx,
                ),
                "清空预选",
            ))
        });
    stack().gap(px(11.))
        .child(
            row().gap(px(10.)).flex_wrap()
                .child(style.heading("工作文件夹", 15.))
                .child(style.note(format!("{count} / {}", folders::MAX)))
                .child(gap())
                .child(actions),
        )
        .child(style.note("请选择具体的项目文件夹。预选只保留到关闭窗口，不读取项目内容，也不会授予访问权限。"))
        .when(count == folders::MAX, |d| d.child(style.note(folders::FULL).text_color(rgb(style.accent()))))
        .when_some(desk.remote.problem, |d, message| d.child(style.note(message).text_color(rgb(style.pick(0xa03929, 0xffada5))).id("remote-folder-error").role(Role::Alert)))
        .children(choices.items.iter().enumerate().map(|(index, folder)| {
            let id = folder.id;
            let selected = Some(id) == choices.current;
            let name = folder.path.file_name().unwrap_or_default().to_string_lossy().into_owned();
            let info = stack().gap(px(2.)).min_w_0()
                .when(width >= 560., |d| d.flex_1())
                .child(style.heading(name, 13.).truncate())
                .child(style.note(folder.path.to_string_lossy().into_owned()).text_size(px(12.)).truncate());
            row()
                .gap(px(10.))
                .when(width < 560., |d| d.flex_col().items_start())
                .child(info)
                .when(selected, |d| d.child(badge("当前预选", style.accent())))
                .when(!pending && !selected, |d| {
                    d.child(row().gap(px(7.))
                        .child(style.button(interactive(("remote-use", index), move |s, _, c| s.remote_choice(FolderChoice::Select(id), c), cx), "设为当前"))
                        .child(style.button(interactive(("remote-remove", index), move |s, _, c| s.remote_choice(FolderChoice::Remove(id), c), cx), "移除")))
                })
        }))
        .child(rule().bg(rgb(style.line())))
        .child(style.heading("权限与自动连接", 14.))
        .child(style.note("本次预选不会修改 Codex 的权限、模型或对话。当前版本不支持自动连接，也不会在后台保持唤醒。"))
}

pub(super) fn page(desk: &Desk, width: f32, cx: &Context<Desk>) -> Div {
    let style = Style(desk.light);
    let general = desk.remote.tab == Tab::General;
    let steps = [
        ("1", "连接机器人", "尚未接入"),
        (
            "2",
            "选定文件夹",
            if desk.remote.folders.current.is_some() {
                "已预选"
            } else {
                "未预选"
            },
        ),
        ("3", "开启并配对", "暂不可用"),
    ];
    let panel = if general {
        workspace(desk, width, style, cx)
    } else {
        channel(desk, style, cx)
    };
    stack()
        .gap(px(15.))
        .text_color(rgb(style.ink()))
        .bg(rgb(style.pick(0xfbf9f6, NIGHT)))
        .child(
            stack().gap(px(5.))
                .child(
                    row().gap(px(10.))
                        .child(style.heading("遥控", 23.))
                        .child(badge("未连接", style.muted())),
                )
                .child(style.note("手机遥控使用这台电脑上的 Codex 和当前账号的额度。本版本尚未接入飞书或微信，只提供本机准备检查。")),
        )
        .child(
            row().gap(px(12.)).flex_wrap()
                .children(steps.map(|(n, title, state)| {
                    row().gap(px(7.)).when(width >= 630., |d| d.flex_1())
                        .child(style.heading(n, 13.).text_color(rgb(style.accent())))
                        .child(style.heading(title, 13.))
                        .child(style.note(state).text_size(px(12.)))
                })),
        )
        .child(
            style.card()
                .child(style.heading("连接方式", 16.))
                .child(methods(desk, width, style, cx))
                .child(rule().bg(rgb(style.line())))
                .child(panel.id("remote-panel").role(Role::TabPanel).aria_label(desk.remote.tab.title()))
                .when(!general, |d| {
                    d.child(row().flex_wrap().gap(px(8.))
                        .child(style.note(if desk.remote.folders.current.is_some() { "工作文件夹已在本机预选。" } else { "还没有预选工作文件夹。" }))
                        .child(gap())
                        .child(style.button(
                            interactive("remote-go-general", |s, w, c| s.remote_tab(Tab::General, w, c), cx),
                            "查看通用设置",
                        )))
                }),
        )
        .child(local_check(desk, width, style, cx))
        .child(
            row().gap(px(8.))
                .child(glyph(I::ShieldCheck, 16.).text_color(rgb(style.muted())))
                .child(style.note("请妥善保管账号。任何能使用已绑定账号的人都可能操作这台电脑。").flex_1().min_w_0()),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_readiness_does_not_claim_remote_capability() {
        for (available, scanning, evidence, expected) in [
            (false, false, Some(Evidence::Found), "暂不支持"),
            (true, true, Some(Evidence::Found), "检查中…"),
            (true, false, None, "未检查"),
            (true, false, Some(Evidence::Found), "发现入口"),
            (true, false, Some(Evidence::NotDetected), "未检测到"),
            (true, false, Some(Evidence::Unconfirmed), "未确认"),
        ] {
            let (label, detail) = status(available, scanning, evidence);
            assert_eq!(label, expected);
            assert!(!detail.contains("已连接"));
            assert!(!detail.contains("已安装"));
        }
    }
}
