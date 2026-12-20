//! Hidden workbench only. Exercise the real buttons and editing subscriptions
//! with a signed-out, in-memory session and synthetic text.
use super::*;
use crate::desk::checks::{Report, hit, key};
use crate::probe::draw;
use std::{io::Error, time::Duration};

#[cfg(test)]
mod tests;

fn workspace<'a>(desk: &'a Entity<Desk>, cx: &'a App) -> gpui::Result<&'a Workspace> {
    let session = &desk.read(cx).conversation;
    if !session.offline() {
        return Err(Error::other("chat probe requires offline practice").into());
    }
    session
        .workspace()
        .ok_or_else(|| Error::other("missing practice workspace").into())
}

pub(in crate::desk) async fn exercise(
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        report.test(
            desk.read(c).account.profile().is_none(),
            "chat exercise starts signed out",
        )?;
        desk.update(c, |s, c| s.visit(Page::Create, w, c));
        hit("create-chat", w, c)?;
        report.test(
            desk.read(c).chat_ready() && workspace(desk, c)?.conversations().is_empty(),
            "creation opens an empty practice conversation",
        )?;
        report.capture("chat-practice", w, c)?;
        hit("chat-attach", w, c)?;
        report.test(
            workspace(desk, c)?.active().draft_files.len() == 1,
            "sample attachment added without disk access",
        )?;
        hit(("chat-remove-file", 0usize), w, c)?;
        report.test(
            workspace(desk, c)?.active().draft_files.is_empty(),
            "sample attachment removed",
        )?;
        let input = desk.read(c).chat.input.clone();
        input.update(c, |f, c| f.replace_all("本地练习，试试中文和 🌙", w, c));
        draw(w, c);
        Ok(())
    })??;
    // Each window update ends before the next keyboard event so that GPUI
    // flushes deferred subscriptions just as it does for physical input.
    main.update(cx, |_, w, c| key("shift-enter", w, c))?;
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let chat = workspace(desk, c)?.active();
        report.test(
            chat.draft.contains('\n') && chat.messages.is_empty(),
            "shift enter adds a newline without sending",
        )?;
        key("enter", w, c);
        Ok(())
    })??;
    let first = main.update(cx, |_, w, c| -> gpui::Result<u64> {
        let active = workspace(desk, c)?.active();
        let id = active.id;
        report.test(
            active.is_busy() && active.messages.len() == 2 && active.draft.is_empty(),
            "plain enter reserves a single reply and clears only the sent draft",
        )?;
        hit("chat-stop", w, c)?;
        report.test(
            desk.read(c).conversation.can_retry_reply(),
            "stop retains a retryable turn",
        )?;
        hit("chat-retry", w, c)?;
        report.test(
            !workspace(desk, c)?.active().is_busy(),
            "retry requires confirmation",
        )?;
        hit("chat-confirm-retry", w, c)?;
        report.test(
            workspace(desk, c)?.active().is_busy(),
            "retry resumes local playback",
        )?;
        hit("chat-new", w, c)?;
        report.test(
            workspace(desk, c)?.active().id != id,
            "new thread while a reply is running",
        )?;
        desk.read(c)
            .chat
            .input
            .clone()
            .update(c, |f, c| f.replace_all("保留这条草稿", w, c));
        Ok(id)
    })??;
    for _ in 0..180 {
        if cx.update(|c| {
            desk.read(c)
                .conversation
                .workspace()
                .and_then(|ws| ws.find(first))
                .is_some_and(|chat| !chat.is_busy())
        }) {
            break;
        }
        cx.background_executor()
            .timer(Duration::from_millis(20))
            .await;
    }
    main.update(cx, |_, w, c| -> gpui::Result<()> {
        let ws = workspace(desk, c)?;
        report.test(
            ws.active().draft == "保留这条草稿"
                && ws.active().messages.is_empty()
                && ws
                    .find(first)
                    .and_then(|chat| chat.messages.last())
                    .is_some_and(|msg| {
                        msg.status == Status::Complete && msg.text.contains("离线练习")
                    }),
            "late reply completes in the original thread and leaves the new draft alone",
        )?;
        draw(w, c);
        hit("chat-list-toggle", w, c)?;
        if !desk.read(c).chat.drawer && desk.read(c).chat.collapsed {
            hit("chat-list-toggle", w, c)?;
        }
        hit(("chat-select", first as usize), w, c)?;
        report.test(
            workspace(desk, c)?.active().id == first,
            "select previous conversation by pointer",
        )?;
        report.capture("chat-reply", w, c)?;
        hit("chat-manage", w, c)?;
        hit("chat-rename", w, c)?;
        let Some(Sheet::Rename(_, name)) = &desk.read(c).chat.sheet else {
            return Err(Error::other("rename form did not open").into());
        };
        name.clone().update(c, |f, c| f.set_value("月下练习", w, c));
        hit("chat-rename-save", w, c)?;
        report.test(
            workspace(desk, c)?.active().title == "月下练习",
            "rename selected conversation",
        )?;
        hit("chat-manage", w, c)?;
        hit("chat-delete", w, c)?;
        report.capture("chat-delete", w, c)?;
        hit("chat-cancel", w, c)?;
        report.test(
            workspace(desk, c)?.find(first).is_some(),
            "cancelled delete retains the thread",
        )?;
        hit("chat-manage", w, c)?;
        hit("chat-delete", w, c)?;
        hit("chat-confirm-delete", w, c)?;
        let ws = workspace(desk, c)?;
        report.test(
            ws.find(first).is_none() && ws.active().draft == "保留这条草稿",
            "confirmed deletion is scoped to the chosen thread",
        )?;
        hit("chat-back", w, c)?;
        report.test(
            !desk.read(c).chat.is_open() && desk.read(c).nav.page() == Page::Create,
            "back returns to canvas and conversation choices",
        )?;
        Ok(())
    })?
}
