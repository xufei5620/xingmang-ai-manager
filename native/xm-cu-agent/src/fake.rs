//! 编出来的假桌面：窗口、控件都是一张表，点和打字只是改表、记一笔。不碰系统，只给用例和 `examples/dry.rs` 用。

use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use serde::Deserialize;

use crate::desktop::{Desktop, Element, Event, Hands, Holder, Inserted, Picture, Unanswered};
use crate::keys::Key;
use crate::protocol::{Owner, Rect, Role, Session, Window};
use crate::server::Watcher;
use crate::watch::Own;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FakeControl {
    pub id: u32,
    #[serde(default)]
    pub parent: Option<u32>,
    /// 不写就是第一个窗口的。
    #[serde(default)]
    pub window: Option<String>,
    pub role: Role,
    pub name: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub bounds: Option<Rect>,
    /// 能一次写进好几行。
    #[serde(default)]
    pub takes_lines: bool,
    /// 光标进不去。
    #[serde(default)]
    pub refuses_focus: bool,
    /// 装字的框，里面写着什么问不出来。输入框、正文没写内容的也一样。
    #[serde(default)]
    pub unreadable: bool,
    #[serde(default)]
    pub holder: Holder,
    /// 窗口标题栏上系统自己的那个关闭按钮。
    #[serde(default)]
    pub title_bar: bool,
    /// 问它里面有什么，不回话。
    #[serde(default)]
    pub silent: bool,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct World {
    pub windows: Vec<Window>,
    #[serde(default)]
    pub popup: Option<Window>,
    #[serde(default)]
    pub foreground: Option<Owner>,
    /// 盖在上面的别人的窗口。
    #[serde(default)]
    pub cover: Option<(Rect, Owner)>,
    #[serde(default = "unlocked")]
    pub session: Session,
    #[serde(default)]
    pub minimized: bool,
    /// 最小化之前在哪，带到最前面时放回这里。
    #[serde(default)]
    pub restores_to: Option<Rect>,
    #[serde(default = "nothing")]
    pub classes: Option<Vec<String>>,
    #[serde(default = "no")]
    pub page: Option<bool>,
    #[serde(default = "no")]
    pub password: Option<bool>,
    pub controls: Vec<FakeControl>,
    #[serde(default)]
    pub focused: Option<u32>,
    #[serde(default = "own")]
    pub host_directory: Option<String>,
    #[serde(default = "yes")]
    pub can_watch: bool,
    /// 下一次只收下这么几个。
    #[serde(default)]
    pub accepts: Option<usize>,
    #[serde(default)]
    pub modifier: bool,
    /// 看着鼠标键盘的那个再也看不见东西了，它自己不知道。
    #[serde(default)]
    pub deaf: bool,
    /// 滚轮转的是鼠标正下面的，不是光标所在的。
    #[serde(default = "yes")]
    pub wheel_follows_pointer: bool,
    /// 按下一个键以前等多久。真的系统快得多，这里放慢了才停得在两下中间。
    #[serde(default)]
    pub key_ms: u64,
    /// 窗口里属于别的进程的一块。
    #[serde(default)]
    pub guest: Option<(Rect, u32)>,
    /// 能不能把窗口带到最前面。
    #[serde(default = "yes")]
    pub comes_to_front: bool,
    #[serde(default)]
    pub picture_bytes: usize,
    /// 做过什么，一件一行。
    #[serde(default)]
    pub journal: Vec<String>,
    #[serde(default)]
    pub journal_file: Option<PathBuf>,
    #[serde(skip)]
    pub cursor: (i32, i32),
    #[serde(skip)]
    selected: bool,
    #[serde(skip)]
    held: Vec<Key>,
    #[serde(skip)]
    pub buttons_down: u32,
    #[serde(skip)]
    pub units_down: u32,
}

fn unlocked() -> Session {
    Session::Unlocked
}

fn nothing() -> Option<Vec<String>> {
    Some(Vec::new())
}

fn no() -> Option<bool> {
    Some(false)
}

fn own() -> Option<String> {
    Some(r"D:\Apps\XingMang".into())
}

impl World {
    fn main(&self) -> &Window {
        &self.windows[0]
    }

    fn window_id<'a>(&'a self, control: &'a FakeControl) -> &'a str {
        control.window.as_deref().unwrap_or(&self.main().window_id)
    }

    pub fn control(&mut self, id: u32) -> &mut FakeControl {
        self.controls.iter_mut().find(|control| control.id == id).expect("用例里没有这个控件")
    }

    fn note(&mut self, line: String) {
        if let Some(file) = &self.journal_file {
            let written = std::fs::OpenOptions::new().create(true).append(true).open(file).and_then(|mut file| writeln!(file, "{line}"));
            written.expect("假桌面的记录写不进去");
        }
        self.journal.push(line);
    }

    fn at(&self, x: i32, y: i32) -> Option<&FakeControl> {
        let top = self.popup.as_ref().filter(|popup| popup.bounds.contains(x, y)).map_or(&self.main().window_id, |popup| &popup.window_id);
        self.controls.iter().rev().find(|control| self.window_id(control) == top && control.bounds.is_some_and(|bounds| bounds.contains(x, y)))
    }

    fn write(&mut self, text: &str) {
        let Some(id) = self.focused else { return };
        let fresh = std::mem::take(&mut self.selected);
        let control = self.control(id);
        let value = control.value.get_or_insert_default();
        if fresh {
            value.clear();
        }
        value.push_str(text);
    }

    fn element(&self, control: &FakeControl) -> Element<u32> {
        Element {
            node: control.id,
            role: control.role,
            name: control.name.clone(),
            value: control.value.clone(),
            unreadable: control.unreadable || (matches!(control.role, Role::Edit | Role::Document) && control.value.is_none()),
            holder: control.holder,
            title_bar: control.title_bar,
            enabled: control.enabled,
            focused: self.focused == Some(control.id),
            bounds: control.bounds,
        }
    }
}

/// 每问一样之前叫一次，用例在这里中途改世界。
pub type Hook = Box<dyn FnMut(&str, &mut World) + Send>;

#[derive(Clone)]
pub struct Shared {
    world: Arc<Mutex<World>>,
    hook: Arc<Mutex<Option<Hook>>>,
    /// 外面改了这个文件，下一次看窗口就是新的。后一个是上次读到的。
    source: Option<(PathBuf, String)>,
    /// 看着鼠标键盘的那个。真的那一份是系统钩子，这里在每一下之前直接问它。
    watcher: Arc<OnceLock<Watcher>>,
}

impl Shared {
    pub fn new(world: World) -> Shared {
        Shared { world: Arc::new(Mutex::new(world)), hook: Arc::default(), source: None, watcher: Arc::default() }
    }

    pub fn from_file(path: PathBuf) -> Shared {
        let text = read_text(&path);
        let world = parse_world(&text);
        Shared { source: Some((path, text)), ..Shared::new(world) }
    }

    pub fn lock(&self) -> MutexGuard<'_, World> {
        self.world.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn before(&self, hook: impl FnMut(&str, &mut World) + Send + 'static) {
        *self.hook.lock().unwrap() = Some(Box::new(hook));
    }

    /// 不叫这个就没有人看着，送出去的每一下都直接到。
    pub fn watched_by(&self, watcher: Watcher) {
        let _ = self.watcher.set(watcher);
    }

    fn enter(&self, what: &str) -> MutexGuard<'_, World> {
        let mut world = self.lock();
        if let Some(hook) = self.hook.lock().unwrap().as_mut() {
            hook(what, &mut world);
        }
        world
    }
}

