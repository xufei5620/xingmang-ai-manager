//! Exercise only the signed-out, synthetic image session. No host files,
//! clipboard, account, production service or live file picker are involved.
use crate::desk::{
    checks::{Report, hit, key},
    *,
};
use crate::probe::draw;
use std::{io::Error, time::Duration};

const SAMPLE: &str = "傍晚的灯塔，海面映着一轮月亮 🌙";

async fn wait_for_practice(
    desk: &Entity<Desk>,
    ready: impl Fn(&super::Session) -> bool,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    for _ in 0..250 {
        let done = cx.update(|c| {
            let state = &desk.read(c).images;
            state.offline() && !state.busy() && ready(state)
        });
        if done {
            return Ok(());
        }
        cx.background_executor()
            .timer(Duration::from_millis(40))
            .await;
    }
    Err(Error::other("offline image exercise did not settle").into())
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
            "image exercise requires a hidden window without an account",
        )?;
        desk.update(c, |s, c| s.visit(Page::Create, w, c));
        hit("create-images", w, c)?;
        let s = desk.read(c);
        report.test(
            s.image_panel.is_open()
                && s.images.offline()
                && s.images.assets.is_empty()
                && !s.images.can_generate(),
            "image creation starts in an empty local practice session",
        )?;
        report.capture("images-start", w, c)?;
        hit("images-model", w, c)?;
        hit(("images-model-choice", 1usize), w, c)?;
        report.test(
            desk.read(c).images.request.model == "gpt-image-2",
            "model selection is applied to the image request",
        )?;
        let input = desk.read(c).image_panel.prompt.clone();
        input.update(c, |field, c| field.replace_all(SAMPLE, w, c));
        draw(w, c);
        Ok(())
    })??;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let state = &desk.read(c).images;
        report.test(
            state.request.prompt == SAMPLE && state.can_generate(),
            "the editor stores the complete synthetic prompt",
        )?;
        hit("images-attach", w, c)?;
        Ok(())
    })??;
    wait_for_practice(desk, |s| s.sources.len() == 1, cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            desk.read(c).images.request.sources.len() == 1,
            "the practice reference is included exactly once",
        )?;
        hit(("images-reference", 0usize), w, c)?;
        report.capture("images-reference", w, c)?;
        key("escape", w, c);
        hit(("images-remove", 0usize), w, c)?;
        report.test(
            desk.read(c).images.request.sources.is_empty(),
            "removing the reference restores text-to-image mode",
        )?;
        hit("images-submit", w, c)?;
        hit("images-stop", w, c)?;
        report.test(
            desk.read(c).images.can_stop(),
            "opening stop confirmation does not cancel",
        )?;
        hit("images-ack", w, c)?;
        hit("images-confirm-stop", w, c)?;
        report.test(
            !desk.read(c).images.busy() && desk.read(c).images.assets.is_empty(),
            "confirmed stop detaches only the active image job",
        )?;
        hit("images-submit", w, c)?;
        report.test(
            !desk.read(c).images.busy(),
            "a repeat needs separate confirmation",
        )?;
        hit("images-ack", w, c)?;
        hit("images-confirm-repeat", w, c)?;
        Ok(())
    })??;
    wait_for_practice(desk, |s| !s.assets.is_empty(), cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let session = &desk.read(c).images;
        report.test(
            session.receipt.is_some() && session.assets.len() == 1,
            "only the completed example is shown with a receipt",
        )?;
        report.capture("images-result", w, c)?;
        hit(("images-preview", 0usize), w, c)?;
        report.capture("images-preview", w, c)?;
        hit(("images-reuse", 0usize), w, c)?;
        let session = &desk.read(c).images;
        report.test(
            session.sources.len() == 1 && session.sources[0].id == session.assets[0].id,
            "a generated example can become the next reference",
        )?;
        let original = desk.read(c).light;
        desk.update(c, |s, c| {
            s.light = !original;
            c.notify();
        });
        report.capture("images-opposite-theme", w, c)?;
        desk.update(c, |s, c| {
            s.light = original;
            c.notify();
        });
        hit("images-back", w, c)?;
        report.test(
            !desk.read(c).image_panel.is_open() && desk.read(c).nav.page() == Page::Create,
            "the back control returns to creation",
        )?;
        Ok(())
    })?
}

