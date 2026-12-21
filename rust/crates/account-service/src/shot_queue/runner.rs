use super::{Asset, Problem, Project, Queue, Stage, Ticket, Work};
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
    },
    thread,
    time::Duration,
};

enum Event {
    Progress(Ticket, Stage),
    Done(Ticket, Result<Asset, Problem>),
}

/// Run on a background controller, never the UI thread. It owns the mutable
/// project and serializes saves. Only the bounded clip workers overlap. The
/// host supplies an account/project-bound Videos instance, or an offline mock.
pub fn run(
    mut queue: Queue,
    project: &mut Project,
    stop: &AtomicBool,
    mut new_id: impl FnMut() -> String,
    mut save: impl FnMut(&Project) -> bool,
    mut on_change: impl FnMut(&Project, &Queue),
    perform: impl Fn(Work, &mut dyn FnMut(Stage)) -> Result<Asset, Problem> + Sync,
) -> Queue {
    thread::scope(|scope| {
        let (sender, reader) = mpsc::sync_channel(64);
        let perform = &perform;
        let mut stopping = false;
        while queue.busy() {
            if stop.load(Ordering::Acquire) && !stopping {
                queue.stop(project);
                stopping = true;
                on_change(project, &queue);
            }
            if let Some(mut work) = queue.next(project, &mut new_id) {
                if let Work::Save(ticket) = work {
                    let durable = save(project);
                    if stop.load(Ordering::Acquire) {
                        // A stop may arrive while the filesystem is blocked.
                        // Never release this ticket even if the write succeeded.
                        queue.stop(project);
                        stopping = true;
                        if !durable || !save(project) {
                            queue.failed_save(project);
                        }
                        on_change(project, &queue);
                        continue;
                    }
                    let Some(ready) = queue.saved(project, &ticket, durable) else {
                        on_change(project, &queue);
                        continue;
                    };
                    work = ready;
                }
                on_change(project, &queue);
                let ticket = work.ticket().clone();
                let worker_ticket = ticket.clone();
                let tx = sender.clone();
                let spawn = thread::Builder::new().spawn_scoped(scope, move || {
                    let send = matches!(work, Work::Send(..));
                    let result = if send && stop.load(Ordering::Acquire) {
                        Err(Problem::Stopped)
                    } else {
                        // Always return one terminal event, even if a worker
                        // unwinds. A send may have crossed the billing boundary.
                        catch_unwind(AssertUnwindSafe(|| {
                            perform(work, &mut |stage| {
                                let _ = tx.send(Event::Progress(worker_ticket.clone(), stage));
                            })
                        }))
                        .unwrap_or(Err(if send {
                            Problem::Unconfirmed
                        } else {
                            Problem::PollInterrupted
                        }))
                    };
                    let _ = tx.send(Event::Done(worker_ticket, result));
                });
                if spawn.is_err() {
                    queue.finish(project, &ticket, Err(Problem::Busy));
                    if !save(project) {
                        queue.failed_save(project);
                    }
                    on_change(project, &queue);
                }
                continue;
            }
            if queue.running.is_empty() {
                on_change(project, &queue);
                continue;
            }
            match reader.recv_timeout(Duration::from_millis(50)) {
                Ok(Event::Progress(ticket, stage)) => queue.progress(project, &ticket, stage),
                Ok(Event::Done(ticket, result)) => {
                    queue.finish(project, &ticket, result);
                    if !save(project) {
                        queue.failed_save(project);
                    }
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => unreachable!("controller retains a sender"),
            }
            on_change(project, &queue);
        }
    });
    queue
}
