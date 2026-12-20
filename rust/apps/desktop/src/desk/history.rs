//! This list never discovers CLI folders. Bytes come from explicit multi-select
//! or from the bundled demo. Switching sets only happens after a successful read.
use super::*;
mod export;
mod timeline;
mod view;
type Sources = std::collections::BTreeMap<[u8; 32], PathBuf>;

#[derive(Default)]
pub(super) struct Visible {
    positions: Vec<usize>,
    pub(super) total: usize,
    index: usize,
    pages: usize,
}
use std::path::PathBuf;
use xingmang_records::{self as records, Record, Role, Tool as Source};

const MAX_FILES: usize = 128;
const MAX_BATCH: usize = 64 * 1024 * 1024;

pub(super) struct History {
    pub input: Entity<InputState>,
    _changed: Subscription,
    items: Vec<Record>,
    example: bool,
    busy: bool,
    filter: Option<Source>,
    pub(super) body: bool,
    pub(super) visible: Visible,
    sources: Sources,
    pub(super) writing: bool,
    receipt: Option<([u8; 32], String)>,
    pub open: Option<usize>,
    expanded: bool,
    warning: Option<String>,
    generation: u64,
}
struct Batch {
    sources: Sources,
    items: Vec<Record>,
    skipped: usize,
    first_issue: Option<String>,
}
fn read_files(paths: Vec<PathBuf>) -> Batch {
    let mut out = Batch {
        sources: Sources::new(),
        items: Vec::new(),
        skipped: 0,
        first_issue: None,
    };
    let mut left = MAX_BATCH;
    if paths.len() > MAX_FILES {
        out.skipped = paths.len();
        out.first_issue = Some("每次最多选择 128 份备份，请分批打开。".into());
        return out;
    }
    for path in paths {
        let result = (|| {
            if !path
                .extension()
                .and_then(|s| s.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("jsonl") || ext.eq_ignore_ascii_case("json")
                })
            {
                return Err("请选择 JSON 或 JSONL 对话备份。".to_owned());
            }
            let bytes = xingmang_storage::read_limited(&path, left.min(records::MAX_INPUT_BYTES))
                .map_err(|_| "有文件无法读取或超过容量限制。".to_string())?;
            left = left.saturating_sub(bytes.len());
            records::parse(&bytes).map_err(|e| e.to_string())
        })();
        match result {
            Ok(r) => {
                out.sources.entry(r.source_id()).or_insert(path);
                out.items.push(r)
            }
            Err(msg) => {
                out.skipped += 1;
                out.first_issue.get_or_insert(msg);
            }
        }
    }
    records::dedup_sort(&mut out.items);
    out.sources
        .retain(|id, _| out.items.iter().any(|r| r.source_id() == *id));
    out
}

impl History {
    pub fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let input = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("标题、项目或模型")
                .validate(|v, _| v.chars().count() <= 100)
        });
        let changed = cx.subscribe_in(&input, w, |s, _, ev, _, c| {
            if matches!(ev, InputEvent::Change) {
                s.filter_changed(c)
            }
        });
        Self {
            input,
            _changed: changed,
            items: Vec::new(),
            example: false,
            busy: false,
            filter: None,
            body: false,
            visible: Visible::default(),
            sources: Sources::new(),
            writing: false,
            receipt: None,
            open: None,
            expanded: false,
            warning: None,
            generation: 0,
        }
    }
    pub fn searchable(&self) -> bool {
        !self.items.is_empty() && self.open.is_none()
    }
    // The home page uses the original indices, independent of the viewer's
    // search, pagination and selected tool. Never discover files on repaint.
    pub(super) fn recent(&self) -> &[Record] {
        if self.busy {
            return &[];
        }
        &self.items[..self.items.len().min(3)]
    }

    pub(super) fn examples(&self) -> bool {
        self.example
    }
    // Search only on committed changes. Moving the pointer must not scan
    // up to a hundred conversations on every repaint.
    fn refresh(&mut self, index: usize, cx: &App) {
        let page = records::page(
            &self.items,
            self.filter,
            self.input.read(cx).value().as_ref(),
            self.body,
            index,
        );
        let positions = page
            .items
            .into_iter()
            .filter_map(|r| self.items.iter().position(|entry| std::ptr::eq(r, entry)))
            .collect();
        self.visible = Visible {
            positions,
            total: page.total,
            index: page.index,
            pages: page.pages,
        };
        self.generation = self.generation.wrapping_add(1);
    }
}