#[cfg(test)]
mod tests {
    use super::*;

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
            hit("create-images", w, c).unwrap();
        });
        view.run_until_parked();
        (desk.unwrap(), view)
    }

    fn press(cx: &mut VisualTestContext, id: impl Into<ElementId>) {
        cx.update(|w, c| hit(id, w, c).unwrap());
        cx.run_until_parked();
    }

    #[gpui::test]
    fn narrow_image_editor_blocks_incomplete_sizes_and_preserves_the_draft(
        cx: &mut TestAppContext,
    ) {
        let (desk, mut view) = mount(cx, 760., 490.);
        view.simulate_input(SAMPLE);
        view.simulate_keystrokes("shift-enter");
        view.update(|_, c| {
            let s = desk.read(c);
            assert!(s.images.offline());
            assert_eq!(s.images.request.prompt, format!("{SAMPLE}\n"));
            assert!(!s.images.busy());
        });
        press(&mut view, "images-custom");
        let (prompt, width, height, initial_size) = view.update(|_, c| {
            let s = desk.read(c);
            let p = &s.image_panel;
            assert_eq!(p.width.read(c).value().as_str(), "1024");
            assert_eq!(p.height.read(c).value().as_str(), "1024");
            (
                p.prompt.clone(),
                p.width.clone(),
                p.height.clone(),
                s.images.request.size.clone(),
            )
        });
        // set_value is for silent initialisation. Drive the same Change
        // subscriptions as typing, one edit per window update.
        view.update(|w, c| width.update(c, |f, c| f.replace_all("257", w, c)));
        view.run_until_parked();
        view.update(|w, c| height.update(c, |f, c| f.replace_all("512", w, c)));
        view.run_until_parked();
        view.update(|w, c| {
            assert_eq!(width.read(c).value().as_str(), "257");
            assert_eq!(height.read(c).value().as_str(), "512");
            assert_eq!(desk.read(c).images.request.size, initial_size);
            w.focus(&prompt.read(c).focus_handle(c), c);
        });
        view.run_until_parked();
        view.simulate_keystrokes("enter");
        view.update(|w, c| {
            let s = desk.read(c);
            assert!(!s.images.busy());
            assert_eq!(s.images.request.prompt, format!("{SAMPLE}\n"));
            width.update(c, |f, c| f.replace_all("768", w, c));
        });
        view.run_until_parked();
        view.update(|_, c| {
            assert_eq!(width.read(c).value().as_str(), "768");
            assert_eq!(desk.read(c).images.request.size.as_deref(), Some("768x512"))
        });
        press(&mut view, "images-back");
        press(&mut view, "create-images");
        view.update(|_, c| assert_eq!(desk.read(c).images.request.prompt, format!("{SAMPLE}\n")));
    }

    #[gpui::test]
    fn multiple_results_support_both_arrow_navigation_and_selecting_the_visible_picture(
        cx: &mut TestAppContext,
    ) {
        let (desk, mut view) = mount(cx, 1280., 800.);
        view.update(|w, c| {
            desk.update(c, |s, c| {
                assert!(s.images.offline());
                let first = super::super::store::example(0).unwrap();
                let second = super::super::store::example(1).unwrap();
                s.images.assets = vec![first, second];
                s.sync_image_previews(w);
                c.notify();
            });
        });
        press(&mut view, ("images-preview", 0usize));
        view.simulate_keystrokes("left");
        press(&mut view, "images-next");
        view.simulate_keystrokes("right");
        press(&mut view, ("images-reuse", 1usize));
        view.update(|_, c| {
            let s = desk.read(c);
            assert_eq!(s.images.request.sources, [s.images.assets[1].id.clone()]);
            assert_ne!(s.images.sources[0].id, s.images.assets[0].id);
        });
        press(&mut view, ("images-reference", 0usize));
        view.simulate_keystrokes("escape");
        press(&mut view, ("images-remove", 0usize));
        view.update(|_, c| {
            let session = &desk.read(c).images;
            assert!(session.sources.is_empty() && session.request.sources.is_empty());
            assert_eq!(session.assets.len(), 2);
        });
    }

    #[gpui::test]
    fn wide_image_page_keeps_only_the_current_attempt_and_reuses_its_preview(
        cx: &mut TestAppContext,
    ) {
        let (desk, mut view) = mount(cx, 1220., 816.);
        view.simulate_input(SAMPLE);
        press(&mut view, "images-submit");
        press(&mut view, "images-stop");
        press(&mut view, "images-cancel");
        view.update(|_, c| assert!(desk.read(c).images.can_stop()));
        press(&mut view, "images-stop");
        press(&mut view, "images-ack");
        press(&mut view, "images-confirm-stop");
        view.update(|_, c| assert!(!desk.read(c).images.busy()));
        press(&mut view, "images-submit");
        press(&mut view, "images-ack");
        press(&mut view, "images-confirm-repeat");
        for _ in 0..5 {
            cx.executor().advance_clock(Duration::from_millis(100));
            view.run_until_parked();
        }
        view.update(|_, c| {
            let s = desk.read(c);
            assert!(s.images.offline());
            assert_eq!(s.images.assets.len(), 1);
            assert!(s.images.receipt.is_some());
        });
        press(&mut view, ("images-preview", 0usize));
        press(&mut view, ("images-reuse", 0usize));
        view.update(|_, c| {
            let s = desk.read(c);
            assert_eq!(s.images.sources.len(), 1);
            assert_eq!(s.images.request.sources, [s.images.assets[0].id.clone()]);
        });
    }
}
