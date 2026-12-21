//! Hidden, application-owned GPUI windows only. No global input or real data.
use super::*;
mod drafts;
use crate::probe::{draw, pixels, write_png};
use crate::studio::{Cmd, Dialog};
use std::{
    fs::File,
    io::{Error, Write},
    path::Path,
    time::Duration,
};

pub(super) struct Report<'a> {
    log: File,
    root: &'a Path,
}
impl Report<'_> {
    pub(super) fn test(&mut self, ok: bool, msg: &str) -> gpui::Result<()> {
        if !ok {
            return Err(Error::other(msg.to_string()).into());
        }
        writeln!(self.log, "OK {msg}")?;
        Ok(())
    }
    pub(super) fn capture(&self, name: &str, w: &mut Window, cx: &mut App) -> gpui::Result<()> {
        draw(w, cx);
        draw(w, cx);
        write_png(&self.root.join(format!("{name}.png")), &pixels(w)?)
    }
}
pub(super) fn key(k: &'static str, w: &mut Window, c: &mut App) {
    w.dispatch_keystroke(Keystroke::parse(k).expect("key"), c);
    draw(w, c)
}
pub(super) fn click(x: f32, y: f32, w: &mut Window, cx: &mut App) {
    let position = point(px(x), px(y));
    for event in [
        PlatformInput::MouseMove(MouseMoveEvent {
            position,
            ..Default::default()
        }),
        PlatformInput::MouseDown(MouseDownEvent {
            button: MouseButton::Left,
            position,
            click_count: 1,
            ..Default::default()
        }),
        PlatformInput::MouseUp(MouseUpEvent {
            button: MouseButton::Left,
            position,
            click_count: 1,
            ..Default::default()
        }),
    ] {
        w.dispatch_event(event, cx);
        draw(w, cx);
    }
}

// Record only layout from the current hidden desk frame. The actual clicks still
// go through window dispatch, hit testing, occlusion and the normal handlers.
thread_local! {
    static TARGETS: std::cell::RefCell<std::collections::HashMap<ElementId, Point<Pixels>>> =
        std::cell::RefCell::new(std::collections::HashMap::new());
}

pub(super) fn begin_frame() {
    TARGETS.with_borrow_mut(|map| map.clear());
}

pub(super) fn tracked(row: Div, id: ElementId) -> Div {
    row.on_children_prepainted(move |bounds, _, _| {
        let target = bounds
            .iter()
            .filter(|b| b.size.width > px(0.) && b.size.height > px(0.))
            .max_by(|a, b| f32::from(a.size.width).total_cmp(&f32::from(b.size.width)));
        if let Some(b) = target {
            TARGETS.with_borrow_mut(|map| {
                map.insert(id.clone(), b.center());
            });
        }
    })
}

pub(super) fn hit(id: impl Into<ElementId>, w: &mut Window, cx: &mut App) -> gpui::Result<()> {
    let id = id.into();
    draw(w, cx);
    let viewport = w.viewport_size();
    let mut previous = None;
    for _ in 0..12 {
        let Some(p) = TARGETS.with_borrow(|map| map.get(&id).copied()) else {
            return Err(Error::other(format!("control not painted: {id}")).into());
        };
        let y = f32::from(p.y);
        let height = f32::from(viewport.height);
        if p.x < px(0.) || p.x >= viewport.width {
            return Err(Error::other(format!("control outside window: {id} at {p:?}")).into());
        }
        if (0.0..height).contains(&y)
            && (p.x < px(60.)
                || y >= 46. && y < height - 28.
                || id == ElementId::from("desk-appearance")
                || id == ElementId::from("desk-announcements")
                || id == ElementId::from("desk-global")
                || id == ElementId::from("account-close"))
        {
            click(f32::from(p.x), y, w, cx);
            return Ok(());
        }
        if previous == Some(p) {
            return Err(Error::other(format!("control off screen: {id} at {p:?}")).into());
        }
        previous = Some(p);
        let position = point(p.x, px(height * 0.5));
        w.dispatch_event(
            PlatformInput::Scroll(ScrollEvent {
                position,
                delta: ScrollDelta::Pixels(point(
                    px(0.),
                    px((height * 0.5 - y).clamp(-320., 320.)),
                )),
                ..Default::default()
            }),
            cx,
        );
        draw(w, cx);
        draw(w, cx);
    }
    Err(Error::other(format!("scroll limit for control: {id}")).into())
}