impl Desk {
    fn history_top(&self) {
        self.scrolls[Page::History as usize].scroll_to_item(0)
    }
    pub(super) fn filter_changed(&mut self, cx: &mut Context<Self>) {
        self.history.open = None;
        self.history.refresh(0, cx);
        self.history_top();
        cx.notify()
    }
    fn replace_records(
        &mut self,
        items: Vec<Record>,
        example: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let h = &mut self.history;
        h.input.update(cx, |f, c| f.set_value("", w, c));
        h.items = items;
        h.sources.clear();
        h.receipt = None;
        h.example = example;
        h.warning = None;
        h.filter = None;
        h.body = false;
        h.expanded = false;
        self.filter_changed(cx);
        if self.nav.page() == Page::History && self.command.active.is_none() {
            w.focus(&self.focus, cx)
        }
    }
    pub(super) fn load_examples(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.history.busy || !self.history.items.is_empty() {
            return;
        }
        self.replace_records(records::demo(), true, w, cx)
    }
    pub(super) fn clear_records(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.history.busy {
            self.replace_records(Vec::new(), false, w, cx)
        }
    }
    #[cfg(feature = "ui-tests")]
    pub(super) fn check_failed_read(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.finish_batch(
            Batch {
                sources: Sources::new(),
                items: vec![],
                skipped: 1,
                first_issue: Some("读取失败".into()),
            },
            w,
            cx,
        );
    }
    fn finish_batch(&mut self, batch: Batch, w: &mut Window, cx: &mut Context<Self>) {
        self.history.busy = false;
        let replaced = !batch.items.is_empty();
        if replaced {
            self.replace_records(batch.items, false, w, cx);
            self.history.sources = batch.sources;
        }
        if let Some(why) = batch.first_issue {
            let suffix = if !replaced && !self.history.items.is_empty() {
                " 当前列表已保留。"
            } else {
                ""
            };
            self.history.warning = Some(format!("有 {} 份未读入。{why}{suffix}", batch.skipped));
        }
        cx.notify();
    }
    fn pick_records(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.history.busy || self.composing(cx) {
            return;
        }
        self.history.busy = true;
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("查看对话备份".into()),
        });
        cx.spawn_in(w, async move |this, cx| {
            let paths = match picker.await {
                Ok(Ok(Some(paths))) => paths,
                Ok(Ok(None)) => Vec::new(),
                _ => {
                    let _ = this.update_in(cx, |s, _, c| {
                        s.history.busy = false;
                        s.history.warning = Some("未能打开文件选择器，请稍后重试。".into());
                        c.notify()
                    });
                    return;
                }
            };
            if paths.is_empty() {
                let _ = this.update_in(cx, |s, _, c| {
                    s.history.busy = false;
                    c.notify()
                });
                return;
            }
            if this.upgrade().is_none() {
                return;
            }
            let batch = cx
                .background_executor()
                .spawn(async move { read_files(paths) })
                .await;
            let _ = this.update_in(cx, |s, w, c| s.finish_batch(batch, w, c));
        })
        .detach();
        cx.notify()
    }
    pub(super) fn show_record(&mut self, n: usize, w: &mut Window, cx: &mut Context<Self>) {
        if n >= self.history.items.len() || self.composing(cx) {
            return;
        }
        self.history.open = Some(n);
        self.history.expanded = false;
        self.history_top();
        w.focus(&self.focus, cx);
        cx.notify()
    }
}
