//! Hidden native-window exercise. Uses only the isolated practice store,
//! local sample models and an existing synthetic clip, never an OS picker.
use super::Session;
use crate::desk::{
    checks::{Report, hit, key},
    *,
};
use crate::probe::draw;
use std::{io::Error, time::Duration};
use xingmang_storage::story::Project;

const IDEA: &str = "海边灯塔的早晨，第一缕阳光从云层背后照亮渔船。";
const PROMPT: &str = "镜头跟着白帆靠近岸边，鸥鸟掠过海面 🌊";
const TITLE: &str = "灯塔日记";
const CAPTION: &str = "风起，船归。";

async fn settled(
    desk: &Entity<Desk>,
    ready: impl Fn(&Session) -> bool,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    for _ in 0..240 {
        if cx.update(|c| {
            let s = &desk.read(c).storyboard;
            s.offline()
                && !s.busy()
                && !s.models_busy()
                && !s.prices_busy()
                && !s.saving()
                && !s.dirty()
                && s.item.is_some()
                && ready(s)
        }) {
            return Ok(());
        }
        cx.background_executor()
            .timer(Duration::from_millis(40))
            .await;
    }
    let status = cx.update(|c| desk.read(c).storyboard.status());
    Err(Error::other(format!("offline storyboard did not settle ({status})")).into())
}

async fn await_preview(desk: &Entity<Desk>, cx: &mut AsyncApp) -> gpui::Result<()> {
    for _ in 0..240 {
        if cx.update(|c| {
            let s = &desk.read(c).storyboard;
            s.offline() && s.busy() && s.import_preview.is_some()
        }) {
            return Ok(());
        }
        cx.background_executor()
            .timer(Duration::from_millis(40))
            .await;
    }
    Err(Error::other("offline import preview did not open").into())
}

async fn exercise_import(
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    let (original, active) = main.update(cx, |_, w, c| -> gpui::Result<_> {
        let s = &desk.read(c).storyboard;
        report.test(
            !w.is_visible() && s.offline() && s.can_import() && s.projects.len() == 1,
            "only the isolated practice store may exercise sample imports",
        )?;
        let item = s.projects[0].clone();
        let active = s
            .item
            .clone()
            .ok_or_else(|| Error::other("missing editor"))?;
        hit("story-library", w, c)?;
        hit("story-import", w, c)?;
        Ok((item, active))
    })??;
    await_preview(desk, cx).await?;
    let added = main.update(cx, |_, w, c| -> gpui::Result<_> {
        let s = &desk.read(c).storyboard;
        let preview = s
            .import_preview
            .as_ref()
            .ok_or_else(|| Error::other("missing preview"))?;
        let added = preview.added;
        report.test(
            preview.can_confirm()
                && preview.copies > 0
                && preview.unchanged > 0
                && added >= 2
                && preview.rows.iter().any(|row| row.conflict)
                && s.projects.as_slice() == std::slice::from_ref(&original),
            "the preview identifies duplicates and copies without writing",
        )?;
        report.capture("story-import", w, c)?;
        key("escape", w, c);
        let s = &desk.read(c).storyboard;
        report.test(
            s.import_preview.is_none()
                && !s.busy()
                && s.offline()
                && s.projects.as_slice() == std::slice::from_ref(&original),
            "escape leaves all projects unchanged and restores the gallery",
        )?;
        hit("story-import", w, c)?;
        Ok(added)
    })??;
    await_preview(desk, cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let s = &desk.read(c).storyboard;
        report.test(
            s.offline()
                && s.import_preview
                    .as_ref()
                    .is_some_and(|p| p.can_confirm() && p.added == added),
            "a fresh sample preview can be confirmed",
        )?;
        hit("story-import-confirm", w, c)
    })??;
    settled(desk, |s| s.projects.len() == 1 + added, cx).await?;
    main.update(cx, |_, _, c| {
        let s = &desk.read(c).storyboard;
        // Reading the list from disk strips transient generation progress.
        // Compare the complete portable document and the live editor separately.
        let saved = original.transfer().map_err(Error::other)?;
        report.test(
            s.import_preview.is_none()
                && s.projects.iter().any(|it| {
                    it.id == original.id && it.transfer().is_ok_and(|file| file == saved)
                })
                && s.item.as_ref() == Some(&active),
            "import adds only the reviewed drafts and preserves the active original",
        )
    })?
}

