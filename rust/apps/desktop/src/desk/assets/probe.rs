//! Hidden window checks. Only exercise a signed-out, temporary library.
//! All mutations go through the same controls as a pointer click.
use super::*;
use crate::desk::checks::{Report, hit, key};
use std::io::Error;

async fn settled(desk: &Entity<Desk>, cx: &mut AsyncApp) -> gpui::Result<()> {
    for _ in 0..400 {
        let done = cx.update(|c| {
            let state = &desk.read(c).assets;
            state.is_open()
                && state.busy.is_none()
                && state.debounce.is_none()
                && !state.usage_loading
        });
        if done {
            return cx.update(|c| {
                let state = &desk.read(c).assets;
                if !state.offline() || !state.stores.as_ref().is_some_and(|s| s.temporary.is_some())
                {
                    return Err(Error::other("asset exercise requires a temporary library").into());
                }
                if state.page.is_none() {
                    return Err(
                        Error::other(state.message.unwrap_or("asset list is unavailable")).into(),
                    );
                }
                Ok(())
            });
        }
        cx.background_executor()
            .timer(Duration::from_millis(15))
            .await;
    }
    Err(Error::other("asset exercise timed out").into())
}

async fn press(
    id: impl Into<ElementId>,
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    main.update(cx, |_, w, c| hit(id, w, c))??;
    settled(desk, cx).await
}

