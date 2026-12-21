use super::*;
use crate::desk::{
    checks::hit,
    storyboard::{Stores, model},
};
use crate::probe::draw;

fn mount(cx: &mut TestAppContext, width: f32, height: f32) -> (Entity<Desk>, VisualTestContext) {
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
    let desk = desk.unwrap();
    let mut view = VisualTestContext::from_window(window.into(), cx);
    view.update(|w, c| {
        w.activate_window();
        desk.update(c, |s, c| {
            let scope = s.story_scope();
            let stores = Arc::new(Stores::open(scope.clone(), None).unwrap());
            assert!(stores.practice());
            s.storyboard.scope = Some(scope);
            s.storyboard.stores = Some(stores.clone());
            s.storyboard.visible = true;
            s.story_panel.open = true;
            s.storyboard.install(stores.home(None, true).unwrap());
            s.storyboard
                .accept_models(model::discover(&stores.chat), stores.chat.account());
            for prompt in ["白帆", "灯塔", "海岸"] {
                s.storyboard.edit(Action::Add).unwrap();
                s.storyboard
                    .edit(Action::Prompt(
                        s.storyboard.selected.unwrap(),
                        prompt.into(),
                    ))
                    .unwrap();
            }
            s.storyboard.edit(Action::Select(0)).unwrap();
            s.sync_story_inputs(w, c);
        });
        draw(w, c);
    });
    view.run_until_parked();
    (desk, view)
}

fn press(view: &mut VisualTestContext, id: impl Into<ElementId>) {
    view.update(|w, c| hit(id, w, c).unwrap());
    view.run_until_parked();
}

#[gpui::test]
fn narrow_shot_editor_separates_rejected_pastes_move_and_delete(cx: &mut TestAppContext) {
    let (desk, mut view) = mount(cx, 760., 490.);
    press(&mut view, ("story-shot", 1usize));
    view.update(|w, c| {
        let s = desk.read(c);
        assert!(s.story_panel.detail);
        assert_eq!(s.storyboard.selected, Some(1));
        let field = s.story_panel.prompt.clone();
        field.update(c, |f, c| {
            f.replace_all("🌊".repeat(story::MAX_PROMPT_LENGTH / 2 + 1), w, c)
        });
    });
    view.run_until_parked();
    view.update(|w, c| {
        let s = desk.read(c);
        assert!(s.story_panel.message.is_some());
        assert_eq!(s.story_panel.prompt.read(c).value().as_str(), "灯塔");
        let field = s.story_panel.prompt.clone();
        field.update(c, |f, c| f.replace_all("沿着海岸向前推镜", w, c));
    });
    view.run_until_parked();
    press(&mut view, "story-up");
    view.update(|_, c| {
        let s = desk.read(c);
        assert_eq!(s.storyboard.selected, Some(0));
        assert_eq!(
            s.storyboard.project().unwrap().shots[0].prompt,
            "沿着海岸向前推镜"
        );
    });
    press(&mut view, "story-remove");
    press(&mut view, "story-cancel");
    view.update(|_, c| assert_eq!(desk.read(c).storyboard.project().unwrap().shots.len(), 3));
    press(&mut view, "story-remove");
    press(&mut view, "story-confirm");
    press(&mut view, "story-list");
    press(&mut view, "story-add");
    view.update(|_, c| {
        let s = desk.read(c);
        assert_eq!(s.storyboard.selected, Some(2));
        assert_eq!(s.storyboard.project().unwrap().shots.len(), 3);
        assert!(s.story_panel.prompt.read(c).value().is_empty());
    });
}

#[gpui::test]
fn wide_workbench_reorders_distant_shots_by_pointer_and_keeps_the_caption(cx: &mut TestAppContext) {
    let (desk, mut view) = mount(cx, 1280., 800.);
    view.update(|w, c| {
        let field = desk.read(c).story_panel.caption.clone();
        field.update(c, |f, c| f.replace_all("帆船驶来", w, c));
    });
    view.run_until_parked();
    let first = view.debug_bounds("story-row-0").unwrap().center();
    let last = view.debug_bounds("story-row-2").unwrap().center();
    let m = Modifiers::default();
    view.simulate_mouse_move(first, None, m);
    view.simulate_mouse_down(first, MouseButton::Left, m);
    view.simulate_mouse_move(point(first.x, first.y + px(14.)), MouseButton::Left, m);
    view.simulate_mouse_move(last, MouseButton::Left, m);
    view.simulate_mouse_up(last, MouseButton::Left, m);
    view.run_until_parked();
    view.update(|_, c| {
        let s = desk.read(c);
        let shots = &s.storyboard.project().unwrap().shots;
        assert_eq!(
            shots.iter().map(|v| v.prompt.as_str()).collect::<Vec<_>>(),
            ["灯塔", "海岸", "白帆"]
        );
        assert_eq!(shots[2].caption, "帆船驶来");
        assert_eq!(s.storyboard.selected, Some(2));
    });
}

