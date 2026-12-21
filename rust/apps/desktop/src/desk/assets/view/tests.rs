//! GPUI's TestWindow supplies both the pointer and keyboard. No host window,
//! account, clipboard, or file dialog is required.
use super::*;
use crate::{desk::checks::hit, probe::draw};

fn mount(cx: &mut TestAppContext, width: f32, height: f32) -> (Entity<Desk>, VisualTestContext) {
    cx.update(gpui_kit::init);
    let mut desk = None;
    let window = cx.open_window(size(px(width), px(height)), |w, c| {
        let entity = c.new(|c| {
            let mut s = Desk::new(w, c);
            s.entry = Entry::Workspace;
            s.nav.visit(Page::Create);
            s
        });
        desk = Some(entity.clone());
        gpui_kit::base::Root::new(entity, w, c)
    });
    let mut view = VisualTestContext::from_window(window.into(), cx);
    view.update(|w, c| {
        w.activate_window();
        draw(w, c);
    });
    press(&mut view, "create-assets");
    let desk = desk.unwrap();
    view.update(|_, c| {
        let state = &desk.read(c).assets;
        assert!(state.is_open() && state.offline());
        assert!(state.stores.as_ref().unwrap().temporary.is_some());
        assert_eq!(state.page.as_ref().unwrap().total, 0);
    });
    (desk, view)
}

fn press(view: &mut VisualTestContext, id: impl Into<ElementId>) {
    view.update(|w, c| hit(id, w, c).unwrap());
    view.run_until_parked();
}

#[gpui::test]
fn narrow_library_debounces_edits_and_clears_search_without_switching_tabs(
    cx: &mut TestAppContext,
) {
    let (desk, mut view) = mount(cx, 760., 490.);
    press(&mut view, "assets-trash");
    view.simulate_keystrokes("/");
    view.update(|w, c| assert!(desk.read(c).assets.editing(w, c)));
    view.simulate_input("云");
    view.run_until_parked();
    cx.executor().advance_clock(Duration::from_millis(120));
    view.simulate_input("海");
    view.run_until_parked();
    cx.executor().advance_clock(Duration::from_millis(150));
    view.run_until_parked();
    view.update(|_, c| assert!(desk.read(c).assets.query.search.is_empty()));
    cx.executor().advance_clock(Duration::from_millis(110));
    view.run_until_parked();
    view.update(|_, c| assert_eq!(desk.read(c).assets.query.search, "云海"));
    press(&mut view, "assets-empty-clear");
    view.update(|_, c| {
        let state = &desk.read(c).assets;
        assert!(state.query.view == View::Trash);
        assert!(state.query.search.is_empty() && state.search.read(c).value().is_empty());
    });
    press(&mut view, "assets-empty-all");
    view.update(|_, c| assert!(desk.read(c).assets.query.view == View::All));
}

#[gpui::test]
fn wide_library_follows_the_cover_and_recovers_the_trashed_image(cx: &mut TestAppContext) {
    let (desk, mut view) = mount(cx, 1280., 820.);
    press(&mut view, "assets-example");
    let index = view.update(|_, c| {
        let state = &desk.read(c).assets;
        let page = state.page.as_ref().unwrap();
        assert_eq!(page.total, 3);
        page.items
            .iter()
            .position(|a| a.tags.iter().any(|tag| tag == "星夜"))
            .unwrap()
    });
    press(&mut view, ("assets-tile", index));
    press(&mut view, "assets-recheck");
    view.update(|_, c| {
        let state = &desk.read(c).assets;
        assert!(state.preview.is_some());
        assert_eq!(state.usage.as_ref().unwrap().saved_projects, 1);
    });
    press(&mut view, "assets-favorite");
    press(&mut view, "assets-close-preview");
    press(&mut view, "assets-favorites");
    view.update(|_, c| {
        let state = &desk.read(c).assets;
        assert_eq!(state.page.as_ref().unwrap().total, 1);
        assert!(state.get(0).unwrap().favorite);
    });
    press(&mut view, "assets-trash");
    press(&mut view, ("assets-mark", 0usize));
    view.update(|_, c| assert_eq!(desk.read(c).assets.page.as_ref().unwrap().total, 0));
    press(&mut view, "assets-empty-all");
    view.update(|_, c| assert_eq!(desk.read(c).assets.page.as_ref().unwrap().total, 4));
}
