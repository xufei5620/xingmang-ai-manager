//! 屏幕上叠着的这些窗口，哪个是要操作的那个的一部分。只看系统给的几样事实，怎么取在 `src/win/windows.rs`。

use crate::protocol::Rect;

/// 屏幕上看得见的一个窗口。
#[derive(Debug, Clone)]
pub struct Placed {
    pub id: u64,
    pub process_id: u32,
    pub thread_id: u32,
    /// 一层层往上找它属于谁，找到的最后一个真的看得见的。没有主人的就是它自己。
    pub main: u64,
    pub class: String,
    pub bounds: Rect,
    pub enabled: bool,
    /// 只是画在上面的影子，鼠标点得穿。
    pub clicks_through: bool,
}

/// 浮一下就没的，不算一个窗口。菜单、下拉的列表要算：里面的东西能点。
fn is_passing(window: &Placed) -> bool {
    let class = window.class.to_lowercase();
    window.clicks_through || matches!(class.as_str(), "tooltips_class32" | "sysshadow" | "ime" | "msctfime ui") || window.bounds.width < 8 || window.bounds.height < 8
}

/// 主窗口弹出来的，或者同一个软件里把主窗口按住不让动的那一个：有些软件弹窗时不写它属于谁。
/// 后一种只认系统的对话框，和同一个线程开的、不属于别的窗口的：同一个软件的另一个主窗口不是弹窗。
fn is_part(window: &Placed, target: &Placed) -> bool {
    let holds = window.process_id == target.process_id && !target.enabled && window.enabled;
    let asks = window.class == "#32770" || (window.thread_id == target.thread_id && window.main == window.id);
    window.id == target.id || window.main == target.id || (holds && asks)
}

/// `windows` 从上往下排。挡在主窗口前面、最上面的那一个。
pub fn popup_of(target: u64, windows: &[Placed]) -> Option<u64> {
    let index = windows.iter().position(|window| window.id == target)?;
    windows[..index].iter().find(|window| is_part(window, &windows[index]) && !is_passing(window)).map(|window| window.id)
}

/// 这个窗口算谁的。只有主窗口自己和 `popup_of` 找到的那一个算 `target` 的：动手之前核过的就是这两个。
/// 同一个软件再弹出来的别的窗口，里面是什么没有看过，不能照着点、照着打字。
pub fn owner_of(id: u64, target: u64, windows: &[Placed]) -> u64 {
    if id == target || popup_of(target, windows) == Some(id) {
        return target;
    }
    // 刚冒出来、还没数到的，和没核过的那几个，都只能算它自己。
    windows.iter().find(|window| window.id == id).map(|window| window.main).filter(|main| *main != target).unwrap_or(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn placed(id: u64, process_id: u32, main: u64) -> Placed {
        Placed { id, process_id, main, class: "Sample".into(), bounds: Rect { x: 0, y: 0, width: 400, height: 300 }, enabled: true, clicks_through: false, thread_id: 1 }
    }

    #[test]
    fn finds_the_window_that_came_up_from_the_target() {
        let windows = [placed(1, 9, 1), placed(12, 5, 10), placed(11, 5, 10), placed(10, 5, 10), placed(13, 5, 10)];
        assert_eq!(popup_of(10, &windows), Some(12));
        // Only the one in front was looked at. The other one may hold anything.
        assert_eq!(owner_of(12, 10, &windows), 10);
        assert_eq!(owner_of(10, 10, &windows), 10);
        assert_ne!(owner_of(11, 10, &windows), 10);
        assert_ne!(owner_of(13, 10, &windows), 10);
        assert_eq!(owner_of(1, 10, &windows), 1);
        assert_eq!(owner_of(99, 10, &windows), 99);
        assert_eq!(popup_of(1, &windows), None);
        assert_eq!(popup_of(77, &windows), None);
    }

    #[test]
    fn takes_one_of_another_program_that_belongs_to_the_target_as_well() {
        // It is told whose it is, and the check then stops at the other process.
        assert_eq!(popup_of(10, &[placed(11, 6, 10), placed(10, 5, 10)]), Some(11));
    }

    #[test]
    fn does_not_take_another_main_window_of_the_same_program_for_a_popup() {
        let shut = |thread_id: u32, main: u64, class: &str| {
            let mut windows = [placed(11, 5, main), placed(12, 5, 12), placed(10, 5, 10)];
            windows[0].thread_id = thread_id;
            windows[0].class = class.into();
            windows[1].enabled = false;
            windows[2].enabled = false;
            popup_of(10, &windows)
        };
        assert_eq!(shut(1, 11, "Sample"), Some(11), "the same thread shows it, and it belongs to nobody");
        assert_eq!(shut(2, 11, "Sample"), None, "one that runs on its own");
        assert_eq!(shut(1, 12, "Sample"), None, "it belongs to the other window");
        assert_eq!(shut(2, 11, "#32770"), Some(11), "a dialog wherever it runs");
    }

    #[test]
    fn knows_a_dialog_that_does_not_say_whose_it_is() {
        let mut windows = [placed(11, 5, 11), placed(10, 5, 10)];
        // Two windows of one program next to each other.
        assert_eq!(popup_of(10, &windows), None);
        assert_eq!(owner_of(11, 10, &windows), 11);
        windows[1].enabled = false;
        assert_eq!(popup_of(10, &windows), Some(11));
        assert_eq!(owner_of(11, 10, &windows), 10);
        // Not one of another program.
        windows[0].process_id = 6;
        assert_eq!(popup_of(10, &windows), None);
    }

    #[test]
    fn leaves_shadows_and_hints_out() {
        for change in [|window: &mut Placed| window.clicks_through = true, |window: &mut Placed| window.class = "tooltips_class32".into(), |window: &mut Placed| window.bounds.width = 1] {
            let mut windows = [placed(11, 5, 10), placed(10, 5, 10)];
            change(&mut windows[0]);
            assert_eq!(popup_of(10, &windows), None);
        }
        let mut menu = placed(11, 5, 10);
        menu.class = "#32768".into();
        assert_eq!(popup_of(10, &[menu, placed(10, 5, 10)]), Some(11));
    }
}
