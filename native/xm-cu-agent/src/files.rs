//! 看很多个程序文件时的两件事：哪些不去碰，到点了怎么停。

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::channel;
use std::time::{Duration, Instant};

/// 盘的最外面那一层，例如 `D:\\`。不是从一个盘符开始的（共享的那种）给 `None`。
pub fn drive_of(path: &str) -> Option<String> {
    let mut characters = path.chars();
    let (letter, colon, slash) = (characters.next()?, characters.next()?, characters.next()?);
    (letter.is_ascii_alphabetic() && colon == ':' && slash == '\\').then(|| format!("{letter}:\\"))
}

/// 插在这台电脑上的盘。数字是系统给的种类：2 是能拔的，3 是装在里面的，6 是拿内存当的。
/// 网上的盘可能半天没有回话，光盘要等它转起来，都不去读。
pub fn is_local_drive(kind: u32) -> bool {
    matches!(kind, 2 | 3 | 6)
}

/// 几个线程一起做，到点就走。做完的收下，正在做的不等它：给它的那个会说“到点了”，它自己尽快停。
pub fn in_time<T, R>(items: Vec<T>, workers: usize, limit: Duration, work: impl Fn(&T, &dyn Fn() -> bool) -> Option<R> + Send + Sync + 'static) -> Vec<(T, R)>
where
    T: Clone + Send + Sync + 'static,
    R: Send + 'static,
{
    let deadline = Instant::now() + limit;
    let workers = workers.min(items.len());
    let job = Arc::new((items, AtomicUsize::new(0), work));
    let (done, results) = channel();
    for _ in 0..workers {
        let (job, done) = (job.clone(), done.clone());
        std::thread::spawn(move || {
            let (items, next, work) = &*job;
            let late = || Instant::now() >= deadline;
            while !late() {
                let Some(item) = items.get(next.fetch_add(1, Ordering::Relaxed)) else { break };
                if let Some(result) = work(item, &late)
                    && done.send((item.clone(), result)).is_err()
                {
                    break;
                }
            }
        });
    }
    drop(done);
    let mut found = Vec::new();
    while let Ok(result) = results.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        found.push(result);
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_what_is_not_on_this_computer_alone() {
        assert_eq!(drive_of(r"D:\Stock\stock.exe").as_deref(), Some("D:\\"));
        for path in [r"\\server\share\stock.exe", r"\\?\UNC\server\share\stock.exe", "stock.exe", "D:stock.exe", ""] {
            assert_eq!(drive_of(path), None, "{path}");
        }
        assert_eq!((0..8).filter(|kind| is_local_drive(*kind)).collect::<Vec<_>>(), [2, 3, 6]);
    }

    #[test]
    fn does_not_wait_for_the_one_it_is_still_working_on() {
        let began = Instant::now();
        let stopped = Arc::new(AtomicUsize::new(0));
        let noticed = stopped.clone();
        let mut found = in_time((0..40).collect(), 4, Duration::from_millis(300), move |item: &u32, late| {
            match item {
                // One that cannot be stopped, one that notices, and one that comes to nothing.
                3 => std::thread::sleep(Duration::from_secs(5)),
                5 => {
                    while !late() {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    noticed.store(1, Ordering::SeqCst);
                    return None;
                }
                7 => return None,
                _ => {}
            }
            Some(item * 2)
        });
        assert!(began.elapsed() < Duration::from_secs(2));
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(stopped.load(Ordering::SeqCst), 1, "it was told that there is no time left");
        found.sort_unstable();
        assert_eq!(found, (0..40).filter(|item| ![3, 5, 7].contains(item)).map(|item| (item, item * 2)).collect::<Vec<_>>());
        assert!(in_time(Vec::<u32>::new(), 4, Duration::from_millis(50), |_, _| Some(())).is_empty());
    }
}
