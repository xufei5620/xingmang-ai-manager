//! Drive the same native controls as a user, without touching the OS clipboard.
use super::*;
use crate::{
    desk::checks::{Report, hit, key},
    probe::draw,
};

pub(in crate::desk::account) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let go = |action, w: &mut Window, c: &mut App| {
        desk.update(c, |s, c| s.account_do(Do::Tasks(action), w, c));
        draw(w, c);
    };
    if desk.read(c).account.realm != Realm::Xingmang {
        go(Action::Open, w, c);
        return report.test(
            !desk.read(c).account.tasks.active(),
            "no task list for a legacy login",
        );
    }
    let owner = desk
        .read(c)
        .account
        .profile()
        .ok_or(Failure::SessionLost)?
        .account;
    hit("usage-tasks", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.tasks.active()
            && !a.prices.active()
            && a.notice.is_none()
            && a.tasks.loaded(owner).is_some_and(|p| {
                p.page == 1
                    && p.page_size == 20
                    && p.tasks.len() == 20
                    && p.total > 20
                    && p.tasks[0].status == "SUCCESS"
                    && p.tasks[1].status == "IN_PROGRESS"
                    && p.tasks.iter().any(|row| row.status_label() == "待确认")
            }),
        "load the current account's tasks without notifying for existing results",
    )?;
    report.capture("generation-tasks", w, c)?;
    hit("tasks-refresh", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.notice.is_some_and(|s| s.contains("生成任务已完成"))
            && a.tasks
                .loaded(owner)
                .is_some_and(|p| p.tasks[1].status == "SUCCESS"),
        "an observed task completion produces a workbench notice",
    )?;
    hit("tasks-refresh", w, c)?;
    report.test(
        desk.read(c).account.notice.is_none(),
        "refresh does not repeat a task notice",
    )?;
    hit(("tasks-row", 0usize), w, c)?;
    let state = &desk.read(c).account.tasks;
    let item = state.selected(owner).ok_or(Failure::Stale)?;
    report.test(
        state
            .copy_value(owner, Action::CopyResult(item.id))
            .is_some_and(|url| url.starts_with("https://results.example.test/"))
            && state.copy_value(owner, Action::CopyId(item.id)) == Some(item.task_id.as_str())
            && state
                .copy_value(owner, Action::CopyResult(item.id + 1))
                .is_none(),
        "task detail exposes only the selected sample result to the copy action",
    )?;
    report.capture("generation-detail", w, c)?;
    key("escape", w, c);
    report.test(
        !desk.read(c).account.tasks.nested(),
        "escape returns from a task detail",
    )?;
    hit(("tasks-size", 10usize), w, c)?;
    hit("tasks-next", w, c)?;
    report.test(
        desk.read(c)
            .account
            .tasks
            .loaded(owner)
            .is_some_and(|p| p.page == 2 && p.page_size == 10),
        "task pagination and size are independent of the calls list",
    )?;
    hit(("tasks-row", 0usize), w, c)?;
    report.test(
        desk.read(c)
            .account
            .tasks
            .selected(owner)
            .is_some_and(|row| row.id == 11),
        "task detail follows the newly loaded page",
    )?;
    hit("tasks-close", w, c)?;
    hit(("tasks-quick", 6usize), w, c)?;
    report.test(
        desk.read(c).account.tasks.loaded(owner).is_some_and(|p| {
            p.page == 1 && !p.tasks.is_empty() && p.tasks.iter().all(|row| row.status == "FAILURE")
        }),
        "quick task status applies to the first page",
    )?;
    hit("tasks-clear", w, c)?;
    hit("tasks-filter", w, c)?;
    let form = desk
        .read(c)
        .account
        .tasks
        .editor
        .as_ref()
        .ok_or(Failure::Stale)?;
    let [start, end, platform, task_id, action] = [
        form.start.clone(),
        form.end.clone(),
        form.platform.clone(),
        form.task_id.clone(),
        form.action.clone(),
    ];
    let fill = |field: &Entity<InputState>, value: &'static str, w: &mut Window, c: &mut App| {
        field.update(c, |f, c| f.set_value(value, w, c));
        draw(w, c);
    };
    fill(&start, "2026-02-30", w, c);
    go(Action::Apply, w, c);
    let a = &desk.read(c).account;
    report.test(
        a.notice == Some(Failure::InvalidUsageFilter.message()) && a.tasks.editor.is_some(),
        "an invalid local date leaves task filters available for correction",
    )?;
    fill(&start, "2020-01-01 08:30", w, c);
    fill(&end, "2099-12-31", w, c);
    fill(&platform, "image", w, c);
    fill(&action, "GENERATE", w, c);
    fill(&task_id, "demo-71-001", w, c);
    hit(("tasks-status", 5usize), w, c)?;
    report.capture("generation-filters", w, c)?;
    hit("tasks-apply", w, c)?;
    report.test(
        desk.read(c).account.tasks.loaded(owner).is_some_and(|p| {
            p.total == 1
                && p.tasks.len() == 1
                && p.tasks[0].id == 1
                && p.filters.start == "2020-01-01T08:30"
                && p.filters.end == "2099-12-31"
                && p.filters.platform == "image"
                && p.filters.action == "GENERATE"
                && p.filters.task_id == "demo-71-001"
                && p.filters.status == "SUCCESS"
        }),
        "all six task filters reach the account service together",
    )?;
    hit(("tasks-quick", 6usize), w, c)?;
    report.test(
        desk.read(c)
            .account
            .tasks
            .loaded(owner)
            .is_some_and(|p| p.total == 0 && p.filters.task_id == "demo-71-001"),
        "quick status preserves other task filters on an empty result",
    )?;
    hit("tasks-clear", w, c)?;
    // Exercise the worker boundary without launching a network request. A
    // stale expiry must neither sign out this login nor consume a newer read.
    let a = &desk.read(c).account;
    let generation = a.generation;
    let ticket = Arc::new(());
    let (handle, _) = a
        .session
        .as_ref()
        .ok_or(Failure::SessionLost)?
        .generation_tasks()?;
    let next = a
        .tasks
        .page_action(owner, Action::Page(2))
        .ok_or(Failure::Stale)?;
    desk.update(c, |s, c| {
        s.account.tasks.pending = Some(Pending {
            ticket: ticket.clone(),
            _handle: handle,
            query: next,
        });
        s.finish_tasks(generation, Arc::new(()), Err(Failure::SessionLost), w, c);
        s.finish_tasks(
            generation.wrapping_sub(1),
            ticket.clone(),
            Err(Failure::SessionLost),
            w,
            c,
        );
    });
    let a = &desk.read(c).account;
    report.test(
        a.profile().is_some_and(|p| p.account == owner)
            && a.tasks
                .pending
                .as_ref()
                .is_some_and(|pending| Arc::ptr_eq(&pending.ticket, &ticket)),
        "expired task reads cannot sign out the current login or consume its request",
    )?;
    desk.update(c, |s, c| {
        s.finish_tasks(generation, ticket, Err(Failure::Timeout), w, c);
    });
    hit("tasks-retry", w, c)?;
    report.test(
        desk.read(c)
            .account
            .tasks
            .loaded(owner)
            .is_some_and(|p| p.page == 2 && p.page_size == 10)
            && desk.read(c).account.tasks.failed.is_none(),
        "retry reloads the failed task page rather than the last successful page",
    )?;
    hit("usage-list", w, c)?;
    go(Action::Detail(1), w, c);
    let state = &desk.read(c).account.tasks;
    report.test(
        !state.active() && !state.nested() && state.pending.is_none(),
        "hidden task controls cannot select a stale row",
    )
}