pub(in crate::desk) async fn exercise(
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            !w.is_visible() && desk.read(c).account.profile().is_none(),
            "storyboard requires a hidden window without an account",
        )?;
        desk.update(c, |s, c| s.visit(Page::Create, w, c));
        hit("create-story", w, c)
    })??;
    settled(desk, |_| true, cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let s = desk.read(c);
        report.test(
            s.story_panel.is_open()
                && s.storyboard.project().is_some_and(Project::is_empty)
                && s.storyboard.projects.is_empty()
                && !s.storyboard.can_plan(),
            "blank project is unregistered and cannot plan",
        )?;
        report.capture("story-start", w, c)?;
        hit(("story-count", 2usize), w, c)?;
        hit(("story-aspect", 0usize), w, c)?;
        let input = desk.read(c).story_panel.idea.clone();
        input.update(c, |field, c| field.replace_all(IDEA, w, c));
        draw(w, c);
        Ok(())
    })??;
    settled(
        desk,
        |s| s.project().is_some_and(|p| p.settings.idea == IDEA),
        cx,
    )
    .await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let session = &desk.read(c).storyboard;
        report.test(
            session.can_plan()
                && session
                    .project()
                    .is_some_and(|p| p.settings.shot_count == 2 && p.settings.aspect == "16:9"),
            "idea and planning settings persist to the sample project",
        )?;
        hit("story-save", w, c)?;
        hit("story-rename", w, c)?;
        let field = desk.read(c).story_panel.title.clone();
        field.update(c, |f, c| f.replace_all(TITLE, w, c));
        hit("story-confirm", w, c)
    })??;
    settled(
        desk,
        |s| s.item.as_ref().is_some_and(|i| i.display_name() == TITLE),
        cx,
    )
    .await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        hit("story-plan", w, c)?;
        report.capture("story-review", w, c)?;
        hit("story-cancel", w, c)?;
        report.test(
            !desk.read(c).storyboard.busy()
                && desk
                    .read(c)
                    .storyboard
                    .project()
                    .is_some_and(|p| p.shots.is_empty()),
            "cancelling a plan starts no job",
        )?;
        hit("story-plan", w, c)?;
        hit("story-confirm", w, c)
    })??;
    settled(
        desk,
        |s| s.project().is_some_and(|p| p.shots.len() == 2),
        cx,
    )
    .await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.capture("story-shots", w, c)?;
        hit(("story-shot", 0usize), w, c)?;
        let panel = &desk.read(c).story_panel;
        let (prompt, caption) = (panel.prompt.clone(), panel.caption.clone());
        prompt.update(c, |f, c| f.replace_all(PROMPT, w, c));
        caption.update(c, |f, c| f.replace_all(CAPTION, w, c));
        draw(w, c);
        Ok(())
    })??;
    settled(
        desk,
        |s| {
            s.project().is_some_and(|p| {
                p.shots
                    .first()
                    .is_some_and(|sh| sh.prompt == PROMPT && sh.caption == CAPTION)
            })
        },
        cx,
    )
    .await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        hit("story-down", w, c)?;
        report.test(
            desk.read(c)
                .storyboard
                .project()
                .is_some_and(|p| p.shots[1].caption == CAPTION),
            "reorder carries the shot's prompt and caption together",
        )?;
        hit("story-clips", w, c)?;
        hit(("story-pick", 0usize), w, c)
    })??;
    settled(
        desk,
        |s| {
            s.project()
                .is_some_and(|p| p.shots.get(1).is_some_and(|sh| sh.borrowed))
        },
        cx,
    )
    .await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let cut = desk.read(c).storyboard.project().is_some_and(|p| {
            p.shots[1]
                .trim_options(xingmang_storage::story::TrimSide::Start, &p.settings)
                .len()
                > 1
        });
        report.test(cut, "practice clip has enough duration for trimming")?;
        hit(("story-trim-start", 1usize), w, c)?;
        report.test(
            desk.read(c)
                .storyboard
                .project()
                .is_some_and(|p| p.shots[1].trim_start > 0.),
            "the trim selector changes only the borrowed shot",
        )?;
        report.capture("story-edit", w, c)?;
        let original = desk.read(c).light;
        desk.update(c, |s, c| {
            s.light = !original;
            c.notify()
        });
        report.capture("story-opposite-theme", w, c)?;
        desk.update(c, |s, c| {
            s.light = original;
            c.notify()
        });
        Ok(())
    })??;
    settled(desk, |_| true, cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        hit("story-library", w, c)?;
        report.capture("story-gallery", w, c)?;
        hit("story-new", w, c)
    })??;
    settled(desk, |s| s.project().is_some_and(Project::is_empty), cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        hit("story-library", w, c)?;
        hit(("story-pick", 0usize), w, c)
    })??;
    settled(
        desk,
        |s| s.item.as_ref().is_some_and(|it| it.display_name() == TITLE),
        cx,
    )
    .await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            desk.read(c)
                .storyboard
                .project()
                .and_then(|p| p.shots.get(1))
                .is_some_and(|shot| {
                    shot.prompt == PROMPT
                        && shot.caption == CAPTION
                        && shot.borrowed
                        && shot.trim_start == 0.5
                        && shot.clip.is_some()
                }),
            "saved shot order, text and borrowed clip survive reopening",
        )?;
        hit("story-generate", w, c)?;
        report.capture("story-generate-review", w, c)?;
        hit("story-confirm", w, c)?;
        let session = &desk.read(c).storyboard;
        report.test(
            session.can_switch()
                && session
                    .item
                    .as_ref()
                    .is_some_and(|it| session.running(&it.id)),
            "a running queue keeps the project library reachable",
        )?;
        hit("story-library", w, c)?;
        hit("story-new", w, c)
    })??;
    settled(desk, |s| s.project().is_some_and(Project::is_empty), cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            desk.read(c).storyboard.projects.len() == 1,
            "switching during generation preserves the original project",
        )?;
        hit("story-library", w, c)?;
        report.capture("story-background", w, c)?;
        hit(("story-pick", 0usize), w, c)
    })??;
    settled(
        desk,
        |s| {
            s.project()
                .is_some_and(|p| p.shots.len() == 2 && p.shots.iter().all(|sh| sh.clip.is_some()))
        },
        cx,
    )
    .await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            desk.read(c).storyboard.project().is_some_and(|p| {
                !p.shots[0].borrowed && p.shots[1].borrowed && p.shots[1].trim_start == 0.5
            }),
            "the sample queue fills only missing segments and retains the borrowed trim",
        )?;
        report.capture("story-generated", w, c)
    })??;
    exercise_import(main, desk, report, cx).await?;
    let (removed_id, remaining) = main.update(cx, |_, w, c| -> gpui::Result<_> {
        let session = &desk.read(c).storyboard;
        let id = session
            .item
            .as_ref()
            .ok_or_else(|| Error::other("missing original"))?
            .id
            .clone();
        let index = session
            .projects
            .iter()
            .position(|item| item.id == id)
            .ok_or_else(|| Error::other("original not listed"))?;
        let n = session.projects.len();
        hit("story-library", w, c)?;
        hit(("story-delete", index), w, c)?;
        key("escape", w, c);
        report.test(
            desk.read(c).storyboard.projects.len() == n,
            "escape cancels removal",
        )?;
        hit(("story-delete", index), w, c)?;
        hit("story-confirm", w, c)?;
        Ok((id, n - 1))
    })??;
    settled(
        desk,
        |s| s.projects.len() == remaining && s.projects.iter().all(|item| item.id != removed_id),
        cx,
    )
    .await?;
    main.update(cx, |_, w, c| {
        report.test(
            !desk.read(c).storyboard.clips.is_empty(),
            "removing the sample project keeps library clips",
        )?;
        hit("story-back", w, c)?;
        report.test(
            !desk.read(c).story_panel.is_open() && desk.read(c).nav.page() == Page::Create,
            "the workbench returns to creation",
        )
    })?
}
