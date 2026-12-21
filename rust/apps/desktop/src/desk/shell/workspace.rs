use super::*;

impl Desk {
    fn viewport(&self, page: Page, width: f32, height: f32, cx: &Context<Self>) -> Stateful<Div> {
        if page == Page::Create && self.story_panel.is_open() {
            return self.story_page(width, height, cx);
        }
        if page == Page::Create && self.movie_panel.is_open() {
            return self.movie_page(width, height, cx);
        }
        if page == Page::Create && self.image_panel.is_open() {
            return self.images_page(width, height, cx);
        }
        if page == Page::Create && self.chat.is_open() {
            return self.chat_page(width, height, cx);
        }
        let available = (width - if width < 800. { 32. } else { 56. }).clamp(260., 1000.);
        let margin = ((width - available) * 0.5).max(0.);
        let p = Colors::new(self.light);
        let content = match page {
            Page::Home => self.home(available, height, cx),
            Page::Create if self.assets.is_open() => self.assets_view(available, cx),
            Page::Create => self.create(available, cx),
            Page::History => self.records(available, cx),
            Page::Remote => self.remote_page(available, cx),
            Page::Extensions => self.extensions_page(available, cx),
            Page::Inspect => self.inspect(available, cx),
            Page::Guide => self.guide(available, cx),
            Page::Help => self.help_page(available, cx),
            Page::Settings => self.settings_page(available, cx),
            Page::Manage => self.manage_page(available, cx),
            Page::Account => self.account_page(available, cx),
        };
        stack()
            .id(("desk-main", page as usize))
            .min_h_0()
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.scrolls[page as usize])
            .bg(rgb(p.bg))
            .text_color(rgb(p.text))
            .child(
                div()
                    .w_full()
                    .flex_shrink_0()
                    .px(px(margin))
                    .pt(px(if width < 800. { 18. } else { 28. }))
                    .pb(px(40.))
                    .child(content.w_full().flex_shrink_0()),
            )
    }

    fn notice_banner(&self, notice: &'static str, p: Colors, cx: &Context<Self>) -> Div {
        row()
            .min_h(px(32.))
            .px(px(16.))
            .gap(px(8.))
            .bg(rgb(p.side))
            .flex_shrink_0()
            .child(glyph(I::Info, 14.).text_color(rgb(p.accent)))
            .child(
                div()
                    .flex_1()
                    .text_size(px(12.))
                    .text_color(rgb(p.text))
                    .child(notice),
            )
            .child(
                p.quiet(bare_action(
                    "clear-notice",
                    |s, _, c| {
                        s.notice = None;
                        c.notify();
                    },
                    cx,
                ))
                .size(px(26.))
                .justify_center()
                .aria_label("关闭提示")
                .child(glyph(I::Close, 16.)),
            )
    }

    pub(in crate::desk) fn window_content(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        #[cfg(feature = "ui-tests")]
        checks::begin_frame();
        let width = f32::from(w.viewport_size().width);
        let height = f32::from(w.viewport_size().height);
        let p = Colors::new(self.light);
        if self.entry == Entry::Auth
            && self.account.page == account::Screen::Profile
            && self.account.profile().is_some()
        {
            self.entry = Entry::Workspace;
            self.nav = Navigation::default();
            w.focus(&self.focus, cx);
        }
        let base = row()
            .size_full()
            .relative()
            .overflow_hidden()
            .bg(rgb(p.bg))
            .font_family(FONT)
            .text_size(px(14.))
            .text_color(rgb(p.text))
            .track_focus(&self.focus)
            .capture_key_down(cx.listener(Self::key));
        if self.entry == Entry::Welcome {
            return base
                .child(welcome::render(
                    width,
                    height,
                    !self.light,
                    cfg!(feature = "legacy-account"),
                    self.paused,
                    cx,
                ))
                .child(
                    div()
                        .absolute()
                        .top(px(7.))
                        .right(px(if cfg!(windows) && width > 850. {
                            158.
                        } else {
                            16.
                        }))
                        .child(self.appearance_button(p, cx)),
                );
        }
        if self.entry == Entry::Auth {
            let top = if height >= 710. {
                (height * 0.122).min(112.)
            } else {
                16.
            };
            return base.child(
                stack()
                    .id("account-entry")
                    .size_full()
                    .min_h_0()
                    .bg(rgb(if self.light { 0xdedfe0 } else { NIGHT }))
                    .overflow_y_scroll()
                    .when_some(self.notice, |d, n| d.child(self.notice_banner(n, p, cx)))
                    .child(
                        div()
                            .w_full()
                            .flex_shrink_0()
                            .px(px(16.))
                            .pt(px(top))
                            .pb(px(36.))
                            .child(self.account_page((width - 32.).max(260.), cx).w_full()),
                    ),
            );
        }
        if self.announcements.open() {
            return base.child(self.announcement_overlay(width, height, cx));
        }
        let narrow = width < COMPACT_AT;
        let slim = narrow || self.compact_sidebar;
        if !narrow {
            self.drawer = false;
        }
        let body_width = width - if slim { STRIP } else { RAIL_WIDTH };
        let page = self.nav.page();
        let body = stack()
            .flex_1()
            .min_w_0()
            .h_full()
            .child(self.bar(body_width, p, cx))
            .when_some(self.announcement_bar(body_width, cx), |d, b| d.child(b))
            .when_some(self.notice, |d, n| d.child(self.notice_banner(n, p, cx)))
            .child(self.viewport(page, body_width, height, cx))
            .child(self.footer(body_width, p, cx));
        let mut root = base.child(self.rail(slim, p, cx)).child(body);
        if self.drawer {
            root = root.child(
                div()
                    .absolute()
                    .inset_0()
                    .occlude()
                    .flex()
                    .bg(rgba(0x02070f65))
                    .child(self.rail(false, p, cx))
                    .child(gap().h_full().on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|s, _, w, c| {
                            s.drawer = false;
                            w.focus(&s.focus, c);
                            c.notify()
                        }),
                    )),
            );
        }
        if self.command.active.is_some() {
            root = root.child(self.palette(height, cx));
        }
        root
    }
}
