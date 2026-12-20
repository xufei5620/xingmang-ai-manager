//! The picker remembers local choices in this window only. Never read project
//! settings, enumerate a folder, or use this list as authority to open a file.
use std::path::{Component, Path, PathBuf};
use xingmang_storage::profile_tx::standing_io::directory_id;

pub(super) const MAX: usize = 5;
pub(super) const FULL: &str = "最多预选 5 个文件夹，请先移除一个。";
const INVALID: &str = "无法确认目录位置，请选择本机上的项目文件夹，避开链接或重定向。";
const BROAD: &str = "所选范围过大，请选择具体项目，避开磁盘根目录、个人主目录和系统目录。";

pub(super) type Id = (u64, u64);

pub(super) struct Folder {
    pub id: Id,
    pub path: PathBuf,
}

fn same(a: &Path, b: &Path) -> bool {
    a == b
        || (cfg!(any(windows, target_os = "macos"))
            && a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase())
}

fn check_scope(path: &Path, home: &Path) -> Result<(), &'static str> {
    let Some(text) = path.to_str() else {
        return Err(INVALID);
    };
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
        || text.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err(INVALID);
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return Err(BROAD);
    };
    // Do not accept a child of a private tool directory even when the
    // selected leaf itself has an ordinary project name.
    if home.ancestors().any(|parent| same(path, parent))
        || path.ancestors().skip(1).any(|parent| {
            parent
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| {
                    matches!(
                        n.to_ascii_lowercase().as_str(),
                        ".ssh" | ".codex" | ".claude"
                    )
                })
        })
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "users"
                | "home"
                | "desktop"
                | "documents"
                | "downloads"
                | "onedrive"
                | "桌面"
                | "文档"
                | "下载"
                | "appdata"
                | "library"
                | "applications"
                | "program files"
                | "program files (x86)"
                | "programdata"
                | "windows"
                | "system"
                | "volumes"
                | ".codex"
                | ".claude"
                | ".ssh"
        )
        || name.to_ascii_lowercase().starts_with("onedrive - ")
        || (cfg!(unix) && path.parent() == Some(Path::new("/")))
        || (cfg!(target_os = "macos") && path.parent() == Some(Path::new("/Volumes")))
    {
        return Err(BROAD);
    }
    Ok(())
}

impl Folder {
    pub(super) fn inspect(path: PathBuf) -> Result<Self, &'static str> {
        let home = dirs::home_dir().ok_or(INVALID)?;
        check_scope(&path, &home)?;
        // directory_id checks every ancestor and requests metadata only.
        let id = directory_id(&path).map_err(|_| INVALID)?;
        if directory_id(&home).ok() == Some(id) {
            return Err(BROAD);
        }
        Ok(Self { id, path })
    }
}

#[derive(Default)]
pub(super) struct Choices {
    pub items: Vec<Folder>,
    pub current: Option<Id>,
}

impl Choices {
    pub fn add(&mut self, folder: Folder) -> Result<(), &'static str> {
        if self
            .items
            .iter()
            .any(|item| item.id == folder.id || same(&item.path, &folder.path))
        {
            return Err("这个文件夹已在列表中。");
        }
        if self.items.len() >= MAX {
            return Err(FULL);
        }
        self.current.get_or_insert(folder.id);
        self.items.push(folder);
        Ok(())
    }

    pub fn select(&mut self, id: Id) {
        if self.items.iter().any(|item| item.id == id) {
            self.current = Some(id);
        }
    }

    pub fn remove(&mut self, id: Id) {
        if self.current != Some(id) {
            self.items.retain(|item| item.id != id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(index: u64) -> Folder {
        Folder {
            id: (7, index),
            path: PathBuf::from(format!("project-{index}")),
        }
    }

    #[test]
    fn rejects_personal_roots_and_accepts_a_specific_project_without_io() {
        let home = Path::new(if cfg!(windows) {
            r"C:\Users\Example"
        } else {
            "/home/Example"
        });
        for path in [
            home.to_owned(),
            home.join("Desktop"),
            home.join(".codex"),
            home.join("projects").join(".ssh").join("project"),
            home.join(".codex").join("demo"),
            home.join("OneDrive - Example").join("文档"),
            home.parent().unwrap().to_owned(),
        ] {
            assert_eq!(check_scope(&path, home), Err(BROAD));
        }
        assert!(check_scope(&home.join("Desktop").join("project"), home).is_ok());
        assert_eq!(
            check_scope(&home.join("a").join("..").join("b"), home),
            Err(INVALID)
        );
        assert_eq!(check_scope(&home.join("a\u{202e}b"), home), Err(INVALID));
    }

    #[test]
    fn selection_is_by_identity_never_by_list_position() {
        let mut choices = Choices::default();
        for index in 1..=5 {
            choices.add(folder(index)).unwrap();
        }
        assert_eq!(choices.current, Some((7, 1)));
        assert_eq!(choices.add(folder(6)), Err(FULL));
        choices.remove((7, 1));
        assert_eq!(choices.items.len(), 5);
        choices.select((7, 4));
        choices.remove((7, 1));
        choices.select((7, 1));
        assert_eq!(choices.current, Some((7, 4)));
        assert_eq!(choices.items.len(), 4);
        assert!(choices.add(folder(4)).is_err());
        assert!(
            choices
                .add(Folder {
                    id: (7, 9),
                    ..folder(4)
                })
                .is_err()
        );
        choices.add(folder(6)).unwrap();
        assert_eq!(choices.current, Some((7, 4)));
    }
}
