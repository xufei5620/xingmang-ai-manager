//! Exercise only the hidden GPUI test window and a disposable, synthetic
//! profile. Restore the existing tool manager even when a check fails.
use super::*;
use crate::desk::checks::{Report, key};
use std::io::Error;
use xingmang_storage::profile_tx::{ConfigStore, Profile};

pub(in crate::desk) async fn exercise(
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    // Profile writes require a private root even on hosts with umask 022.
    let mut builder = tempfile::Builder::new();
    builder.prefix("xm-backup-rehearsal-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let temp = builder.tempdir()?;
    let store = ConfigStore::new(temp.path().to_owned(), Profile::Codex);
    let previous = main.update(cx, |_, w, c| -> gpui::Result<_> {
        let desk_state = desk.read(c);
        report.test(
            !w.is_visible()
                && !desk_state.account.connected()
                && desk_state.account.profile().is_some()
                && !desk_state.manager.busy(),
            "backup rehearsal requires a hidden offline workbench with a sample account",
        )?;
        Ok(desk.update(c, |s, c| {
            let manager = tools::Manager::backup_fixture(temp.path(), w, c);
            let prior = (
                std::mem::replace(&mut s.manager, manager),
                std::mem::take(&mut s.nav),
                std::mem::take(&mut s.backups),
                std::mem::replace(&mut s.settings, settings::Settings::new(w, c)),
                s.notice.take(),
            );
            s.visit(Page::Settings, w, c);
            s.show_backup_settings(w, c);
            prior
        }))
    })??;
    let result = exercise_profile(main, desk, report, &store, cx).await;
    main.update(cx, |_, w, c| {
        desk.update(c, |s, c| {
            s.backups.leave();
            (s.manager, s.nav, s.backups, s.settings, s.notice) = previous;
            w.focus(&s.focus, c);
            c.notify();
        });
    })?;
    result
}

async fn exercise_profile(
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    store: &ConfigStore,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    let snapshot = || store.snapshot().map_err(Error::other);
    let action = |action, cx: &mut AsyncApp| {
        main.update(cx, |_, w, c| {
            desk.update(c, |s, c| s.backup_action(action, w, c))
        })
    };
    let first = snapshot()?;
    action(Action::Select(Tool::Codex), cx)?;
    Desk::wait_for_backup(desk, cx).await?;
    report.test(
        cx.update(|c| {
            desk.read(c)
                .backups
                .rows
                .as_ref()
                .is_some_and(Vec::is_empty)
        }) && snapshot()? == first,
        "initial settings backup list is read-only",
    )?;
    store
        .commit(&first, "model = 'fixture-one'", Some("{}"))
        .map_err(Error::other)?;
    action(Action::Create, cx)?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            matches!(desk.read(c).backups.review, Some(Review::Create))
                && store.list_backups().map_err(Error::other)?.len() == 1,
            "creating a manual backup requires a separate confirmation",
        )?;
        report.capture("settings-backups-create", w, c)
    })??;
    action(Action::Confirm, cx)?;
    Desk::wait_for_backup(desk, cx).await?;
    let manual = cx
        .update(|c| {
            desk.read(c)
                .backups
                .rows
                .as_ref()?
                .iter()
                .find(|r| r.reason == BackupReason::Manual && r.valid)
                .copied()
        })
        .ok_or_else(|| {
            let detail = cx.update(|c| match desk.read(c).backups.notice {
                Some((message, true)) => message,
                _ => "no valid manual entry in the refreshed list",
            });
            Error::other(format!("missing manual backup receipt: {detail}"))
        })?;
    store
        .commit(&snapshot()?, "model = 'fixture-two'", Some("{ }"))
        .map_err(Error::other)?;
    let edited = snapshot()?;
    action(Action::Refresh, cx)?;
    Desk::wait_for_backup(desk, cx).await?;
    main.update(cx, |_, w, c| report.capture("settings-backups-list", w, c))??;
    for cancel in [true, false] {
        action(Action::Preview(manual.id), cx)?;
        Desk::wait_for_backup(desk, cx).await?;
        main.update(cx, |_, w, c| -> gpui::Result<()> {
            report.test(matches!(&desk.read(c).backups.review, Some(Review::Restore(plan))
                if plan.preview().changes.iter().filter(|file| file.action == BackupAction::Replace).count() == 2)
                && snapshot()? == edited, "preview compares both Codex files without changes")?;
            if cancel {
                report.capture("settings-backups-restore", w, c)?;
                key("escape", w, c);
                report.test(desk.read(c).backups.review.is_none() && snapshot()? == edited,
                    "escape dismisses restore without changing either generation")?;
            } else {
                desk.update(c, |s, c| s.backup_action(Action::Confirm, w, c));
            }
            Ok(())
        })??;
    }
    Desk::wait_for_backup(desk, cx).await?;
    let after = snapshot()?;
    report.test(
        after.main() == Some("model = 'fixture-one'")
            && after.auth() == Some("{}")
            && cx.update(|c| matches!(desk.read(c).backups.notice, Some((_, false)))),
        "queued settings restore reads back both files and publishes success",
    )?;
    main.update(cx, |_, w, c| {
        report.capture("settings-backups-result", w, c)
    })??;
    let undo = store
        .list_backups()
        .map_err(Error::other)?
        .into_iter()
        .find(|row| row.reason == BackupReason::Previous && row.can_restore)
        .ok_or_else(|| Error::other("missing pre-restore snapshot"))?;
    action(Action::Preview(undo.id), cx)?;
    Desk::wait_for_backup(desk, cx).await?;
    action(Action::Confirm, cx)?;
    Desk::wait_for_backup(desk, cx).await?;
    let undone = snapshot()?;
    report.test(
        undone.main() == edited.main()
            && undone.auth() == edited.auth()
            && store.inspect_backup(manual.id).is_ok(),
        "pre-restore snapshot reverses the change and preserves the manual backup",
    )
}
