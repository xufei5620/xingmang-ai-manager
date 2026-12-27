//! 读控件，走系统的 UI Automation。对方软件可能很慢、可能卡死，所以每次问都有时限，问不到就是“读不出来”。

use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Accessibility::{
    CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationCacheRequest, IUIAutomationCondition, IUIAutomationElement, IUIAutomationTreeWalker, TreeScope_Children, TreeScope_Subtree,
    UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId, UIA_DocumentControlTypeId, UIA_FrameworkIdPropertyId, UIA_HasKeyboardFocusPropertyId, UIA_IsEnabledPropertyId,
    UIA_IsGridItemPatternAvailablePropertyId, UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId, UIA_IsValuePatternAvailablePropertyId, UIA_NamePropertyId, UIA_NativeWindowHandlePropertyId,
    UIA_PROPERTY_ID, UIA_ProcessIdPropertyId, UIA_ValueIsReadOnlyPropertyId, UIA_ValueValuePropertyId,
};
use windows::core::{BSTR, Interface, Result};
use xm_cu_agent::desktop::{Element, Inserted, Unanswered};
use xm_cu_agent::protocol::{Rect, Role};
use xm_cu_agent::roles::{Facts, holder_of, is_system_close, is_unreadable, role_of};

use super::native_edit::{NativeEdit, insert_lines, inspect_edit, read_text};
use super::windows_list::children;

/// 问一次最多等这么久。
const ANSWER_MS: u32 = 2_000;
/// 往上找爸爸最多找这么多层。
const MAX_PARENTS: usize = 60;
/// 名字、内容太长的先截一刀，协议里还会再截。
const MAX_TEXT: usize = 8_000;

/// 浏览器那几家自己报的界面库名字。
const PAGE_FRAMEWORKS: [&str; 4] = ["Chrome", "Gecko", "InternetExplorer", "MicrosoftEdge"];

pub type Node = IUIAutomationElement;

/// 只能在建它的那个线程里用。
pub struct Controls {
    automation: IUIAutomation,
    cache: IUIAutomationCacheRequest,
    all: IUIAutomationCondition,
    parents: IUIAutomationTreeWalker,
    password: IUIAutomationCondition,
    page: IUIAutomationCondition,
}

impl Controls {
    pub fn new() -> Result<Controls> {
        // SAFETY: 这个线程只干这一件事，第一次用之前叫一次；线程跟着程序一起结束，不用反着叫。
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok()?;
        // SAFETY: 系统自带的组件，参数都是固定的；下面每一步都看成没成。
        unsafe {
            let automation: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
            let timed: IUIAutomation2 = automation.cast()?;
            timed.SetConnectionTimeout(ANSWER_MS)?;
            timed.SetTransactionTimeout(ANSWER_MS)?;
            let cache = automation.CreateCacheRequest()?;
            for property in [
                UIA_ControlTypePropertyId,
                UIA_NamePropertyId,
                UIA_IsEnabledPropertyId,
                UIA_HasKeyboardFocusPropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_IsOffscreenPropertyId,
                UIA_IsPasswordPropertyId,
                UIA_NativeWindowHandlePropertyId,
                UIA_ProcessIdPropertyId,
                UIA_IsValuePatternAvailablePropertyId,
                UIA_ValueIsReadOnlyPropertyId,
                UIA_IsGridItemPatternAvailablePropertyId,
            ] {
                cache.AddProperty(property)?;
            }
            let is = |property: UIA_PROPERTY_ID, value: VARIANT| automation.CreatePropertyCondition(property, &value);
            let on_screen = is(UIA_IsOffscreenPropertyId, VARIANT::from(false))?;
            let password = automation.CreateAndCondition(&is(UIA_IsPasswordPropertyId, VARIANT::from(true))?, &on_screen)?;
            let mut browser = is(UIA_FrameworkIdPropertyId, VARIANT::from(PAGE_FRAMEWORKS[0]))?;
            for name in &PAGE_FRAMEWORKS[1..] {
                browser = automation.CreateOrCondition(&browser, &is(UIA_FrameworkIdPropertyId, VARIANT::from(*name))?)?;
            }
            let document = is(UIA_ControlTypePropertyId, VARIANT::from(UIA_DocumentControlTypeId.0))?;
            let page = automation.CreateAndCondition(&automation.CreateAndCondition(&document, &browser)?, &on_screen)?;
            Ok(Controls { cache, all: automation.ControlViewCondition()?, parents: automation.ControlViewWalker()?, password, page, automation })
        }
    }

