use super::*;

#[derive(Clone, Copy)]
enum Choice {
    Route(Preference),
    Download(Order),
}

impl Choice {
    fn label(self) -> &'static str {
        match self {
            Self::Route(Preference::Auto) => "自动（推荐）",
            Self::Route(Preference::Fixed(Line::Primary)) => "只用线路1",
            Self::Route(Preference::Fixed(Line::Direct)) => "只用线路2",
            Self::Download(order) => order.label(),
        }
    }

    fn selected(self, prefs: Network) -> bool {
        match self {
            Self::Route(value) => prefs.relay == value,
            Self::Download(value) => prefs.order == value,
        }
    }

    fn apply(self, desk: &mut Desk, w: &mut Window, cx: &mut Context<Desk>) {
        if desk.nav.page() != Page::Settings {
            return;
        }
        match self {
            Self::Route(value) => desk.set_relay_preference(value, w, cx),
            Self::Download(order) => {
                desk.set_download_order(order, w, cx);
            }
        }
    }
}

fn active_label(route: Route) -> &'static str {
    match route.preference {
        Preference::Auto => match route.line {
            Line::Primary => "自动，优先线路1",
            Line::Direct => "自动，优先线路2",
        },
        fixed => Choice::Route(fixed).label(),
    }
}

fn notice(pending: bool, saving: bool, persistent: bool) -> Option<&'static str> {
    match (pending, saving, persistent) {
        (true, true, _) => Some("正在保存，当前线路暂未更改。"),
        (false, true, _) => Some("正在保存网络设置…"),
        (true, false, true) => Some("新线路待应用。请重新打开星芒，或退出账号后再选一次。"),
        (true, false, false) => {
            Some("新线路未保存，也未应用。请在退出账号并完成工具操作后再选一次。")
        }
        (false, false, false) => Some("此设置仅在本次运行中生效。"),
        (false, false, true) => None,
    }
}

impl Desk {
    pub(in crate::desk::settings) fn network_control(
        &self,
        cell: Div,
        entry: Entry,
        width: f32,
        cx: &Context<Self>,
    ) -> Div {
        let colors = Colors(self.light);
        let prefs = self.settings.network;
        let active = self.settings.active_route;
        let relay = entry == Entry::Routes;
        let (id, options) = if relay {
            (
                "settings-route",
                [
                    Choice::Route(Preference::Auto),
                    Choice::Route(Preference::Fixed(Line::Primary)),
                    Choice::Route(Preference::Fixed(Line::Direct)),
                ],
            )
        } else {
            (
                "settings-download",
                [
                    Choice::Download(Order::Auto),
                    Choice::Download(Order::MirrorFirst),
                    Choice::Download(Order::OfficialFirst),
                ],
            )
        };
        let vertical = width < 354.;
        let choices = row()
            .w_full()
            .max_w(px(448.))
            .gap(px(6.))
            .when(vertical, |d| d.flex_col())
            .children(options.into_iter().enumerate().map(|(i, option)| {
                let selected = option.selected(prefs);
                let name = option.label();
                let selection = if selected { "，已选择" } else { "" };
                colors
                    .interactive(interactive(
                        (id, i),
                        move |s, w, c| option.apply(s, w, c),
                        cx,
                    ))
                    .aria_label(format!("{}，{name}{selection}", entry.label()))
                    .min_w_0()
                    .when(vertical, |d| d.w_full())
                    .when(!vertical, |d| d.flex_1())
                    .justify_center()
                    .gap(px(4.))
                    .h(px(34.))
                    .border_1()
                    .border_color(rgb(if selected {
                        colors.accent()
                    } else {
                        colors.line()
                    }))
                    .when(selected, |d| {
                        d.bg(rgb(colors.soft()))
                            .text_color(rgb(colors.gold()))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(glyph(I::Check, 14.))
                    })
                    .child(name)
            }));
        let mut view = cell.gap(px(9.)).child(label(entry.label())).child(choices);
        if relay {
            let title = if self.account.connected() {
                "当前设置"
            } else {
                "离线预览"
            };
            view = view
                .child(colors.note(format!("{title} · {}", active_label(active))))
                .child(colors.note(
                    "已写入的工具配置保持不变。如需更换线路，请在「安装与配置」中逐项确认。",
                ));
        } else {
            view = view.child(
                colors.note("支持多种来源的命令行工具和桌面应用会从下次下载开始按所选顺序尝试。"),
            );
        }
        let edits = self.settings.network_edits;
        let pending = relay && active.restart_required(prefs.relay);
        if (pending || if relay { edits.relay } else { edits.order })
            && let Some(message) = notice(
                pending,
                self.local.saving_network(),
                self.local.network_persistent(),
            )
        {
            view = view.child(colors.note(message).text_color(rgb(colors.gold())));
        }
        if relay {
            view = view.child(row().child(colors.button(
                go(
                    ("settings-open", entry as usize),
                    Target::Page(Page::Manage),
                    cx,
                ),
                "查看配置",
                I::ArrowUpRight,
            )));
        }
        view
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_choices_never_claim_that_a_live_client_changed() {
        assert!(notice(true, true, true).unwrap().contains("正在保存"));
        assert!(notice(true, false, true).unwrap().contains("重新打开"));
        assert!(notice(true, false, false).unwrap().contains("未保存"));
        assert!(!notice(true, false, false).unwrap().contains("重新打开"));
        assert!(notice(false, false, false).unwrap().contains("本次运行"));
        assert_eq!(notice(false, false, true), None);
    }

    #[test]
    fn labels_track_the_active_preference_independently_of_the_selection() {
        let active = Network::default().route(Realm::Xingmang);
        let pending = Network {
            relay: Preference::Fixed(Line::Primary),
            ..Network::default()
        };
        assert_eq!(active_label(active), "自动，优先线路2");
        assert!(Choice::Route(Preference::Fixed(Line::Primary)).selected(pending));
        assert!(!Choice::Route(Preference::Auto).selected(pending));
        assert_eq!(active_label(pending.route(Realm::Xingmang)), "只用线路1");
        assert_eq!(
            active_label(Network::default().route(Realm::Legacy)),
            "自动，优先线路1"
        );
    }
}
