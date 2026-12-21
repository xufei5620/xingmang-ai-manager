use super::{composer::card, *};
use xingmang_account_service::video::Stage;
use xingmang_storage::video_library::VideoAsset;

// Adapt the AGY stage to available local metadata. A saved MP4 is not a
// decoded poster or a player, so the tiles only offer actual export.
const EXAMPLES: [(&str, &str); 3] = [
    ("窗台橘猫", "橘猫在窗台伸懒腰，镜头缓慢推近"),
    ("咖啡特写", "咖啡倒入杯中的慢动作特写"),
    ("海岸航拍", "海浪拍打礁石，航拍视角"),
];

pub(super) fn tile_width(width: f32, count: usize) -> f32 {
    // The stage card includes a 1 px border and 14 px padding on each side.
    if count > 1 && width >= 528. {
        (width - 42.) * 0.5
    } else {
        (width - 30.).max(1.)
    }
}

// Native buttons share a Copy handler for pointer and keyboard dispatch.
// Use the whole library key, never a list position or a shortened identifier.
fn clip_key(asset: &VideoAsset) -> Option<[u8; 43]> {
    asset.id.as_bytes().try_into().ok()
}

pub(super) fn details(asset: &VideoAsset) -> String {
    let mut parts = Vec::with_capacity(3);
    if let (Some(w), Some(h)) = (asset.width, asset.height)
        && w > 0
        && h > 0
    {
        parts.push(format!("{w} × {h}"));
    }
    if let Some(ms) = asset.duration_ms.filter(|&n| n > 0) {
        parts.push(if ms.is_multiple_of(1000) {
            format!("{} 秒", ms / 1000)
        } else if ms < 100 {
            "不到 0.1 秒".to_owned()
        } else {
            format!("{:.1} 秒", ms as f64 / 1000.)
        });
    }
    parts.push(match asset.bytes {
        0..=1023 => format!("{} B", asset.bytes),
        1024..1_048_576 => format!("{:.1} KiB", asset.bytes as f64 / 1024.),
        _ => format!("{:.1} MiB", asset.bytes as f64 / 1_048_576.),
    });
    parts.join(" · ")
}

impl Desk {
    pub(super) fn movie_status(&self, p: Palette) -> Div {
        let session = &self.movie;
        let (text, tint, icon) = if session.busy() || session.models_busy() {
            (session.status(), p.detail, I::Clock)
        } else if let Some(message) = session.notice.as_deref() {
            (message, p.warn, I::CircleAlert)
        } else if let Some(receipt) = session.receipt.as_deref() {
            (receipt, p.accent, I::CircleCheck)
        } else {
            (session.status(), p.muted, I::Info)
        };
        let mut status = row()
            .id("movie-status-msg")
            .role(Role::Status)
            .w_full()
            .min_w_0()
            .gap(px(7.))
            .child(glyph(icon, 15.).text_color(rgb(tint)))
            .child(
                p.note(text.to_owned())
                    .flex_1()
                    .min_w_0()
                    .text_color(rgb(tint)),
            );
        if session.can_stop()
            && let Some(Stage::Progress(percent)) = &session.stage
        {
            status = status.child(badge(format!("{percent}%"), p.accent));
        }
        let mut body = stack().w_full().min_w_0().gap(px(6.)).child(status);
        if !session.offline() && session.can_stop() && self.recovering_movie_request().is_none() {
            body = body.child(
                p.note("可以先去其他页面。停止只会结束本机等待，已受理的任务仍可能计费。")
                    .text_color(rgb(p.warn)),
            );
        }
        body
    }

