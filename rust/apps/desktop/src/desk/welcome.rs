use super::*;

#[derive(Debug, Clone, Copy, PartialEq)]
struct Layout {
    pad_x: f32,
    hero_gap: f32,
    show_orbit: bool,
    orbit_side: f32,
    logo_side: f32,
    wordmark_size: f32,
    wordmark_gap: f32,
    title_size: f32,
    title_line: f32,
    title_mt: f32,
    lead_size: f32,
    lead_line: f32,
    lead_mt: f32,
    lead_max_w: f32,
    cta_mt: f32,
    button_h: f32,
    links_mt: f32,
    link_size: f32,
    show_footer: bool,
    footer_py_top: f32,
    footer_py_bottom: f32,
    footer_gap: f32,
    feature_icon: f32,
    feature_title: f32,
    feature_body: f32,
    feature_body_line: f32,
    qr_side: f32,
    support_gap: f32,
}

#[derive(Clone, Copy)]
struct Palette {
    ink: Rgba,
    body: Rgba,
    muted: Rgba,
    primary_bg: Rgba,
    primary_hover: Rgba,
    primary_fg: Rgba,
    secondary_bg: Rgba,
    secondary_hover: Rgba,
    secondary_border: Rgba,
    secondary_hover_border: Rgba,
    link: Rgba,
    link_hover: Rgba,
    link_muted: Rgba,
    link_hover_bg: Rgba,
    accent_icon: Rgba,
    divider: Rgba,
    footer_bg: Rgba,
    sep: Rgba,
}

fn palette(dark: bool) -> Palette {
    if dark {
        Palette {
            ink: rgb(0xf2f5fa),
            body: rgb(0xb0bfd4),
            muted: rgb(0x8698b2),
            primary_bg: rgb(0x2d6cdf),
            primary_hover: rgb(0x3c7cf0),
            primary_fg: rgb(0xffffff),
            secondary_bg: rgba(0xffffff12),
            secondary_hover: rgba(0x283447cc),
            secondary_border: rgba(0xffffff26),
            secondary_hover_border: rgba(0xffffff42),
            link: rgb(0xd8b16a),
            link_hover: rgb(0xf0cf8e),
            link_muted: rgb(0xa8926a),
            link_hover_bg: rgba(0xd8b16a1a),
            accent_icon: rgb(0xd8b16a),
            divider: rgba(0xffffff1a),
            footer_bg: rgba(0x08101e78),
            sep: rgba(0xd8b16a45),
        }
    } else {
        Palette {
            ink: rgb(0x092044),
            body: rgb(0x46566e),
            muted: rgb(0x5c6b80),
            primary_bg: rgb(0x092044),
            primary_hover: rgb(0x133569),
            primary_fg: rgb(0xffffff),
            secondary_bg: rgba(0xfffdf8e8),
            secondary_hover: rgb(0xf4eee2),
            secondary_border: rgba(0x09204426),
            secondary_hover_border: rgba(0x09204440),
            link: rgb(0x8c6426),
            link_hover: rgb(0x6b4a16),
            link_muted: rgb(0x9a7846),
            link_hover_bg: rgba(0x8c642614),
            accent_icon: rgb(0x966b28),
            divider: rgba(0x0920441a),
            footer_bg: rgba(0xfaf6ee78),
            sep: rgba(0x8c642640),
        }
    }
}