    fn describe(&self, node: Node) -> Option<Element<Node>> {
        // SAFETY: `node` 是带着这几样一起读回来的，下面只是把读好的取出来，不再问对方。
        let (facts, name, enabled, focused, bounds, edit, has_value) = unsafe {
            let read = |property| node.GetCachedPropertyValue(property).ok();
            let flag = |property| read(property).and_then(|value| bool::try_from(&value).ok());
            let edit = node.CachedNativeWindowHandle().ok().and_then(inspect_edit);
            let has_value = flag(UIA_IsValuePatternAvailablePropertyId) == Some(true);
            let facts = Facts {
                control_type: node.CachedControlType().ok()?.0,
                // 读不出来是不是密码框，当成是。
                password: node.CachedIsPassword().map_or(true, |password| password.as_bool()) || edit.is_some_and(|edit| edit.password),
                read_only: match edit {
                    Some(edit) => Some(edit.read_only),
                    None => has_value.then(|| flag(UIA_ValueIsReadOnlyPropertyId)).flatten(),
                },
                native_lines: edit.is_some_and(|edit| edit.lines),
                grid_item: flag(UIA_IsGridItemPatternAvailablePropertyId) == Some(true),
            };
            let on_screen = node.CachedIsOffscreen().is_ok_and(|hidden| !hidden.as_bool());
            let bounds = node.CachedBoundingRectangle().ok().filter(|_| on_screen).and_then(to_rect);
            let focused = node.CachedHasKeyboardFocus().is_ok_and(|focused| focused.as_bool());
            (facts, node.CachedName().unwrap_or_default(), node.CachedIsEnabled().is_ok_and(|enabled| enabled.as_bool()), focused, bounds, edit, has_value)
        };
        let role = role_of(&facts);
        let value = if role == Role::Password { None } else { self.read_value(&node, edit.as_ref(), has_value) };
        let name = cut(&name);
        let title_bar = is_system_close(role, &name, || self.type_around(&node));
        // 它关的是窗口，不是哪张单子，所以照它画的样子叫“×”。
        let name = if title_bar { "×".into() } else { name };
        let unreadable = is_unreadable(facts.control_type, role, value.as_deref());
        let holder = holder_of(facts.control_type);
        Some(Element { role, name, value, unreadable, holder, title_bar, enabled, focused, bounds, node })
    }

    /// 装着它的那一个是哪一种，读不到给 `None`。
    fn type_around(&self, node: &Node) -> Option<i32> {
        // SAFETY: 只读，有时限；取的是跟着一起读回来的那一样。
        unsafe { self.parents.GetParentElementBuildCache(node, &self.cache).ok()?.CachedControlType() }.ok().map(|kind| kind.0)
    }

    /// 内容单独问，先认清不是密码框。
    fn read_value(&self, node: &Node, edit: Option<&NativeEdit>, has_value: bool) -> Option<String> {
        if !has_value {
            return edit.and_then(read_text);
        }
        // SAFETY: 只读，有时限。
        let value = unsafe { node.GetCurrentPropertyValue(UIA_ValueValuePropertyId) }.ok()?;
        BSTR::try_from(&value).ok().map(|value| cut(&value))
    }

    pub fn root(&self, window: HWND) -> Option<Element<Node>> {
        // SAFETY: 窗口没了就是错，不会用到坏的编号。
        self.describe(unsafe { self.automation.ElementFromHandleBuildCache(window, &self.cache) }.ok()?)
    }

    pub fn children(&self, node: &Node) -> Option<Vec<Element<Node>>> {
        // SAFETY: 只读，有时限；个数是它自己报的，按它报的一个个取。
        unsafe {
            let found = match node.FindAllBuildCache(TreeScope_Children, &self.all, &self.cache) {
                Ok(found) => found,
                // 没有出错、也没有东西，就是里面空着。
                Err(error) => return error.code().is_ok().then(Vec::new),
            };
            Some((0..found.Length().ok()?).filter_map(|index| self.describe(found.GetElement(index).ok()?)).collect())
        }
    }