fn read_text(path: &std::path::Path) -> String {
    std::fs::read_to_string(path).expect("假桌面的文件读不出来")
}

fn parse_world(text: &str) -> World {
    serde_json::from_str(text).unwrap_or_else(|error| panic!("假桌面的文件写得不对：{error}"))
}

pub struct FakeDesktop(pub Shared);

impl FakeDesktop {
    fn read_again(&mut self) {
        let Some((path, before)) = &mut self.0.source else { return };
        let text = read_text(path);
        if text == *before {
            return;
        }
        let fresh = parse_world(&text);
        *before = text;
        let mut world = self.0.world.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *world = World { journal: std::mem::take(&mut world.journal), ..fresh };
    }
}

impl Desktop for FakeDesktop {
    type Node = u32;

    fn windows(&mut self) -> Vec<Window> {
        self.read_again();
        self.0.enter("windows").windows.clone()
    }

    fn window(&mut self, id: &str) -> Option<Window> {
        self.read_again();
        let world = self.0.enter("window");
        world.windows.iter().chain(&world.popup).find(|window| window.window_id == id).cloned()
    }

    fn bounds(&mut self, id: &str) -> Option<Rect> {
        let world = self.0.enter("bounds");
        world.windows.iter().chain(&world.popup).find(|window| window.window_id == id).map(|window| window.bounds)
    }

    fn popup(&mut self, _id: &str) -> Option<String> {
        self.0.enter("popup").popup.as_ref().map(|popup| popup.window_id.clone())
    }

    fn foreground(&mut self, _id: &str) -> Option<Owner> {
        self.0.enter("foreground").foreground.clone()
    }

