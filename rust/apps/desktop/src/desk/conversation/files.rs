use super::*;
use gpui::PathPromptOptions;
use std::path::PathBuf;
use xingmang_records::conversations::{FilePick, MAX_FILE_BYTES, TextFileInput, is_text_file_name};

struct Source {
    name: String,
    bytes: Vec<u8>,
    complete: bool,
}

fn read(paths: Vec<PathBuf>, available: usize) -> Result<Vec<Source>, String> {
    if paths.len() > available {
        return Err(ChatError::FileCount.to_string());
    }
    paths
        .into_iter()
        .map(|path| {
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| is_text_file_name(s))
                .ok_or_else(|| ChatError::UnsupportedFile.to_string())?;
            let (bytes, complete) = xingmang_storage::read_prefix(&path, MAX_FILE_BYTES)
                .map_err(|_| "无法安全读取所选文本文件，请检查文件类型、位置和访问权限。")?;
            Ok(Source {
                name: name.to_owned(),
                bytes,
                complete,
            })
        })
        .collect()
}

impl Session {
    fn finish_pick(&mut self, pick: FilePick, files: &[Source]) -> Result<(), String> {
        let inputs: Vec<_> = files
            .iter()
            .map(|f| TextFileInput {
                name: &f.name,
                bytes: &f.bytes,
                complete: f.complete,
            })
            .collect();
        let note = self
            .workspace
            .as_mut()
            .ok_or("聊天记录已关闭。")?
            .finish_file_pick(pick, &inputs)
            .map_err(|e| e.to_string())?;
        self.notice = (!note.is_empty()).then_some(note);
        Ok(())
    }

    fn picking(&self, token: &Arc<()>) -> bool {
        self.pick.as_ref().is_some_and(|id| Arc::ptr_eq(id, token))
    }
}

impl Desk {
    pub(super) fn pick_chat_files(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Effect, String> {
        if self.conversation.pick.is_some() {
            return Ok(Effect::None);
        }
        let pick = self
            .conversation
            .workspace()
            .ok_or("聊天记录未载入。")?
            .prepare_file_pick()
            .map_err(|e| e.to_string())?;
        if self.conversation.offline() {
            self.conversation.finish_pick(
                pick,
                &[Source {
                    name: "示例.txt".into(),
                    bytes: "这是离线练习的示例附件，没有读取本机文件。"
                        .as_bytes()
                        .to_vec(),
                    complete: true,
                }],
            )?;
            return Ok(Effect::Save);
        }
        let token = Arc::new(());
        let stamp = self.conversation.stamp.clone();
        self.conversation.pick = Some(token.clone());
        let available = pick.room().files;
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: available > 1,
            prompt: Some("添加文本附件".into()),
        });
        cx.spawn_in(w, async move |this, cx| {
            let paths = picker.await;
            // A late dialog from another conversation must not start a read.
            if !matches!(
                this.update_in(cx, |d, _, _| d.chat_current(&stamp)
                    && d.conversation.picking(&token)),
                Ok(true)
            ) {
                return;
            }
            let result = match paths {
                Ok(Ok(Some(paths))) => {
                    cx.background_executor()
                        .spawn(async move { read(paths, available) })
                        .await
                }
                Ok(Ok(None)) => Ok(Vec::new()),
                _ => Err("未能打开文件选择器，请稍后重试。".to_owned()),
            };
            let _ = this.update_in(cx, |desk, w, c| {
                if !desk.chat_current(&stamp) || !desk.conversation.picking(&token) {
                    return;
                }
                desk.conversation.pick = None;
                match result {
                    Ok(files) if files.is_empty() => {}
                    Ok(files) => match desk.conversation.finish_pick(pick, &files) {
                        Ok(()) => desk.save_chat(w, c),
                        Err(e) => desk.conversation.notice = Some(e),
                    },
                    Err(e) => desk.conversation.notice = Some(e),
                }
                c.notify();
            });
        })
        .detach();
        Ok(Effect::None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn file_picks_are_bounded_rechecked_and_never_store_the_source_directory() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("示例.md");
        fs::write(&path, vec![b'a'; MAX_FILE_BYTES + 8]).unwrap();
        let mut s = super::super::tests::practice();
        let pick = s.workspace().unwrap().prepare_file_pick().unwrap();
        assert!(read(vec![path.clone(), path.clone()], 1).is_err());
        let files = read(vec![path], pick.room().files).unwrap();
        assert_eq!(files[0].bytes.len(), MAX_FILE_BYTES);
        assert!(!files[0].complete);
        s.set_visible(false);
        s.set_visible(true);
        assert!(s.finish_pick(pick, &files).is_err());
        assert!(s.workspace().unwrap().active().draft_files.is_empty());
        let pick = s.workspace().unwrap().prepare_file_pick().unwrap();
        s.finish_pick(pick, &files).unwrap();
        let file = &s.workspace().unwrap().active().draft_files[0];
        assert_eq!(file.name, "示例.md");
        assert!(file.truncated);
        assert!(s.can_send());
        s.edit(Action::RemoveFile(0)).unwrap();
        assert!(!s.can_send());
    }
}