async fn verify_project_copy(
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    let (stores, project_id, image_id) = cx
        .update(|c| {
            let state = &desk.read(c).assets;
            let stores = state.stores.as_ref().filter(|s| s.temporary.is_some())?;
            let project = state.projects.first()?;
            Some((
                stores.clone(),
                project.0.clone(),
                state.chosen().ok()?.id.clone(),
            ))
        })
        .ok_or_else(|| Error::other("missing synthetic project or selected image"))?;
    press(("assets-project", 0usize), main, desk, cx).await?;
    let copied = cx
        .background_executor()
        .spawn(async move {
            let query = Query {
                project_id: Some(project_id),
                ..Default::default()
            };
            stores.library.list(&query).is_ok_and(|page| {
                page.items
                    .iter()
                    .any(|item| item.id == image_id && item.project_id == query.project_id)
            })
        })
        .await;
    report.test(
        copied
            && cx.update(|c| {
                desk.read(c)
                    .assets
                    .page
                    .as_ref()
                    .is_some_and(|p| p.total == 1)
            }),
        "project copy is present in its own library without duplicating the account result",
    )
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
            "asset practice starts in a hidden, signed-out window",
        )?;
        desk.update(c, |s, c| s.visit(Page::Create, w, c));
        hit("create-assets", w, c)
    })??;
    settled(desk, cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let state = &desk.read(c).assets;
        report.test(
            state
                .page
                .as_ref()
                .is_some_and(|p| p.total == 0 && !p.incomplete),
            "practice starts empty and never enumerates user images",
        )?;
        report.capture("assets-empty", w, c)
    })??;
    press("assets-example", main, desk, cx).await?;
    let (index, id) = main.update(cx, |_, w, c| -> gpui::Result<(usize, String)> {
        let state = &desk.read(c).assets;
        let page = state
            .page
            .as_ref()
            .ok_or_else(|| Error::other("expected sample images"))?;
        report.test(
            page.total == 3
                && state.thumbnails.len() == page.items.len()
                && state.thumbnails.iter().all(Option::is_some),
            "three synthetic images have decoded previews",
        )?;
        let (index, item) = page
            .items
            .iter()
            .enumerate()
            .find(|(_, item)| {
                item.source == Source::Generated
                    && item.prompt.is_some()
                    && !item.favorite
                    && item.tags.iter().any(|t| t == "星夜")
            })
            .ok_or_else(|| Error::other("expected a generated example with a prompt"))?;
        let id = item.id.clone();
        report.capture("assets-library", w, c)?;
        let initial = desk.read(c).light;
        hit("desk-appearance", w, c)?;
        report.test(
            desk.read(c).light != initial,
            "asset grid switches appearance",
        )?;
        report.capture("assets-library-alternate", w, c)?;
        hit("desk-appearance", w, c)?;
        Ok((index, id))
    })??;
    press(("assets-tile", index), main, desk, cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let state = &desk.read(c).assets;
        report.test(
            state.chosen().is_ok_and(|item| item.id == id)
                && state.preview.is_some()
                && state
                    .usage
                    .as_ref()
                    .is_some_and(|u| u.saved_projects == 1 && u.archived_projects == 0),
            "thumbnail opens its preview and reports the one example project using it as a cover",
        )?;
        report.capture("assets-detail", w, c)
    })??;
    let forward = "assets-next-picture";
    let backward = "assets-previous-picture";
    let (move_away, return_to_cover) = if index == 0 {
        (forward, backward)
    } else {
        (backward, forward)
    };
    press(move_away, main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            let state = &desk.read(c).assets;
            state.chosen().is_ok_and(|item| item.id != id)
                && state.usage.as_ref().is_some_and(|u| u.saved_projects == 0)
        }),
        "the adjacent image does not inherit the previous cover's reference count",
    )?;
    press(return_to_cover, main, desk, cx).await?;
    press("assets-favorite", main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            desk.read(c)
                .assets
                .chosen()
                .is_ok_and(|a| a.id == id && a.favorite)
        }),
        "favorite preserves the selected asset after the list reload",
    )?;
    main.update(cx, |_, w, c| {
        let field = desk.read(c).assets.name.clone();
        field.update(c, |f, c| f.set_value("星夜 · 练习封面", w, c));
        let tags = desk.read(c).assets.tags.clone();
        tags.update(c, |f, c| f.set_value("山海，星夜, 练习", w, c));
    })?;
    press("assets-save-name", main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            desk.read(c)
                .assets
                .chosen()
                .is_ok_and(|a| a.id == id && a.name == "星夜 · 练习封面" && a.favorite)
        }),
        "rename preserves the favorite flag and selection",
    )?;
    report.test(
        cx.update(|c| desk.read(c).assets.tags.read(c).value().as_str() == "山海，星夜, 练习"),
        "saving a name preserves an unsaved tag draft",
    )?;
    press("assets-save-tags", main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            desk.read(c)
                .assets
                .chosen()
                .is_ok_and(|a| a.id == id && a.tags == ["山海", "星夜", "练习"])
        }),
        "tag edits accept Chinese and English separators and reload from storage",
    )?;
    press("assets-same-prompt", main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            let state = &desk.read(c).assets;
            state.selected.is_none()
                && state.query.prompt.is_some()
                && state.page.as_ref().is_some_and(|p| {
                    p.items.iter().any(|item| item.id == id)
                        && p.items.iter().all(|item| item.prompt == state.query.prompt)
                })
        }),
        "related images are filtered by the selected prompt",
    )?;
    press("assets-clear", main, desk, cx).await?;
    press("assets-favorites", main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            let state = &desk.read(c).assets;
            state.query.view == View::Favorites
                && state.query.prompt.is_none()
                && state.page.as_ref().is_some_and(|p| {
                    p.items.iter().any(|a| a.id == id) && p.items.iter().all(|a| a.favorite)
                })
        }),
        "favorites retain the selected image and exclude unmarked images",
    )?;
    press(("assets-mark", 0usize), main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            desk.read(c)
                .assets
                .page
                .as_ref()
                .is_some_and(|p| p.total == 0)
        }),
        "unmarking a favorite removes it from the filtered set",
    )?;
    press("assets-all", main, desk, cx).await?;
    press("assets-source-imported", main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            let state = &desk.read(c).assets;
            state.page.as_ref().is_some_and(|p| p.total == 1)
                && state.get(0).is_ok_and(|a| a.source == Source::Imported)
        }),
        "source filter returns only the imported example",
    )?;
    press(("assets-tile", 0usize), main, desk, cx).await?;
    verify_project_copy(main, desk, report, cx).await?;
    main.update(cx, |_, w, c| key("escape", w, c))?;
    report.test(
        cx.update(|c| {
            let state = &desk.read(c).assets;
            state.is_open()
                && state.selected.is_none()
                && state.query.source == Some(Source::Imported)
        }),
        "Escape returns from an image to the same filtered list",
    )?;
    press("assets-clear", main, desk, cx).await?;
    press(("assets-tag", 0usize), main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            let state = &desk.read(c).assets;
            state.query.tag.as_ref().is_some_and(|tag| {
                state.page.as_ref().is_some_and(|p| {
                    !p.items.is_empty() && p.items.iter().all(|a| a.tags.contains(tag))
                })
            })
        }),
        "tag control and displayed images agree",
    )?;
    press("assets-clear", main, desk, cx).await?;
    main.update(cx, |_, w, c| {
        let input = desk.read(c).assets.search.clone();
        input.update(c, |field, c| field.set_value("不存在的练习素材", w, c));
    })?;
    press("assets-search", main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            let state = &desk.read(c).assets;
            state.query.search == "不存在的练习素材"
                && state.page.as_ref().is_some_and(|p| p.total == 0)
        }),
        "search can produce an empty result without clearing the library",
    )?;
    press("assets-clear", main, desk, cx).await?;
    press("assets-trash", main, desk, cx).await?;
    let restored = main.update(cx, |_, w, c| -> gpui::Result<String> {
        let state = &desk.read(c).assets;
        let item = state.get(0).map_err(Error::other)?;
        report.test(
            item.deleted_at.is_some() && state.query.view == View::Trash,
            "recycle bin shows only the separate trashed example",
        )?;
        let id = item.id.clone();
        report.capture("assets-trash", w, c)?;
        Ok(id)
    })??;
    press(("assets-tile", 0usize), main, desk, cx).await?;
    press("assets-restore", main, desk, cx).await?;
    report.test(
        cx.update(|c| {
            let state = &desk.read(c).assets;
            state.selected.is_none() && state.page.as_ref().is_some_and(|p| p.total == 0)
        }),
        "restoring the last image leaves the recycle bin empty",
    )?;
    press("assets-all", main, desk, cx).await?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            desk.read(c).assets.page.as_ref().is_some_and(|p| {
                p.total == 4
                    && p.items
                        .iter()
                        .any(|a| a.id == restored && a.deleted_at.is_none())
            }),
            "restored image is visible in the active library",
        )?;
        hit("assets-back", w, c)?;
        let state = &desk.read(c).assets;
        report.test(
            !state.is_open()
                && state.preview.is_none()
                && state.thumbnails.is_empty()
                && desk.read(c).nav.page() == Page::Create,
            "back returns to creation and releases native previews",
        )
    })?
}