fn compute_layout(width: f32, height: f32) -> Layout {
    let w = width.max(0.0);
    let h = height.max(0.0);

    if w >= 980.0 && h >= 600.0 {
        let wide = w >= 1160.0;
        return Layout {
            pad_x: 64.0,
            hero_gap: 20.0,
            show_orbit: true,
            orbit_side: 440.0,
            logo_side: 64.0,
            wordmark_size: 30.0,
            wordmark_gap: 14.0,
            title_size: if wide { 44.0 } else { 42.0 },
            title_line: if wide { 54.0 } else { 52.0 },
            title_mt: 24.0,
            lead_size: 14.5,
            lead_line: 23.0,
            lead_mt: 14.0,
            lead_max_w: 440.0,
            cta_mt: 26.0,
            button_h: 36.0,
            links_mt: 16.0,
            link_size: 12.5,
            show_footer: true,
            footer_py_top: 20.0,
            footer_py_bottom: 22.0,
            footer_gap: if wide { 24.0 } else { 18.0 },
            feature_icon: 16.0,
            feature_title: 13.0,
            feature_body: 12.0,
            feature_body_line: 18.0,
            qr_side: if wide { 76.0 } else { 64.0 },
            support_gap: if wide { 12.0 } else { 10.0 },
        };
    }

    let pad_x = if w >= 820.0 {
        32.0 + ((w - 820.0) / 160.0).clamp(0.0, 1.0) * 32.0
    } else if w >= 700.0 {
        32.0
    } else {
        20.0
    };
    let footer_reserve = 132.0;
    let avail_hero_h = (h - footer_reserve - 24.0).max(0.0);
    let col_w = ((w - pad_x * 2.0 - 20.0) / 2.0).max(0.0);

    if w >= 820.0 && h >= 500.0 && avail_hero_h >= 240.0 && col_w >= 260.0 {
        let orbit_side = avail_hero_h.min(col_w).clamp(240.0, 440.0);
        return Layout {
            pad_x,
            hero_gap: 20.0,
            show_orbit: true,
            orbit_side,
            logo_side: 52.0,
            wordmark_size: 26.0,
            wordmark_gap: 12.0,
            title_size: 34.0,
            title_line: 42.0,
            title_mt: 18.0,
            lead_size: 13.5,
            lead_line: 21.0,
            lead_mt: 10.0,
            lead_max_w: 420.0,
            cta_mt: 20.0,
            button_h: 36.0,
            links_mt: 14.0,
            link_size: 12.5,
            show_footer: true,
            footer_py_top: 16.0,
            footer_py_bottom: 18.0,
            footer_gap: 16.0,
            feature_icon: 15.0,
            feature_title: 12.5,
            feature_body: 11.5,
            feature_body_line: 17.0,
            qr_side: 58.0,
            support_gap: 10.0,
        };
    }

    let tight = h < 420.0;
    Layout {
        pad_x,
        hero_gap: 0.0,
        show_orbit: false,
        orbit_side: 0.0,
        logo_side: if tight { 36.0 } else { 44.0 },
        wordmark_size: if tight { 20.0 } else { 24.0 },
        wordmark_gap: 10.0,
        title_size: if tight { 26.0 } else { 30.0 },
        title_line: if tight { 32.0 } else { 36.0 },
        title_mt: if tight { 10.0 } else { 14.0 },
        lead_size: 13.0,
        lead_line: 19.0,
        lead_mt: if tight { 6.0 } else { 8.0 },
        lead_max_w: 620.0,
        cta_mt: if tight { 12.0 } else { 16.0 },
        button_h: 36.0,
        links_mt: if tight { 8.0 } else { 12.0 },
        link_size: 12.0,
        show_footer: h >= 360.0,
        footer_py_top: 12.0,
        footer_py_bottom: 14.0,
        footer_gap: 12.0,
        feature_icon: 14.0,
        feature_title: 12.0,
        feature_body: 11.0,
        feature_body_line: 15.0,
        qr_side: 48.0,
        support_gap: 8.0,
    }
}

