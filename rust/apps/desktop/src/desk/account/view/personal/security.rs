use super::*;

impl View<'_, '_> {
    pub(super) fn security(&self) -> Div {
        let style = self.style;
        let a = &self.desk.account;
        let password_detail = if a.realm == Realm::Legacy {
            "修改后请用新密码重新登录。"
        } else {
            "修改后，本机以外的设备需要重新登录。"
        };
        let sign_in = self
            .card()
            .child(style.title("登录安全"))
            .child(
                row()
                    .gap(px(14.))
                    .child(glyph(I::Lock, 17.).text_color(rgb(style.muted)))
                    .child(
                        stack()
                            .flex_1()
                            .min_w_0()
                            .gap(px(4.))
                            .child(style.title("账号密码"))
                            .child(style.note(password_detail)),
                    )
                    .child(self.button(
                        "personal-password",
                        Action::Password,
                        I::KeyRound,
                        "修改密码",
                        false,
                    )),
            )
            .child(style.divider())
            .child(
                stack()
                    .gap(px(4.))
                    .child(style.title("记住密码"))
                    .child(style.note(if a.online {
                        "登录仅本次运行有效。本机不保存账号密码。"
                    } else {
                        "离线练习仅使用示例资料，不会读取或保存真实密码。"
                    })),
            );
        let devices = if a.realm == Realm::Legacy {
            self.card()
                .child(style.title("登录设备"))
                .child(style.note("历史账号暂不支持设备管理。"))
        } else {
            self.devices()
        };
        stack().gap(px(12.)).w_full().child(sign_in).child(devices)
    }

    fn devices(&self) -> Div {
        let style = self.style;
        let a = &self.desk.account;
        let rows = match &self.state.devices {
            Devices::Ready(list) => list.as_slice(),
            _ => &[],
        };
        let refresh = if rows.is_empty() {
            "重新加载"
        } else {
            "刷新"
        };
        let title = row()
            .gap(px(10.))
            .flex_wrap()
            .child(style.title("登录设备"))
            .child(gap())
            .child(self.button(
                "personal-refresh",
                Action::RefreshDevices,
                I::RefreshCw,
                refresh,
                false,
            ));
        let mut card = self.card().child(title);
        if let Devices::Failed(reason) = &self.state.devices {
            return card.child(style.note(reason.message()).text_color(rgb(style.warn)));
        }
        if rows.is_empty() {
            return card.child(style.note("暂未读取到登录设备，请重新加载。"));
        }
        let generation = a.generation;
        for (index, device) in rows.iter().enumerate() {
            let activity = device.activity();
            let details = stack()
                .when(!self.compact, |d| d.flex_1())
                .when(self.compact, |d| d.w_full())
                .min_w_0()
                .gap(px(3.))
                .child(style.title(device.kind.clone()).truncate())
                .when(!activity.is_empty(), |d| d.child(style.note(activity)));
            let item = row()
                .gap(px(10.))
                .w_full()
                .when(self.compact, |d| d.flex_col().items_start())
                .child(details);
            let item = if device.current {
                item.child(badge("当前设备", style.ok))
            } else {
                let selected = Choice {
                    generation,
                    index: Some(index),
                };
                item.child(
                    self.button(
                        ("personal-revoke", index),
                        Action::Remove(selected),
                        I::LogOut,
                        "下线此设备",
                        false,
                    )
                    .text_color(rgb(style.bad)),
                )
            };
            card = card.child(style.divider()).child(item);
        }
        if rows.iter().any(|d| !d.current) {
            let others = Choice {
                generation,
                index: None,
            };
            card = card.child(style.divider()).child(
                row().justify_end().child(
                    self.button(
                        "personal-others",
                        Action::Remove(others),
                        I::LogOut,
                        "下线所有其他设备",
                        false,
                    )
                    .text_color(rgb(style.bad)),
                ),
            );
        }
        card
    }
}
