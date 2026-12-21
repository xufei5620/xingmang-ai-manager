use super::composer::{Layout, card};
use super::*;

fn stage_hint(stage: Stage, offline: bool) -> &'static str {
    if offline {
        return "仅在本机演示流程，不会把描述或参考图发送给模型。";
    }
    match stage {
        Stage::Queued => "仍在排队，请勿重复提交。",
        Stage::Preparing => "正在检查账号、模型和作品库是否可用。",
        Stage::Submitting | Stage::Processing => {
            "可以先去其他页面。已发出的请求即使停止等待也可能计费。"
        }
        Stage::Downloading => "正在接收图片，无需重新生成。",
        Stage::Saving => "正在写入原账号的作品库，请稍候。",
    }
}

fn stop_valid(session: &Session, id: &str) -> bool {
    session.stage.is_some() && session.can_stop() && session.request.request_id == id
}

impl Desk {
    pub(super) fn image_progress(&self, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.images;
        let mut banner = stack().w_full().min_w_0().gap(px(8.));
        let failed = session.notice.is_some();
        let retry_save = session.can_retry_save();
        let retry_download = session.can_retry_download();
        let attention = failed || retry_save || retry_download;
        let color = if retry_save {
            p.bad
        } else if attention {
            p.warn
        } else {
            p.detail
        };
        let label = if attention {
            I::CircleAlert
        } else if session.busy() || session.models_busy() {
            I::Clock
        } else if session.receipt.is_some() {
            I::CircleCheck
        } else {
            I::Info
        };
        let text = session
            .notice
            .as_deref()
            .or(session.receipt.as_deref())
            .unwrap_or_else(|| session.status());
        banner = banner.child(
            row()
                .w_full()
                .min_w_0()
                .gap(px(7.))
                .child(glyph(label, 15.).text_color(rgb(color)))
                .child(
                    p.note(text.to_owned())
                        .flex_1()
                        .min_w_0()
                        .text_color(rgb(color)),
                ),
        );
        if let Some(stage) = session.stage {
            banner = banner.child(p.note(stage_hint(stage, session.offline())));
        }
        if retry_save {
            banner = banner.child(
                stack().gap(px(6.)).p(px(12.)).rounded(px(10.)).bg(rgb(p.error_bg))
                    .child(div().font_weight(FontWeight::SEMIBOLD).text_color(rgb(p.bad))
                        .child("图片尚未保存"))
                    .child(p.note("图片暂时只在内存中。请释放磁盘空间后补存到原账号，关闭程序可能丢失图片。补存不会重新计费。")
                        .text_color(rgb(p.detail)))
                    .child(row().child(self.image_button(p.primary(), "images-retry-save", "补存图片", |s,w,c| {
                        if s.images.can_retry_save() {
                            s.image_action(Action::RetrySave, w, c);
                        }
                    }, cx).child(glyph(I::Save, 14.)).child("补存图片")))
            );
        }
        if retry_download {
            let postponed = session.download_postponed();
            let mut buttons = row().w_full().flex_wrap().gap(px(6.)).child(
                self.image_button(
                    p.primary(),
                    "images-redownload",
                    "重新下载，不重新计费",
                    |s, w, c| {
                        if s.images.can_retry_download() {
                            s.image_action(Action::RetryDownload, w, c);
                        }
                    },
                    cx,
                )
                .child(glyph(I::CloudDownload, 15.))
                .child("重新下载"),
            );
            if !postponed {
                buttons = buttons.child(
                    self.image_button(
                        p,
                        "images-postpone",
                        "稍后下载",
                        |s, w, c| {
                            if s.images.can_retry_download() && !s.images.download_postponed() {
                                s.image_action(Action::PostponeDownload, w, c);
                            }
                        },
                        cx,
                    )
                    .child("稍后下载"),
                );
            }
            banner = banner.child(
                stack().w_full().gap(px(7.)).p(px(12.)).rounded(px(10.)).bg(rgb(p.soft))
                    .child(div().font_weight(FontWeight::SEMIBOLD).text_color(rgb(p.accent))
                        .child(if postponed { "仍有图片待下载" } else { "图片已生成，下载未完成" }))
                    .child(p.note("重新下载不会再次生成或计费。下载记录最多保留 24 小时，退出登录后失效。下载成功后会在这里显示该次结果。")
                        .text_color(rgb(p.detail)))
                    .child(buttons)
            );
        }
        banner
    }

    fn image_acknowledge(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(Sheet::Stop { acknowledged, .. } | Sheet::Repeat { acknowledged }) =
            &mut self.image_panel.sheet
        {
            *acknowledged = !*acknowledged;
            cx.notify();
        }
    }