#[gpui::test]
fn unconfirmed_jobs_require_acknowledgment_and_cannot_reuse_a_stale_quote(cx: &mut TestAppContext) {
    let (desk, mut view) = mount(cx, 1280., 800.);
    view.update(|_, c| {
        desk.update(c, |s, c| {
            let shot = &mut s.storyboard.item.as_mut().unwrap().project.shots[0];
            shot.request_id = Some("previous-request".into());
            shot.unconfirmed = true;
            shot.status = story::ShotStatus::Failed;
            c.notify();
        });
    });
    press(&mut view, "story-generate");
    view.update(|w, c| {
        desk.update(c, |s, c| {
            assert!(s.story_panel.sheet.is_some());
            s.confirm_story(w, c);
            assert!(s.story_panel.sheet.is_some() && !s.storyboard.busy());
        });
    });
    press(&mut view, "story-risk");
    view.update(|w, c| {
        desk.update(c, |s, c| {
            s.storyboard.item.as_mut().unwrap().project.shots[0]
                .prompt
                .push('。');
            s.confirm_story(w, c);
            assert!(s.story_panel.sheet.is_some() && !s.storyboard.busy());
        });
    });
    press(&mut view, "story-cancel");
}

#[gpui::test]
fn reset_invalidates_a_confirmation_and_old_input_subscriptions(cx: &mut TestAppContext) {
    let (desk, mut view) = mount(cx, 1280., 800.);
    press(&mut view, "story-remove");
    view.update(|w, c| {
        let old = desk.read(c).story_panel.prompt.clone();
        desk.update(c, |s, c| {
            assert!(s.story_panel.sheet.is_some());
            s.storyboard.stamp = Arc::new(());
            s.reset_story_inputs(w, c);
            s.sync_story_inputs(w, c);
            s.confirm_story(w, c);
        });
        old.update(c, |f, c| f.replace_all("旧输入", w, c));
    });
    view.run_until_parked();
    view.update(|_, c| {
        let s = desk.read(c);
        assert!(s.story_panel.sheet.is_none());
        assert_eq!(s.storyboard.project().unwrap().shots.len(), 3);
        assert_eq!(s.story_panel.prompt.read(c).value().as_str(), "白帆");
    });
}

#[gpui::test]
fn old_import_controls_cannot_commit_a_replaced_preview(cx: &mut TestAppContext) {
    let (desk, mut view) = mount(cx, 760., 490.);
    view.update(|w, c| {
        desk.update(c, |s, c| {
            assert!(s.storyboard.offline() && !s.storyboard.can_import());
            let stores = s.storyboard.stores().unwrap();
            assert!(stores.practice());
            s.storyboard.install(stores.home(None, true).unwrap());
            s.sync_story_inputs(w, c);
            assert!(s.storyboard.can_import());
        });
    });
    press(&mut view, "story-library");
    press(&mut view, "story-import");
    view.update(|w, c| {
        desk.update(c, |s, c| {
            let preview = s.storyboard.import_preview.as_mut().unwrap();
            assert!(preview.can_confirm());
            preview.token = Arc::new(());
            s.finish_story_import(true, w, c);
            assert!(s.storyboard.import_preview.is_some());
            assert!(s.storyboard.projects.is_empty());
        });
    });
    press(&mut view, "story-import-cancel");
    view.update(|_, c| {
        let s = desk.read(c);
        assert!(s.story_panel.picking() == Some(Picker::Gallery));
        assert!(s.storyboard.can_import());
        assert!(
            s.storyboard
                .stores()
                .unwrap()
                .projects
                .list()
                .unwrap()
                .is_empty()
        );
    });
}
