//! 把上面几块接成 `Desktop`。判断一概不在这里，只有“读到了什么”。

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HWND;
use xm_cu_agent::desktop::{Desktop, Element, Inserted, Picture, Unanswered};
use xm_cu_agent::files::in_time;
use xm_cu_agent::protocol::{Owner, Rect, Session, Window};
use xm_cu_agent::rules::blocked_program;
use xm_cu_agent::server::Watcher;

use super::controls::{Controls, Node};
use super::process::{ProcessFacts, inspect_process, is_on_this_computer};
use super::trust::{FileNames, Program, Signature, TrustCache};
use super::{capture, hooks, windows_list};

/// 列软件最多花这么久，主进程只等 5 秒。
const LISTING: Duration = Duration::from_millis(3_500);

pub struct SystemDesktop {
    watcher: Watcher,
    trust: TrustCache,
    /// 起不来就什么控件都读不出来，也就什么都不能操作。
    controls: Option<Controls>,
}

impl SystemDesktop {
    pub fn new(watcher: Watcher) -> SystemDesktop {
        SystemDesktop { watcher, trust: TrustCache::default(), controls: Controls::new().ok() }
    }

    fn describe(window: HWND, process: &ProcessFacts, names: FileNames, signature: Signature) -> Option<Window> {
        Some(Window {
            window_id: windows_list::to_id(window).to_string(),
            process_id: process.id,
            process_started_at: process.started_at.to_string(),
            executable_path: process.path.clone(),
            bundle_id: None,
            signer: signature.signer,
            signature_trusted: signature.trusted,
            digest: signature.digest,
            original_name: names.original_name,
            product_name: names.product_name,
            description: names.description,
            company_name: names.company_name,
            window_class: windows_list::class_of(window),
            title: windows_list::title_of(window),
            bounds: windows_list::bounds(window)?,
            elevated: process.elevated,
        })
    }
}

impl Desktop for SystemDesktop {
    type Node = Node;

    fn windows(&mut self) -> Vec<Window> {
        let began = Instant::now();
        let mut found = Vec::new();
        // 一个软件开着好几个窗口的，文件只开一次；名字、签名从同一次打开的读，读完一起关。
        let mut programs: HashMap<ProcessFacts, Arc<Program>> = HashMap::new();
        for window in windows_list::main_windows() {
            if began.elapsed() > LISTING {
                break;
            }
            let Some(process) = inspect_process(windows_list::process_of(window)) else { continue };
            if !is_on_this_computer(&process.path) {
                continue;
            }
            let program = match programs.entry(process.clone()) {
                Entry::Occupied(entry) => entry.get().clone(),
                Entry::Vacant(entry) => {
                    let Some(program) = Program::open(&process.path) else { continue };
                    entry.insert(Arc::new(program)).clone()
                }
            };
            let Some(described) = Self::describe(window, &process, program.names(), Signature::default()) else { continue };
            // 反正不给操作的不用验签名，验一个大文件要半秒。浏览器要认出来，好跟客户说清楚。
            let refused = blocked_program(&described, None).is_some_and(|group| group != "browser");
            found.push((described, process, refused));
        }
        programs.retain(|process, _| found.iter().any(|(_, shown, refused)| !refused && shown == process));
        let waiting: Vec<(ProcessFacts, Arc<Program>)> = programs.into_iter().collect();
        // 到点了还没验完的不等，那些软件这一次不列出来。
        for ((process, _), (names, signature)) in
            in_time(waiting, 4, LISTING.saturating_sub(began.elapsed()), |(_, program), late| program.signature(late).map(|signature| (program.names(), signature)))
        {
            self.trust.remember(process, names, signature);
        }
        found
            .into_iter()
            .filter_map(|(window, process, refused)| {
                if refused {
                    return Some(window);
                }
                let (_, signature) = self.trust.known(&process)?;
                Some(Window { signer: signature.signer, signature_trusted: signature.trusted, digest: signature.digest, ..window })
            })
            .collect()
    }