pub(super) fn render(
    width: f32,
    height: f32,
    dark: bool,
    legacy: bool,
    paused: bool,
    cx: &Context<Desk>,
) -> Div {
    let layout = compute_layout(width, height);
    let p = palette(dark);
    let copy = hero_copy(dark, legacy, paused, layout, p, cx);

    let hero = div()
        .flex()
        .flex_1()
        .min_h_0()
        .w_full()
        .px(px(layout.pad_x))
        .items_center()
        .child(if layout.show_orbit {
            row()
                .w_full()
                .gap(px(layout.hero_gap))
                .items_center()
                .child(div().flex_1().min_w_0().child(copy))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(super::branding::orbit(layout.orbit_side, dark, paused, cx)),
                )
        } else {
            div().w_full().max_w(px(620.)).child(copy)
        });

    let third_desc = if legacy {
        "聊天、出图、画布，用的是同一个账号。"
    } else {
        "聊天、出图、画布、视频剪辑，用的是同一个账号。"
    };

    stack()
        .w_full()
        .h(px(height))
        .overflow_hidden()
        .child(hero)
        .when(layout.show_footer, |el| {
            el.child(
                div()
                    .flex_shrink_0()
                    .w_full()
                    .bg(p.footer_bg)
                    .border_t_1()
                    .border_color(p.divider)
                    .px(px(layout.pad_x))
                    .pt(px(layout.footer_py_top))
                    .pb(px(layout.footer_py_bottom))
                    .child(
                        div()
                            .flex()
                            .w_full()
                            .items_start()
                            .gap(px(layout.footer_gap))
                            .child(feature_col(
                                I::Zap,
                                "无需输入命令",
                                "一键完成安装，失败时自动还原。",
                                layout,
                                p,
                            ))
                            .child(feature_col(
                                I::KeyRound,
                                "一个账号就够",
                                "每个工具的密钥自动配好，额度共用。",
                                layout,
                                p,
                            ))
                            .child(feature_col(
                                I::Clapperboard,
                                "不止写代码",
                                third_desc,
                                layout,
                                p,
                            ))
                            .child(support_col(dark, layout, p, cx)),
                    ),
            )
        })
}