async fn retry<T>(
    cx: &mut AsyncApp,
    mut read: impl FnMut(&mut App) -> Option<T>,
) -> gpui::Result<T> {
    for _ in 0..240 {
        if let Some(value) = cx.update(&mut read) {
            return Ok(value);
        }
        cx.background_executor()
            .timer(Duration::from_millis(10))
            .await;
    }
    Err(Error::other("native window timed out").into())
}
pub(crate) async fn run(root: &Path, dims: (f32, f32), cx: &mut AsyncApp) -> gpui::Result<()> {
    let mut report = Report {
        root,
        log: File::create_new(root.join("checks.txt"))?,
    };
    let (main, desk) = retry(cx, |c| windows::desk(c)).await?;
    let target = size(px(dims.0), px(dims.1));
    main.update(cx, |_, w, _| {
        if w.viewport_size() != target {
            w.resize(target)
        }
    })?;
    retry(cx, |c| {
        main.update(c, |_, w, _| (w.viewport_size() == target).then_some(()))
            .ok()
            .flatten()
    })
    .await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.capture("welcome", w, c)?;
        report.test(
            desk.read(c).entry == Entry::Welcome && desk.read(c).scan.is_none(),
            "welcome is first without a scan",
        )?;
        hit("desk-appearance", w, c)?;
        report.test(!desk.read(c).light, "welcome theme changes by pointer")?;
        report.capture("welcome-dark", w, c)?;
        hit("desk-appearance", w, c)?;
        hit("welcome-login", w, c)?;
        report.test(desk.read(c).entry == Entry::Auth, "welcome opens sign in")?;
        report.capture("auth-login", w, c)?;
        key("escape", w, c);
        report.test(
            desk.read(c).entry == Entry::Welcome,
            "escape returns to welcome",
        )?;
        if !cfg!(feature = "legacy-account") {
            hit("welcome-register", w, c)?;
            report.test(
                desk.read(c).account.page == account::Screen::Register,
                "welcome opens registration",
            )?;
            report.capture("auth-register", w, c)?;
            key("escape", w, c);
            key("escape", w, c);
            report.test(
                desk.read(c).entry == Entry::Welcome,
                "leave registration without data",
            )?;
        }
        hit("welcome-preview", w, c)?;
        report.test(
            desk.read(c).entry == Entry::Workspace,
            "preview opens desktop without login",
        )?;
        report.capture("home", w, c)?;
        hit("desk-appearance", w, c)?;
        report.capture("home-dark", w, c)?;
        hit("desk-appearance", w, c)?;
        report.test(
            desk.read(c).nav.page() == Page::Home && desk.read(c).scan.is_none(),
            "start without a file scan",
        )?;
        report.test(!w.is_visible(), "native desk is not presented")?;
        hit(("desk-tab", Page::Create as usize), w, c)?;
        report.test(
            desk.read(c).nav.page() == Page::Create,
            "sidebar opens creation",
        )?;
        report.capture("create", w, c)?;
        let back = if cfg!(target_os = "macos") {
            "cmd-["
        } else {
            "alt-left"
        };
        key(back, w, c);
        report.test(desk.read(c).nav.page() == Page::Home, "keyboard back")?;
        let shortcut = if cfg!(target_os = "macos") {
            "cmd-k"
        } else {
            "ctrl-k"
        };
        key(shortcut, w, c);
        report.test(
            desk.read(c).command.active == Some(0),
            "open command palette",
        )?;
        report.capture("commands", w, c)?;
        key("up", w, c);
        report.test(
            desk.read(c).command.active == Some(desk.read(c).matches(c).len() - 1),
            "arrow wraps",
        )?;
        key("down", w, c);
        report.test(desk.read(c).command.active == Some(0), "arrow wraps to top")?;
        desk.read(c)
            .command
            .input
            .clone()
            .update(c, |f, c| f.set_value("／记录", w, c));
        draw(w, c);
        key("enter", w, c);
        report.test(
            desk.read(c).nav.page() == Page::History && desk.read(c).command.active.is_none(),
            "filter then enter record page",
        )?;
        report.capture("empty", w, c)?;
        desk.update(c, |s, c| s.load_examples(w, c));
        report.capture("records", w, c)?;
        report.test(
            desk.read(c).history.visible.total == 3,
            "opt-in demo has three records",
        )?;
        desk.update(c, |s, c| s.check_failed_read(w, c));
        report.test(
            desk.read(c).history.visible.total == 3,
            "failed imports preserve previous records",
        )?;
        desk.read(c)
            .history
            .input
            .clone()
            .update(c, |f, c| f.set_value("灯塔", w, c));
        desk.update(c, |s, c| s.filter_changed(c));
        report.test(
            desk.read(c).history.visible.total == 0,
            "metadata excludes the body",
        )?;
        desk.update(c, |s, c| {
            s.history.body = true;
            s.filter_changed(c)
        });
        report.test(
            desk.read(c).history.visible.total > 0,
            "opt-in message search",
        )?;
        desk.update(c, |s, c| s.show_record(0, w, c));
        report.capture("conversation", w, c)?;
        key("escape", w, c);
        report.test(desk.read(c).history.open.is_none(), "exit detail")?;
        desk.update(c, |s, c| s.clear_records(w, c));
        report.test(
            !desk.read(c).history.searchable()
                && desk.read(c).history.input.read(c).value().is_empty(),
            "clear preview and query",
        )?;
        desk.update(c, |s, c| s.visit(Page::Guide, w, c));
        report.capture("guide", w, c)?;
        guide::verify_guide(&desk, w, c)?;
        for (page, name) in [
            (Page::Extensions, "extensions"),
            (Page::Remote, "remote"),
            (Page::Help, "help"),
            (Page::Settings, "settings"),
        ] {
            desk.update(c, |s, c| s.visit(page, w, c));
            report.capture(name, w, c)?;
            report.test(desk.read(c).nav.page() == page, name)?;
            if page == Page::Extensions {
                extensions::verify_extensions(&desk, w, c)?;
            } else if page == Page::Settings {
                settings::exercise_network(&desk, &mut report, w, c)?;
            }
        }
        for t in [Tool::Claude, Tool::Codex, Tool::Codex] {
            desk.update(c, |s, c| s.run(Target::Tool(t), w, c));
        }
        report.test(
            desk.read(c).selected.len() == 2 && desk.read(c).nav.page() == Page::Inspect,
            "tool plan avoids duplicates",
        )?;
        report.capture("inspect", w, c)?;
        account::probe::exercise(&desk, &mut report, w, c)
    })??;
    account::probe::registration(main, &desk, &mut report, cx)?;
    chat::exercise(main, &desk, &mut report, cx).await?;
    images::exercise(main, &desk, &mut report, cx).await?;
    assets::exercise(main, &desk, &mut report, cx).await?;
    movie::exercise(main, &desk, &mut report, cx).await?;
    storyboard::exercise(main, &desk, &mut report, cx).await?;
    tools::proof::exercise(main, &desk, &mut report, root, cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        desk.update(c, |s, c| s.visit(Page::Home, w, c));
        draw(w, c);
        hit("desk-global", w, c)?;
        report.test(
            desk.read(c).command.active.is_some(),
            "search button accepts pointer",
        )?;
        key("escape", w, c);
        report.test(desk.read(c).command.active.is_none(), "cancel search")?;
        if dims.0 < 1272. {
            hit("toggle-navigation", w, c)?;
            report.test(
                desk.read(c).drawer && !desk.read(c).compact_sidebar,
                "narrow drawer is transient",
            )?;
            report.capture("drawer", w, c)?;
            key("escape", w, c);
            report.test(!desk.read(c).drawer, "escape hides drawer")?;
        }
        for _ in 0..2 {
            desk.update(c, |s, c| s.run(Target::Canvas, w, c))
        }
        Ok(())
    })??;
    let (canvas, editor) = retry(cx, |c| windows::canvas(c)).await?;
    canvas.update(cx, |_, w, _| w.resize(target))?;
    retry(cx, |c| {
        canvas
            .update(c, |_, w, _| (w.viewport_size() == target).then_some(()))
            .ok()
            .flatten()
    })
    .await?;
    report.test(
        cx.update(|c| c.windows().len()) == 2,
        "double opening creates just one editor",
    )?;
    canvas.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(!w.is_visible(), "native editor is not presented")?;
        draw(w, c);
        editor.update(c, |s, c| {
            s.exec(Cmd::Insert(crate::board::Kind::Prompt), w, c)
        });
        draw(w, c);
        report.test(
            editor.read(c).dirty_count() == 1,
            "editor has unsaved content",
        )?;
        Ok(())
    })??;
    let count = cx.update(|c| editor.read(c).board.nodes.len());
    main.update(cx, |_, w, c| {
        desk.update(c, |s, c| s.run(Target::New, w, c))
    })?;
    canvas.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            matches!(editor.read(c).files.dialog, Dialog::Confirm(Intent::New)),
            "replace confirms dirty document",
        )?;
        report.capture("protect", w, c)?;
        Ok(())
    })??;
    main.update(cx, |_, w, c| {
        desk.update(c, |s, c| s.run(Target::Import, w, c))
    })?;
    canvas.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            matches!(editor.read(c).files.dialog, Dialog::Confirm(Intent::New)),
            "second request cannot overwrite pending confirmation",
        )?;
        editor.update(c, |s, c| s.exec(Cmd::Dismiss, w, c));
        report.test(
            editor.read(c).board.nodes.len() == count,
            "cancel preserves content",
        )?;
        Ok(())
    })??;
    main.update(cx, |_, w, _| w.remove_window())?;
    retry(cx, |c| windows::desk(c).is_none().then_some(())).await?;
    canvas.update(cx, |_, w, c| {
        draw(w, c);
        click(30., 32., w, c)
    })?;
    let (reopened, _) = retry(cx, |c| windows::desk(c)).await?;
    report.test(reopened != main, "desk reopens from canvas")?;
    report.test(
        cx.update(|c| {
            windows::canvas(c).is_some_and(|(handle, app)| {
                handle == canvas
                    && app.read(c).board.nodes.len() == count
                    && app.read(c).dirty_count() == 1
            })
        }),
        "reopened desk kept the original unsaved canvas",
    )?;
    drafts::exercise(&mut report, canvas, &editor, target, cx).await
}
