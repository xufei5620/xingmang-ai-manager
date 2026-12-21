//! Exercised at both --desk window sizes. Never attach a host file, read the
//! clipboard, launch a player or send an authenticated request from this path.
use crate::desk::{
    checks::{Report, hit, key},
    *,
};
use crate::probe::draw;
use std::{io::Error, time::Duration};
use xingmang_account_core::video::Aspect;

const SAMPLE: &str = "镜头缓慢靠近灯塔，白帆从右侧驶入画面 🌙";

async fn wait_for_practice(
    desk: &Entity<Desk>,
    ready: impl Fn(&super::Session) -> bool,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    for _ in 0..250 {
        if cx.update(|c| {
            let s = &desk.read(c).movie;
            s.offline() && !s.busy() && ready(s)
        }) {
            return Ok(());
        }
        cx.background_executor()
            .timer(Duration::from_millis(40))
            .await;
    }
    Err(Error::other("offline movie exercise did not settle").into())
}

pub(in crate::desk) async fn exercise(
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            desk.read(c).account.profile().is_none() && !w.is_visible(),
            "movie exercise requires a hidden window without an account",
        )?;
        desk.update(c, |s, c| s.visit(Page::Create, w, c));
        hit("create-movie", w, c)?;
        let s = desk.read(c);
        report.test(
            s.movie_panel.is_open()
                && s.movie.offline()
                && s.movie.assets.is_empty()
                && !s.movie.can_generate()
                && !s.movie.can_export(),
            "single-clip creation opens empty and offline with no external action",
        )?;
        report.capture("movie-start", w, c)?;
        hit(("movie-seconds", 3usize), w, c)?;
        report.test(
            desk.read(c).movie.request.params.seconds == 3,
            "Grok offers a short clip",
        )?;
        hit("movie-model", w, c)?;
        report.capture("movie-models", w, c)?;
        hit(("movie-model-choice", 2usize), w, c)?;
        let s = &desk.read(c).movie;
        report.test(
            s.request.model == "minimax-h3-base" && s.request.params.seconds == 5,
            "switching video model clamps duration to a supported option",
        )?;
        hit(("movie-aspect", 1usize), w, c)?;
        hit(("movie-seconds", 8usize), w, c)?;
        let input = desk.read(c).movie_panel.prompt.clone();
        input.update(c, |field, c| field.replace_all(SAMPLE, w, c));
        draw(w, c);
        Ok(())
    })??;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let s = &desk.read(c).movie;
        report.test(
            s.request.prompt == SAMPLE
                && s.request.params.seconds == 8
                && s.aspect == Aspect::Portrait
                && s.can_generate(),
            "the video editor keeps the full draft and selected options",
        )?;
        hit("movie-attach", w, c)?;
        Ok(())
    })??;
    wait_for_practice(desk, |s| s.sources.len() == 1, cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            desk.read(c).movie.request.image_asset_ids.len() == 1,
            "only one synthetic first frame is attached",
        )?;
        hit("movie-frame", w, c)?;
        report.capture("movie-frame", w, c)?;
        key("escape", w, c);
        hit("movie-remove", w, c)?;
        report.test(
            desk.read(c).movie.request.image_asset_ids.is_empty(),
            "removing the first frame restores text-only mode",
        )?;
        hit("movie-submit", w, c)?;
        report.capture("movie-review", w, c)?;
        hit("movie-cancel", w, c)?;
        report.test(
            !desk.read(c).movie.busy(),
            "dismissing the quote starts no job",
        )?;
        hit("movie-submit", w, c)?;
        hit("movie-confirm", w, c)?;
        report.test(
            desk.read(c).movie.can_stop(),
            "the local clip can be stopped",
        )?;
        hit("movie-stop", w, c)?;
        let s = &desk.read(c).movie;
        report.test(
            !s.busy() && s.assets.is_empty(),
            "stopping local preparation creates no result",
        )?;
        hit("movie-submit", w, c)?;
        hit("movie-confirm", w, c)?;
        Ok(())
    })??;
    wait_for_practice(desk, |s| !s.assets.is_empty(), cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let s = &desk.read(c).movie;
        report.test(
            s.receipt.is_some()
                && s.assets.len() == 1
                && s.assets[0].bytes > 0
                && !s.can_export()
                && s.resumable.is_empty(),
            "only the completed fixed sample survives with no live export or task lookup",
        )?;
        report.capture("movie-result", w, c)?;
        // The result follows the editor in compact layouts. Capture it after
        // scrolling the actual content area, without moving global focus.
        let viewport = w.viewport_size();
        if viewport.width < px(900.) {
            w.dispatch_event(
                PlatformInput::Scroll(ScrollEvent {
                    position: point(viewport.width * 0.5, viewport.height - px(72.)),
                    delta: ScrollDelta::Pixels(point(px(0.), px(-520.))),
                    ..Default::default()
                }),
                c,
            );
            report.capture("movie-compact-result", w, c)?;
        }
        let original = desk.read(c).light;
        desk.update(c, |s, c| {
            s.light = !original;
            c.notify();
        });
        report.capture("movie-opposite-theme", w, c)?;
        desk.update(c, |s, c| {
            s.light = original;
            c.notify();
        });
        hit("movie-back", w, c)?;
        report.test(
            !desk.read(c).movie_panel.is_open() && desk.read(c).nav.page() == Page::Create,
            "returning from a clip restores creation",
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use xingmang_account_core::video::CHAT_PROMPT_LIMIT;

    fn mount(
        cx: &mut TestAppContext,
        width: f32,
        height: f32,
    ) -> (Entity<Desk>, VisualTestContext) {
        cx.update(gpui_kit::init);
        let mut desk = None;
        let window = cx.open_window(size(px(width), px(height)), |w, c| {
            let view = c.new(|c| {
                let mut s = Desk::new(w, c);
                s.entry = Entry::Workspace;
                s.nav.visit(Page::Create);
                s
            });
            desk = Some(view.clone());
            gpui_kit::base::Root::new(view, w, c)
        });
        let mut view = VisualTestContext::from_window(window.into(), cx);
        view.update(|w, c| {
            w.activate_window();
            draw(w, c);
            hit("create-movie", w, c).unwrap();
        });
        view.run_until_parked();
        (desk.unwrap(), view)
    }

    fn press(view: &mut VisualTestContext, id: impl Into<ElementId>) {
        view.update(|w, c| hit(id, w, c).unwrap());
        view.run_until_parked();
    }

    #[gpui::test]
    fn narrow_movie_editor_searches_with_keys_and_preserves_the_full_draft(
        cx: &mut TestAppContext,
    ) {
        let (desk, mut view) = mount(cx, 760., 490.);
        view.simulate_input(SAMPLE);
        view.simulate_keystrokes("shift-enter");
        view.update(|_, c| {
            let session = &desk.read(c).movie;
            assert!(session.offline() && !session.busy());
            assert_eq!(session.request.prompt, format!("{SAMPLE}\n"));
        });
        press(&mut view, ("movie-seconds", 3usize));
        press(&mut view, "movie-model");
        view.simulate_input("MiniMax");
        view.simulate_keystrokes("down enter");
        view.update(|_, c| {
            let session = &desk.read(c).movie;
            assert_eq!(session.request.model, "minimax-h3-fast");
            assert_eq!(session.request.params.seconds, 5);
        });
        view.simulate_keystrokes("enter");
        press(&mut view, "movie-cancel");
        press(&mut view, "movie-back");
        press(&mut view, "create-movie");
        let long = format!("{}尾", "🌙".repeat(CHAT_PROMPT_LIMIT / 2));
        view.update(|w, c| {
            let s = desk.read(c);
            assert_eq!(s.movie.request.prompt, format!("{SAMPLE}\n"));
            assert!(!s.movie.busy());
            s.movie_panel
                .prompt
                .clone()
                .update(c, |f, c| f.replace_all(long.clone(), w, c));
        });
        view.run_until_parked();
        view.simulate_keystrokes("enter");
        view.update(|_, c| {
            let s = desk.read(c);
            assert!(!s.movie.busy() && !s.movie.can_generate());
            assert_eq!(s.movie.request.prompt, long);
        });
        press(&mut view, "movie-back");
    }

    #[gpui::test]
    fn movie_frame_and_quote_follow_the_current_draft_across_navigation(cx: &mut TestAppContext) {
        let (desk, mut view) = mount(cx, 1280., 800.);
        press(&mut view, ("movie-example", 0usize));
        let draft = view.update(|_, c| desk.read(c).movie.request.prompt.clone());
        assert!(!draft.is_empty());
        press(&mut view, "movie-attach");
        view.update(|_, c| {
            let s = &desk.read(c).movie;
            assert_eq!(s.sources.len(), 1);
            assert_eq!(s.request.image_asset_ids, [s.sources[0].id.clone()]);
        });
        press(&mut view, "movie-frame");
        view.simulate_keystrokes("escape");
        press(&mut view, "movie-submit");
        // A late model/history refresh invalidates the already displayed
        // quote. An old click may never start a new request in this state.
        view.update(|_, c| {
            desk.update(c, |s, c| {
                s.movie.history_ticket = Arc::new(());
                c.notify();
            })
        });
        view.run_until_parked();
        view.update(|w, c| assert!(hit("movie-confirm", w, c).is_err()));
        press(&mut view, "movie-cancel");
        press(&mut view, "movie-back");
        press(&mut view, "create-movie");
        press(&mut view, "movie-frame");
        view.simulate_keystrokes("escape");
        press(&mut view, "movie-remove");
        view.update(|_, c| {
            let s = &desk.read(c).movie;
            assert_eq!(s.request.prompt, draft);
            assert!(!s.busy() && s.assets.is_empty());
            assert!(s.request.image_asset_ids.is_empty() && s.sources.is_empty());
        });
    }

    #[gpui::test]
    fn wide_movie_editor_separates_a_stopped_attempt_from_the_completed_sample(
        cx: &mut TestAppContext,
    ) {
        let (desk, mut view) = mount(cx, 1280., 800.);
        view.simulate_input(SAMPLE);
        press(&mut view, ("movie-aspect", 2usize));
        press(&mut view, "movie-submit");
        view.simulate_keystrokes("escape");
        view.update(|_, c| {
            let s = &desk.read(c).movie;
            assert_eq!(s.aspect, Aspect::Square);
            assert!(!s.busy());
        });
        press(&mut view, "movie-submit");
        press(&mut view, "movie-confirm");
        press(&mut view, "movie-stop");
        view.update(|_, c| assert!(!desk.read(c).movie.busy()));
        press(&mut view, "movie-submit");
        press(&mut view, "movie-confirm");
        for _ in 0..12 {
            cx.executor().advance_clock(Duration::from_millis(130));
            view.run_until_parked();
        }
        view.update(|_, c| {
            let s = &desk.read(c).movie;
            assert!(s.offline() && !s.busy() && !s.can_export());
            assert_eq!(s.assets.len(), 1);
            assert!(s.receipt.is_some() && s.resumable.is_empty());
        });
    }
}