    fn window(&mut self, id: &str) -> Option<Window> {
        let window = windows_list::from_id(id)?;
        let process = inspect_process(windows_list::process_of(window))?;
        // 网上的盘列软件时就跳过了，走到这里的不会是它。
        if !is_on_this_computer(&process.path) {
            return None;
        }
        let (names, signature) = self.trust.read(&process);
        Self::describe(window, &process, names, signature)
    }

    fn bounds(&mut self, id: &str) -> Option<Rect> {
        windows_list::bounds(windows_list::from_id(id)?)
    }

    fn popup(&mut self, id: &str) -> Option<String> {
        windows_list::popup(windows_list::from_id(id)?).map(|window| windows_list::to_id(window).to_string())
    }

    fn foreground(&mut self, id: &str) -> Option<Owner> {
        windows_list::foreground(id.parse().ok()?)
    }

    fn owner_at(&mut self, id: &str, x: i32, y: i32) -> Option<Owner> {
        windows_list::owner_at(id.parse().ok()?, x, y)
    }

    fn session(&mut self) -> Session {
        windows_list::session()
    }

    fn minimized(&mut self, id: &str) -> bool {
        windows_list::from_id(id).is_none_or(windows_list::is_minimized)
    }

    fn child_classes(&mut self, id: &str) -> Option<Vec<String>> {
        Some(windows_list::children(windows_list::from_id(id)?)?.into_iter().map(windows_list::class_of).collect())
    }

    fn shows_page(&mut self, id: &str) -> Option<bool> {
        self.controls.as_ref()?.shows_page(windows_list::from_id(id)?)
    }

    fn shows_password(&mut self, id: &str) -> Option<bool> {
        self.controls.as_ref()?.shows_password(windows_list::from_id(id)?)
    }

    fn root(&mut self, id: &str) -> Option<Element<Node>> {
        self.controls.as_ref()?.root(windows_list::from_id(id)?)
    }

    fn children(&mut self, node: &Node) -> Option<Vec<Element<Node>>> {
        self.controls.as_ref()?.children(node)
    }

    fn parent(&mut self, node: &Node) -> Result<Option<Element<Node>>, Unanswered> {
        self.controls.as_ref().ok_or(Unanswered)?.parent(node)
    }

    fn wheel_follows_pointer(&mut self) -> bool {
        windows_list::wheel_follows_pointer()
    }

    fn refresh(&mut self, node: &Node) -> Option<Element<Node>> {
        self.controls.as_ref()?.refresh(node)
    }

    fn element_at(&mut self, x: i32, y: i32) -> Option<Element<Node>> {
        self.controls.as_ref()?.at(x, y)
    }

    fn focused(&mut self, process_id: u32) -> Option<Element<Node>> {
        self.controls.as_ref()?.focused(process_id)
    }

    fn same(&mut self, left: &Node, right: &Node) -> bool {
        self.controls.as_ref().is_some_and(|controls| controls.same(left, right))
    }

    fn within(&mut self, inner: &Node, outer: &Node) -> bool {
        self.controls.as_ref().is_some_and(|controls| controls.within(inner, outer))
    }

    fn host_directory(&mut self, process_id: u32) -> Option<String> {
        let path = inspect_process(process_id)?.path;
        path.rfind('\\').map(|end| path[..end].to_string())
    }

    fn watch(&mut self) -> bool {
        hooks::watch(&self.watcher)
    }

    fn capture(&mut self, windows: &[Window], maximum_edge: u32) -> Option<Picture> {
        let windows: Vec<HWND> = windows.iter().map(|window| windows_list::from_id(&window.window_id)).collect::<Option<_>>()?;
        capture::capture(&windows, maximum_edge)
    }

    fn bring_to_front(&mut self, id: &str) {
        if let Some(window) = windows_list::from_id(id) {
            windows_list::bring_to_front(window);
        }
    }

    fn focus(&mut self, node: &Node) -> bool {
        self.controls.as_ref().is_some_and(|controls| controls.focus(node))
    }

    fn insert_lines(&mut self, node: &Node, text: &str, replace: bool, still: &dyn Fn() -> bool) -> Inserted {
        self.controls.as_ref().map_or(Inserted::Unsupported, |controls| controls.insert_lines(node, text, replace, still))
    }
}