    fn movie_recoveries(&self, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.movie;
        let mut body = card(p).child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .child("待核对的任务"),
        );
        if session.unconfirmed != 0 {
            body = body.child(
                p.note(format!(
                    "有 {} 次提交的结果尚未确认。请先核对用量账单，避免重复付费。",
                    session.unconfirmed
                ))
                .text_color(rgb(p.warn)),
            );
        }
        if !session.resumable.is_empty() {
            body = body.child(p.note("继续查询只会检查原任务并取回结果，不会另发一单。"));
        }
        let can_resume = session.can_resume();
        for (i, task) in session.resumable.iter().enumerate() {
            let attempt = task.created_at_ms();
            let request = &task.request;
            let mut label = stack()
                .min_w_0()
                .flex_1()
                .gap(px(3.))
                .child(div().truncate().child(request.model.clone()))
                .child(p.note(request.group.clone()).truncate());
            if let Some(text) = request.prompt.as_deref().filter(|s| !s.is_empty()) {
                label = label.child(p.note(text.to_owned()).truncate());
            }
            let mut line = row().min_w_0().w_full().gap(px(8.)).child(label);
            if can_resume {
                line = line.child(
                    self.movie_button(
                        p,
                        ("movie-resume", i),
                        format!("继续查询第 {} 个任务", i + 1),
                        move |s, w, c| {
                            if s.movie.can_resume()
                                && let Some(task) = s.movie.resumable.get(i)
                                && task.created_at_ms() == attempt
                            {
                                s.movie_action(
                                    Action::Resume(task.request.request_id.clone()),
                                    w,
                                    c,
                                );
                            }
                        },
                        cx,
                    )
                    .bg(rgb(p.soft))
                    .child(glyph(I::RefreshCw, 14.))
                    .child("继续查询"),
                );
            }
            body = body.child(line);
        }
        body
    }

    fn movie_empty(&self, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.movie;
        let mut empty = stack().w_full().gap(px(10.)).items_center().py(px(18.));
        if self.recovering_movie_request().is_none()
            && let Some((_, texture)) = &self.movie_panel.preview
        {
            empty = empty
                .child(
                    row()
                        .w_full()
                        .h(px(146.))
                        .justify_center()
                        .rounded(px(8.))
                        .bg(rgb(p.rail))
                        .overflow_hidden()
                        .child(
                            img(texture.clone())
                                .size_full()
                                .object_fit(ObjectFit::Contain),
                        ),
                )
                .child(p.note("开头图预览"));
        } else {
            empty = empty.child(branding::logo(42., !self.light)).child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(if session.busy() {
                        session.status()
                    } else {
                        "视频片段将在这里显示"
                    }),
            );
        }
        if session.busy()
            || !session.sources.is_empty()
            || composer::prompt_len(self.movie_panel.prompt.read(cx).value().as_str()) != 0
        {
            return empty;
        }
        let mut ideas = row().w_full().justify_center().flex_wrap().gap(px(6.));
        for (index, (label, prompt)) in EXAMPLES.into_iter().enumerate() {
            ideas = ideas.child(
                self.movie_button(
                    p,
                    ("movie-example", index),
                    format!("填入{label}示例"),
                    move |s, w, c| {
                        let field = &s.movie_panel.prompt;
                        if s.movie_ready()
                            && s.movie.sources.is_empty()
                            && composer::prompt_len(field.read(c).value().as_str()) == 0
                        {
                            field.update(c, |f, c| f.set_value(prompt, w, c));
                            s.save_movie_draft(w, c);
                            s.movie_panel.scroll.set_offset(Point::default());
                            s.focus_movie_prompt(w, c);
                            c.notify();
                        }
                    },
                    cx,
                )
                .bg(rgb(p.rail))
                .child(label),
            );
        }
        empty
            .child(p.note("选择示例只会填入描述，可以继续修改。"))
            .child(ideas)
    }

    pub(super) fn movie_results(&self, width: f32, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.movie;
        let mut pane = stack().gap(px(12.)).w(px(width)).min_w_0().flex_shrink_0();
        if !session.resumable.is_empty() || session.unconfirmed != 0 {
            pane = pane.child(self.movie_recoveries(p, cx));
        }
        let mut clips = card(p).child(
            row()
                .w_full()
                .gap(px(7.))
                .child(glyph(I::Clapperboard, 16.).text_color(rgb(p.accent)))
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(if session.offline() {
                            "练习片段"
                        } else {
                            "最近生成"
                        }),
                )
                .child(gap())
                .when(!session.assets.is_empty(), |r| {
                    r.child(p.note(format!("{} 段", session.assets.len())))
                }),
        );
        if session.offline() {
            clips = clips.child(p.note(
                "练习使用固定样片，画面和时长不随设置改变。描述和开头图不会发送给模型。退出应用后会清除临时样片。",
            ));
        }
        if session.assets.is_empty() {
            return pane.child(clips.child(self.movie_empty(p, cx)));
        }
        let tile = tile_width(width, session.assets.len());
        let mut tiles = row().items_start().w_full().gap(px(10.)).flex_wrap();
        let can_export = session.can_export();
        for (i, asset) in session.assets.iter().enumerate() {
            let title = if session.offline() {
                "示例片段".to_owned()
            } else {
                format!("视频 {:02}", i + 1)
            };
            let info = details(asset);
            let mut line = row()
                .w_full()
                .min_w_0()
                .flex_wrap()
                .gap(px(6.))
                .child(div().font_weight(FontWeight::SEMIBOLD).child(title.clone()))
                .child(gap());
            if can_export && let Some(key) = clip_key(asset) {
                line = line.child(
                    self.movie_button(
                        p,
                        ("movie-export", i),
                        format!("另存{title}为 MP4"),
                        move |s, w, c| {
                            if s.movie.can_export()
                                && let Some(asset) = s.movie.assets.get(i)
                                && clip_key(asset) == Some(key)
                            {
                                s.movie_action(Action::Export(asset.id.clone()), w, c);
                            }
                        },
                        cx,
                    )
                    .bg(rgb(p.rail))
                    .child(glyph(I::Download, 14.))
                    .child("另存视频"),
                );
            }
            tiles = tiles.child(
                stack()
                    .w(px(tile))
                    .min_w_0()
                    .gap(px(6.))
                    .rounded(px(9.))
                    .border_1()
                    .border_color(rgb(p.line))
                    .p(px(10.))
                    .child(line)
                    .child(
                        row()
                            .w_full()
                            .gap(px(6.))
                            .flex_wrap()
                            .child(badge("MP4", p.accent))
                            .child(p.note(info)),
                    ),
            );
        }
        pane.child(clips.child(tiles))
    }
}

#[cfg(test)]
#[test]
fn a_reordered_library_cannot_export_the_new_occupant_of_the_same_row() {
    let mut asset = VideoAsset {
        id: "a".repeat(43),
        bytes: 4096,
        width: None,
        height: None,
        duration_ms: None,
    };
    let original = clip_key(&asset).unwrap();
    asset.id.replace_range(42.., "b");
    assert_ne!(clip_key(&asset), Some(original));
    asset.id.pop();
    assert_eq!(clip_key(&asset), None);
}