    pub fn refresh(&self, node: &Node) -> Option<Element<Node>> {
        // SAFETY: 控件没了就是错。
        self.describe(unsafe { node.BuildUpdatedCache(&self.cache) }.ok()?)
    }

    pub fn parent(&self, node: &Node) -> std::result::Result<Option<Element<Node>>, Unanswered> {
        // SAFETY: 只读，有时限。
        match unsafe { self.parents.GetParentElementBuildCache(node, &self.cache) } {
            Ok(found) => self.describe(found).map(Some).ok_or(Unanswered),
            // 没有出错、也没有东西，就是到头了。
            Err(error) if error.code().is_ok() => Ok(None),
            Err(_) => Err(Unanswered),
        }
    }

    pub fn at(&self, x: i32, y: i32) -> Option<Element<Node>> {
        // SAFETY: 只读，有时限。
        self.describe(unsafe { self.automation.ElementFromPointBuildCache(POINT { x, y }, &self.cache) }.ok()?)
    }

    pub fn focused(&self, process_id: u32) -> Option<Element<Node>> {
        // SAFETY: 只读，有时限。先看是不是要操作的那个软件的，不是就不往下读。
        let node = unsafe {
            let node = self.automation.GetFocusedElementBuildCache(&self.cache).ok()?;
            (node.CachedProcessId().ok()? as u32 == process_id).then_some(node)?
        };
        self.describe(node)
    }

    pub fn same(&self, left: &Node, right: &Node) -> bool {
        // SAFETY: 两个都是还拿着的控件，只比编号。
        unsafe { self.automation.CompareElements(left, right) }.is_ok_and(|same| same.as_bool())
    }

    pub fn within(&self, inner: &Node, outer: &Node) -> bool {
        let mut at = inner.clone();
        for _ in 0..MAX_PARENTS {
            if self.same(&at, outer) {
                return true;
            }
            // SAFETY: 只读，有时限；到头了就是错。
            let Ok(parent) = (unsafe { self.parents.GetParentElement(&at) }) else { return false };
            at = parent;
        }
        false
    }

    /// 窗口里有没有这样的控件。`None` 是对方没有回话。
    fn has(&self, window: HWND, condition: &IUIAutomationCondition) -> Option<bool> {
        // SAFETY: 只读，有时限。
        let found = unsafe { self.automation.ElementFromHandle(window).ok()?.FindFirst(TreeScope_Subtree, condition) };
        match found {
            Ok(_) => Some(true),
            // 找完了、没有。
            Err(error) if error.code().is_ok() => Some(false),
            Err(_) => None,
        }
    }

    pub fn shows_password(&self, window: HWND) -> Option<bool> {
        // 系统自带的那种从窗口样式上就看得出来，不用问。
        if children(window)?.into_iter().filter_map(inspect_edit).any(|edit| edit.password) {
            return Some(true);
        }
        self.has(window, &self.password)
    }

    pub fn shows_page(&self, window: HWND) -> Option<bool> {
        self.has(window, &self.page)
    }

    pub fn focus(&self, node: &Node) -> bool {
        // SAFETY: 只在闸门放行以后叫。对方不理就是错。
        unsafe { node.SetFocus() }.is_ok()
    }

    pub fn insert_lines(&self, node: &Node, text: &str, replace: bool, still: &dyn Fn() -> bool) -> Inserted {
        // SAFETY: 只问它是不是一个单独的窗口。
        let edit = unsafe { node.CurrentNativeWindowHandle() }.ok().and_then(inspect_edit);
        edit.map_or(Inserted::Unsupported, |edit| insert_lines(&edit, text, replace, still))
    }
}

fn to_rect(rect: RECT) -> Option<Rect> {
    let (width, height) = (rect.right.checked_sub(rect.left)?, rect.bottom.checked_sub(rect.top)?);
    // 读不出位置的，有的软件报一个大得离谱的数。
    let sound = width > 0 && height > 0 && [rect.left, rect.top, rect.right, rect.bottom].iter().all(|edge| edge.abs() < 200_000);
    sound.then_some(Rect { x: rect.left, y: rect.top, width, height })
}

fn cut(text: &BSTR) -> String {
    String::from_utf16_lossy(&text[..text.len().min(MAX_TEXT)])
}