    fn owner_at(&mut self, _id: &str, x: i32, y: i32) -> Option<Owner> {
        let world = self.0.enter("owner_at");
        if let Some((_, owner)) = world.cover.as_ref().filter(|(bounds, _)| bounds.contains(x, y)) {
            return Some(owner.clone());
        }
        let main = world.main();
        if let Some((_, process_id)) = world.guest.as_ref().filter(|(bounds, _)| bounds.contains(x, y)) {
            return Some(Owner { window_id: main.window_id.clone(), process_id: *process_id });
        }
        let shown = world.popup.iter().chain(std::iter::once(main)).find(|window| window.bounds.contains(x, y))?;
        Some(Owner { window_id: main.window_id.clone(), process_id: shown.process_id })
    }

    fn session(&mut self) -> Session {
        self.0.enter("session").session
    }

    fn minimized(&mut self, _id: &str) -> bool {
        self.0.enter("minimized").minimized
    }

    fn child_classes(&mut self, _id: &str) -> Option<Vec<String>> {
        self.0.enter("child_classes").classes.clone()
    }

    fn shows_page(&mut self, _id: &str) -> Option<bool> {
        self.0.enter("shows_page").page
    }

    fn shows_password(&mut self, id: &str) -> Option<bool> {
        let world = self.0.enter("shows_password");
        let shown = world.controls.iter().any(|control| control.role == Role::Password && world.window_id(control) == id);
        if shown { Some(true) } else { world.password }
    }

    fn root(&mut self, id: &str) -> Option<Element<u32>> {
        let world = self.0.enter("root");
        world.controls.iter().find(|control| control.parent.is_none() && world.window_id(control) == id).map(|control| world.element(control))
    }

    fn children(&mut self, node: &u32) -> Option<Vec<Element<u32>>> {
        let world = self.0.enter("children");
        if world.controls.iter().any(|control| control.id == *node && control.silent) {
            return None;
        }
        Some(world.controls.iter().filter(|control| control.parent == Some(*node)).map(|control| world.element(control)).collect())
    }

    /// 装着它的那个编号不存在的，就当对方没有回话。
    fn parent(&mut self, node: &u32) -> Result<Option<Element<u32>>, Unanswered> {
        let world = self.0.enter("parent");
        let control = world.controls.iter().find(|control| control.id == *node).ok_or(Unanswered)?;
        let Some(parent) = control.parent else { return Ok(None) };
        world.controls.iter().find(|control| control.id == parent).map(|control| Some(world.element(control))).ok_or(Unanswered)
    }

    fn wheel_follows_pointer(&mut self) -> bool {
        self.0.lock().wheel_follows_pointer
    }

    fn refresh(&mut self, node: &u32) -> Option<Element<u32>> {
        let world = self.0.enter("refresh");
        world.controls.iter().find(|control| control.id == *node).map(|control| world.element(control))
    }

    fn element_at(&mut self, x: i32, y: i32) -> Option<Element<u32>> {
        let world = self.0.enter("element_at");
        world.at(x, y).map(|control| world.element(control))
    }

    fn focused(&mut self, _process_id: u32) -> Option<Element<u32>> {
        let world = self.0.enter("focused");
        world.controls.iter().find(|control| Some(control.id) == world.focused).map(|control| world.element(control))
    }

    fn same(&mut self, left: &u32, right: &u32) -> bool {
        left == right
    }

    fn within(&mut self, inner: &u32, outer: &u32) -> bool {
        let world = self.0.lock();
        let mut at = Some(*inner);
        while let Some(id) = at {
            if id == *outer {
                return true;
            }
            at = world.controls.iter().find(|control| control.id == id).and_then(|control| control.parent);
        }
        false
    }

    fn host_directory(&mut self, _process_id: u32) -> Option<String> {
        self.0.lock().host_directory.clone()
    }

    fn watch(&mut self) -> bool {
        self.0.lock().can_watch
    }

    fn capture(&mut self, windows: &[Window], maximum_edge: u32) -> Option<Picture> {
        let world = self.0.enter("capture");
        let area = windows.iter().map(|window| window.bounds).reduce(|left, right| left.union(&right))?;
        if world.picture_bytes == 0 {
            return None;
        }
        // 一半大小：图里的位置要乘回去才是屏幕上的。
        let (width, height) = (area.width as u32 / 2, area.height as u32 / 2);
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        bytes.resize(world.picture_bytes.max(8), 0);
        Some(Picture { area, width: width.min(maximum_edge), height: height.min(maximum_edge), mime_type: "image/png", bytes })
    }

    fn bring_to_front(&mut self, _id: &str) {
        let mut world = self.0.enter("bring_to_front");
        if world.comes_to_front {
            if let Some(bounds) = world.restores_to.take() {
                world.windows[0].bounds = bounds;
                world.minimized = false;
            }
            let main = world.main();
            world.foreground = Some(Owner { window_id: main.window_id.clone(), process_id: main.process_id });
        }
    }