    fn image_confirm_stop(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(Sheet::Stop {
            id,
            acknowledged: true,
        }) = &self.image_panel.sheet
            && stop_valid(&self.images, id)
        {
            self.image_action(Action::Stop, w, cx);
        }
        self.close_image_sheet(w, cx);
    }

    fn image_confirmation(&self, stop: bool, ack: bool, p: Palette, cx: &Context<Self>) -> Div {
        let offline = self.images.offline();
        let text = match (stop, offline) {
            (true, true) => "停止后将不再显示这次练习的结果。练习不会扣费。",
            (true, false) => {
                "停止等待后，已提交的请求仍可能继续生成并计费，已扣费用不会自动退回。收到的图片将尝试存入原账号的作品库。"
            }
            (false, true) => "你刚用相同的描述和设置练习过。继续将重新绘制示例图，不会扣费。",
            (false, false) => {
                "上次请求可能仍在处理。请先查看作品库。重新生成会提交一次新的付费请求。"
            }
        };
        let confirm = if stop { "停止等待" } else { "重新生成" };
        let label = if offline {
            "我已了解"
        } else if stop {
            "我已了解仍可能计费"
        } else {
            "我已了解将再次计费"
        };
        let checkbox = self
            .image_button(p, "images-ack", label, Self::image_acknowledge, cx)
            .aria_selected(ack)
            .child(
                row()
                    .w(px(16.))
                    .h(px(16.))
                    .justify_center()
                    .border_1()
                    .rounded(px(4.))
                    .border_color(rgb(if ack { p.accent } else { p.border }))
                    .when(ack, |r| {
                        r.bg(rgb(p.soft))
                            .child(glyph(I::Check, 13.).text_color(rgb(p.accent)))
                    }),
            )
            .child(label);
        let mut actions = row().w_full().flex_wrap().justify_end().gap(px(8.)).child(
            self.image_button(p, "images-cancel", "取消", Self::close_image_sheet, cx)
                .child("取消"),
        );
        if ack {
            let button = if stop {
                self.image_button(
                    p.danger(),
                    "images-confirm-stop",
                    confirm,
                    Self::image_confirm_stop,
                    cx,
                )
            } else {
                self.image_button(
                    p.primary(),
                    "images-confirm-repeat",
                    confirm,
                    Self::generate_image,
                    cx,
                )
            };
            actions = actions.child(button.child(confirm));
        } else {
            actions = actions.child(
                row()
                    .rounded(px(8.))
                    .h(px(30.))
                    .px(px(13.))
                    .bg(rgb(p.hover))
                    .child(p.note(confirm)),
            );
        }
        stack()
            .gap(px(12.))
            .child(div().text_size(px(14.)).line_height(px(23.)).child(text))
            .child(row().child(checkbox))
            .child(actions)
    }

    pub(super) fn image_sheet(
        &self,
        sheet: &Sheet,
        layout: Layout,
        height: f32,
        p: Palette,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let (title, width, content) = match sheet {
            Sheet::Models => ("选择图片模型", 560., self.model_sheet(p, cx)),
            Sheet::Preview { source, id } => (
                if *source {
                    "参考图"
                } else {
                    "生成的图片"
                },
                900.,
                self.preview_sheet(*source, id, height, p, cx),
            ),
            Sheet::Stop { id, acknowledged } if stop_valid(&self.images, id) => (
                "停止等待图片生成？",
                480.,
                self.image_confirmation(true, *acknowledged, p, cx),
            ),
            Sheet::Stop { .. } => ("任务状态已更新", 480., self.image_progress(p, cx)),
            Sheet::Repeat { acknowledged } => (
                "重新生成图片？",
                480.,
                self.image_confirmation(false, *acknowledged, p, cx),
            ),
        };
        // Keep dismissal visible even when a long catalogue is scrolled.
        let width = layout.content.min(width);
        let top = row()
            .w(px(width))
            .flex_shrink_0()
            .py(px(12.))
            .gap(px(8.))
            .child(heading(title).flex_1().min_w_0())
            .child(
                self.image_button(
                    p,
                    "images-close",
                    "关闭并返回图片创作",
                    Self::close_image_sheet,
                    cx,
                )
                .child(glyph(I::X, 16.))
                .child("关闭"),
            );
        stack()
            .id("images-sheet")
            .w_full()
            .flex_1()
            .min_h_0()
            .items_center()
            .child(top)
            .child(
                stack()
                    .id("images-sheet-list")
                    .w_full()
                    .min_h_0()
                    .flex_1()
                    .items_center()
                    .overflow_y_scroll()
                    .track_scroll(&self.image_panel.list)
                    .child(card(p).w(px(width)).mb(px(18.)).child(content)),
            )
    }
}