fn hero_copy(
    dark: bool,
    legacy: bool,
    paused: bool,
    layout: Layout,
    p: Palette,
    cx: &Context<Desk>,
) -> Div {
    let motion_label = if paused {
        "开启动画"
    } else {
        "减少动画"
    };

    stack()
        .w_full()
        .child(
            row()
                .gap(px(layout.wordmark_gap))
                .items_center()
                .child(super::branding::logo(layout.logo_side, dark))
                .child(super::branding::wordmark(layout.wordmark_size * 1.38, dark)),
        )
        .child(
            stack()
                .mt(px(layout.title_mt))
                .text_size(px(layout.title_size))
                .line_height(px(layout.title_line))
                .font_weight(FontWeight::BOLD)
                .text_color(p.ink)
                .child(div().whitespace_nowrap().child("安装即用的"))
                .child(div().whitespace_nowrap().child("AI 编程工具")),
        )
        .child(
            div()
                .mt(px(layout.lead_mt))
                .max_w(px(layout.lead_max_w))
                .text_size(px(layout.lead_size))
                .line_height(px(layout.lead_line))
                .text_color(p.body)
                .child("一个账号，畅用多款 AI 编程工具。运行环境、安装与密钥均自动配置，无需输入命令或修改配置文件。"),
        )
        .child(
            row()
                .mt(px(layout.cta_mt))
                .gap(px(12.))
                .child(
                    super::welcome_click("welcome-login", WelcomeAction::Login, cx)
                        .flex()
                        .items_center()
                        .justify_center()
                        .h(px(layout.button_h))
                        .min_w(px(96.))
                        .px(px(24.))
                        .rounded(px(8.))
                        .bg(p.primary_bg)
                        .text_size(px(14.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(p.primary_fg)
                        .whitespace_nowrap()
                        .cursor_pointer()
                        .hover(move |s| s.bg(p.primary_hover))
                        .child("登录"),
                )
                .when(!legacy, |el| {
                    el.child(
                        super::welcome_click("welcome-register", WelcomeAction::Register, cx)
                            .flex()
                            .items_center()
                            .justify_center()
                            .h(px(layout.button_h))
                            .min_w(px(116.))
                            .px(px(20.))
                            .rounded(px(8.))
                            .bg(p.secondary_bg)
                            .border_1()
                            .border_color(p.secondary_border)
                            .text_size(px(14.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(p.ink)
                            .whitespace_nowrap()
                            .cursor_pointer()
                            .hover(move |s| {
                                s.bg(p.secondary_hover)
                                    .border_color(p.secondary_hover_border)
                            })
                            .child("注册新账号"),
                    )
                }),
        )
        .child(
            div()
                .mt(px(layout.links_mt))
                .ml(px(-4.))
                .flex()
                .flex_wrap()
                .items_center()
                .gap_x(px(10.))
                .gap_y(px(4.))
                .child(text_link(
                    "welcome-steps",
                    "查看使用步骤",
                    WelcomeAction::Steps,
                    layout.link_size,
                    p,
                    cx,
                ))
                .child(text_link(
                    "welcome-terms",
                    "用户协议",
                    WelcomeAction::Terms,
                    layout.link_size,
                    p,
                    cx,
                ))
                .child(text_link(
                    "welcome-privacy",
                    "隐私政策",
                    WelcomeAction::Privacy,
                    layout.link_size,
                    p,
                    cx,
                ))
                .child(text_link(
                    "welcome-motion",
                    motion_label,
                    WelcomeAction::Motion,
                    layout.link_size,
                    p,
                    cx,
                ))
                .child(div().w(px(1.)).h(px(10.)).bg(p.sep).flex_shrink_0())
                .child(
                    text_link(
                        "welcome-preview",
                        "体验预览",
                        WelcomeAction::Preview,
                        layout.link_size,
                        p,
                        cx,
                    )
                    .text_color(p.link_muted),
                ),
        )
}

fn text_link(
    id: &'static str,
    label: &'static str,
    action: WelcomeAction,
    size: f32,
    p: Palette,
    cx: &Context<Desk>,
) -> Stateful<Div> {
    super::welcome_click(id, action, cx)
        .px(px(4.))
        .py(px(3.))
        .rounded(px(5.))
        .text_size(px(size))
        .line_height(px(size * 1.4))
        .text_color(p.link)
        .whitespace_nowrap()
        .cursor_pointer()
        .hover(move |s| s.text_color(p.link_hover).bg(p.link_hover_bg).underline())
        .child(label)
}

fn feature_col(
    icon: I,
    title: &'static str,
    desc: &'static str,
    layout: Layout,
    p: Palette,
) -> Div {
    div()
        .flex()
        .flex_1()
        .min_w_0()
        .items_start()
        .gap(px(10.))
        .child(
            div()
                .mt(px(2.))
                .flex_shrink_0()
                .child(glyph(icon, layout.feature_icon).text_color(p.accent_icon)),
        )
        .child(
            stack()
                .flex_1()
                .min_w_0()
                .gap(px(4.))
                .child(
                    div()
                        .text_size(px(layout.feature_title))
                        .line_height(px(layout.feature_title * 1.4))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(p.ink)
                        .child(title),
                )
                .child(
                    div()
                        .text_size(px(layout.feature_body))
                        .line_height(px(layout.feature_body_line))
                        .text_color(p.muted)
                        .child(desc),
                ),
        )
}

fn support_col(dark: bool, layout: Layout, p: Palette, cx: &Context<Desk>) -> Div {
    div()
        .flex()
        .flex_1()
        .min_w_0()
        .items_start()
        .gap(px(layout.support_gap))
        .child(
            div()
                .flex_shrink_0()
                .rounded(px(6.))
                .overflow_hidden()
                .child(super::branding::support_qr(layout.qr_side, dark)),
        )
        .child(
            stack()
                .flex_1()
                .min_w_0()
                .gap(px(3.))
                .child(
                    div()
                        .text_size(px(layout.feature_title))
                        .line_height(px(layout.feature_title * 1.4))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(p.ink)
                        .child("安装遇到问题？联系客服"),
                )
                .child(
                    div()
                        .text_size(px(layout.feature_body))
                        .line_height(px(layout.feature_body_line))
                        .text_color(p.muted)
                        .child("微信扫码咨询，安装、充值到账等问题均可联系。"),
                )
                .child(
                    div().mt(px(3.)).flex().child(
                        super::welcome_click("welcome-help", WelcomeAction::Support, cx)
                            .flex()
                            .items_center()
                            .gap(px(3.))
                            .ml(px(-6.))
                            .px(px(6.))
                            .h(px(22.))
                            .rounded(px(5.))
                            .text_size(px(layout.feature_body))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(p.link)
                            .whitespace_nowrap()
                            .cursor_pointer()
                            .hover(move |s| s.bg(p.link_hover_bg).text_color(p.link_hover))
                            .child("打开客服")
                            .child(
                                glyph(I::ArrowUpRight, 13.)
                                    .flex_shrink_0()
                                    .text_color(p.link),
                            ),
                    ),
                ),
        )
}

#[cfg(test)]
mod tests {
    use super::{Layout, compute_layout};

    fn approx(a: f32, b: f32) -> bool {
        (a - b).abs() < 0.01
    }

    fn estimated_copy_height(layout: Layout) -> f32 {
        layout.logo_side
            + layout.title_mt
            + layout.title_line * 2.0
            + layout.lead_mt
            + layout.lead_line * 2.0
            + layout.cta_mt
            + layout.button_h
            + layout.links_mt
            + layout.link_size * 1.4
            + 6.0
    }

    fn estimated_footer_height(layout: Layout) -> f32 {
        if !layout.show_footer {
            return 0.0;
        }
        let support_text_h =
            layout.feature_title * 1.4 * 2.0 + layout.feature_body_line * 3.0 + 28.0;
        layout.footer_py_top + layout.footer_py_bottom + support_text_h.max(layout.qr_side)
    }

    #[test]
    fn desktop_1024x720_aligns_original_metrics() {
        let layout = compute_layout(1024.0, 720.0);
        assert!(approx(layout.pad_x, 64.0));
        assert!(approx(layout.hero_gap, 20.0));
        assert!(layout.show_orbit);
        assert!(approx(layout.orbit_side, 440.0));
        assert!(approx(layout.logo_side, 64.0));
        assert!(approx(layout.button_h, 36.0));
        assert!(layout.show_footer);
        assert!(estimated_copy_height(layout) + estimated_footer_height(layout) < 720.0);
    }

    #[test]
    fn desktop_1280x860_aligns_original_metrics() {
        let layout = compute_layout(1280.0, 860.0);
        assert!(approx(layout.pad_x, 64.0));
        assert!(approx(layout.hero_gap, 20.0));
        assert!(layout.show_orbit);
        assert!(approx(layout.orbit_side, 440.0));
        assert!(approx(layout.button_h, 36.0));
        assert!(layout.show_footer);
        assert!(layout.qr_side > 64.0);
        assert!(layout.orbit_side + estimated_footer_height(layout) < 860.0);
    }

    #[test]
    fn medium_window_scales_orbit_proportionally() {
        let layout = compute_layout(900.0, 560.0);
        assert!(layout.show_orbit);
        assert!(layout.orbit_side >= 240.0 && layout.orbit_side < 440.0);
        assert!(approx(layout.button_h, 36.0));
        assert!(layout.show_footer);
        assert!(layout.orbit_side + estimated_footer_height(layout) <= 560.0);
    }

    #[test]
    fn compact_760x450_collapses_orbit_and_preserves_cta() {
        for height in [450.0, 412.0] {
            let layout = compute_layout(760.0, height);
            assert!(!layout.show_orbit);
            assert!(approx(layout.orbit_side, 0.0));
            assert!(approx(layout.button_h, 36.0));
            assert!(layout.show_footer);
            let total = estimated_copy_height(layout) + estimated_footer_height(layout);
            assert!(total <= height, "height {height}: total {total}");
        }
    }

    #[test]
    fn ultra_short_window_hides_footer_to_protect_cta() {
        let layout = compute_layout(760.0, 300.0);
        assert!(!layout.show_orbit);
        assert!(!layout.show_footer);
        assert!(approx(layout.button_h, 36.0));
        assert!(estimated_copy_height(layout) <= 300.0);
    }
}