    fn focus(&mut self, node: &u32) -> bool {
        let mut world = self.0.enter("focus");
        if world.control(*node).refuses_focus {
            return false;
        }
        world.focused = Some(*node);
        world.selected = false;
        true
    }

    fn insert_lines(&mut self, node: &u32, text: &str, replace: bool, still: &dyn Fn() -> bool) -> Inserted {
        let mut world = self.0.enter("insert_lines");
        let control = world.control(*node);
        if !control.takes_lines {
            return Inserted::Unsupported;
        }
        if !still() {
            return Inserted::Stopped;
        }
        let value = control.value.get_or_insert_default();
        if replace {
            value.clear();
        }
        value.push_str(text);
        let line = format!("insert {:?} into {}", text, control.name);
        world.note(line);
        Inserted::Done
    }
}

pub struct FakeHands(pub Shared);

impl Hands for FakeHands {
    fn send(&mut self, events: &[Event]) -> usize {
        let mut world = self.0.enter("send");
        let taken = world.accepts.take().unwrap_or(events.len()).min(events.len());
        let key_time = std::time::Duration::from_millis(world.key_ms);
        drop(world);
        for event in &events[..taken] {
            if matches!(event, Event::Key { down: true, .. }) {
                std::thread::sleep(key_time);
            }
            // 每一下按下去之前也停一次：真的系统里，这中间也可能有别的事。
            let mut world = if event.is_press() { self.0.enter("press") } else { self.0.lock() };
            let (x, y) = world.cursor;
            let own = match event {
                Event::Move { .. } => Own::Move,
                _ if !event.is_press() => Own::Release,
                Event::Button { .. } | Event::Wheel { .. } => Own::PressAt { x, y },
                _ => Own::Press,
            };
            if world.deaf || self.0.watcher.get().is_none_or(|watcher| watcher.lets_own_through(own)) {
                apply(&mut world, event);
            }
        }
        taken
    }

    fn modifier_held(&mut self) -> bool {
        self.0.lock().modifier
    }
}

fn apply(world: &mut World, event: &Event) {
    match *event {
        Event::Move { x, y } => world.cursor = (x, y),
        Event::Button { down } => {
            // 按下的那一半可能吞掉了，松开的照样会来。
            world.buttons_down = if down { world.buttons_down + 1 } else { world.buttons_down.saturating_sub(1) };
            if !down {
                return;
            }
            let (x, y) = world.cursor;
            let hit = world.at(x, y).map(|control| (control.id, control.name.clone(), control.role, control.refuses_focus));
            world.note(format!("click {}", hit.as_ref().map_or("nothing", |(_, name, _, _)| name)));
            if let Some((id, _, role, false)) = hit
                && matches!(role, Role::Edit | Role::Document | Role::ComboBox | Role::Cell | Role::DataItem | Role::Spinner)
            {
                world.focused = Some(id);
                // 点一下格子就是选中整格，点输入框只是放光标。
                world.selected = matches!(role, Role::Cell | Role::DataItem);
            }
        }
        Event::Wheel { amount, sideways } => {
            let (x, y) = world.cursor;
            world.note(format!("wheel {amount}{} at {x},{y}", if sideways { " sideways" } else { "" }));
        }
        Event::Key { key, down: false } => world.held.retain(|held| *held != key),
        Event::Key { key, down: true } => {
            if matches!(key, Key::Ctrl | Key::Shift) {
                world.held.push(key);
                return;
            }
            let keys: Vec<String> = world.held.iter().chain([&key]).map(|key| format!("{key:?}").to_lowercase()).collect();
            let keys = keys.join("+");
            match keys.as_str() {
                "shift+end" | "ctrl+a" => world.selected = true,
                "delete" if world.selected => world.write(""),
                _ => world.selected = false,
            }
            world.note(format!("press {keys}"));
        }
        Event::Unit { down: false, .. } => world.units_down = world.units_down.saturating_sub(1),
        Event::Unit { unit, down: true } => {
            world.units_down += 1;
            let text = char::from_u32(u32::from(unit)).unwrap_or('\u{fffd}').to_string();
            world.write(&text);
            match world.journal.last_mut().filter(|line| line.starts_with("type ")) {
                Some(line) if world.journal_file.is_none() => line.push_str(&text),
                _ => world.note(format!("type {text}")),
            }
        }
    }
}

impl World {
    /// 有没有哪个键、哪个鼠标键还按着。
    pub fn holds_anything(&self) -> bool {
        !self.held.is_empty() || self.buttons_down != 0 || self.units_down != 0
    }
}
