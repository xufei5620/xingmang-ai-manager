use super::*;
use encoding_rs::{DecoderResult, Encoding, GB18030, UTF_8, UTF_16BE, UTF_16LE};

/// The host should read no more than this prefix with its bounded reader.
pub const MAX_FILE_BYTES: usize = 256 * 1024;
const FILE_MARKUP_ALLOWANCE: usize = 300;

pub const TEXT_EXTENSIONS: &[&str] = &[
    "txt",
    "text",
    "md",
    "markdown",
    "csv",
    "tsv",
    "json",
    "jsonl",
    "log",
    "xml",
    "yaml",
    "yml",
    "ini",
    "conf",
    "cfg",
    "toml",
    "properties",
    "html",
    "htm",
    "css",
    "scss",
    "less",
    "js",
    "mjs",
    "cjs",
    "jsx",
    "ts",
    "tsx",
    "vue",
    "svelte",
    "py",
    "java",
    "kt",
    "kts",
    "scala",
    "groovy",
    "gradle",
    "c",
    "h",
    "cc",
    "cpp",
    "cxx",
    "hpp",
    "cs",
    "go",
    "rs",
    "rb",
    "php",
    "swift",
    "m",
    "mm",
    "dart",
    "lua",
    "r",
    "pl",
    "sh",
    "bash",
    "zsh",
    "fish",
    "ps1",
    "psm1",
    "bat",
    "cmd",
    "sql",
    "graphql",
    "proto",
    "diff",
    "patch",
    "srt",
    "vtt",
    "tex",
    "rst",
    "adoc",
    "org",
];

#[derive(Clone, Copy)]
pub struct TextFileInput<'a> {
    /// Only a basename, never the original path.
    pub name: &'a str,
    pub bytes: &'a [u8],
    /// False if the host read only a prefix of the selected file.
    pub complete: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FileRoom {
    pub files: usize,
    pub characters: usize,
}

impl FileRoom {
    pub fn can_pick(self) -> bool {
        self.files > 0 && self.characters > 0
    }
}

/// Retain this handle while the native picker is open. The upper layer can
/// use room() to set its selection and prefix limits before reading bytes.
#[derive(Debug)]
pub struct FilePick {
    page: Arc<()>,
    room: FileRoom,
}

impl FilePick {
    pub fn room(&self) -> FileRoom {
        self.room
    }
}

pub(super) fn valid_name(name: &str) -> bool {
    !matches!(name.trim(), "" | "." | "..")
        && units(name) <= 255
        && !name.contains(['/', '\\', ':', '"', '<', '>'])
        && !name.chars().any(char::is_control)
}

pub fn is_text_file_name(name: &str) -> bool {
    valid_name(name)
        && name.rsplit_once('.').is_some_and(|(stem, ext)| {
            !stem.is_empty() && TEXT_EXTENSIONS.iter().any(|s| s.eq_ignore_ascii_case(ext))
        })
}

/// Strict decoding never hides binary contents behind replacement characters.
/// With a partial prefix the decoder withholds an incomplete trailing character.
pub fn decode_text_bytes(bytes: &[u8], complete: bool) -> Result<String> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(ChatError::TooLarge);
    }
    let decode = |encoding: &'static Encoding| {
        let mut decoder = encoding.new_decoder_with_bom_removal();
        let mut text =
            String::with_capacity(decoder.max_utf8_buffer_length_without_replacement(bytes.len())?);
        let (result, read) =
            decoder.decode_to_string_without_replacement(bytes, &mut text, complete);
        (result == DecoderResult::InputEmpty && read == bytes.len()).then_some(text)
    };
    match bytes {
        [0xff, 0xfe, ..] => decode(UTF_16LE),
        [0xfe, 0xff, ..] => decode(UTF_16BE),
        _ => decode(UTF_8).or_else(|| decode(GB18030)),
    }
    .filter(|s| !s.contains('\0'))
    .ok_or(ChatError::UnsupportedFile)
}

pub(super) fn share_budget(lengths: &[usize], budget: usize) -> Vec<usize> {
    let mut shares = vec![0; lengths.len()];
    let mut order = (0..lengths.len()).collect::<Vec<_>>();
    order.sort_by_key(|&index| lengths[index]);
    let mut left = budget;
    for (rank, index) in order.into_iter().enumerate() {
        let share = lengths[index].min(left / (lengths.len() - rank));
        shares[index] = share;
        left -= share;
    }
    shares
}

pub fn decode_text_files(sources: &[TextFileInput<'_>], room: FileRoom) -> Result<Vec<TextFile>> {
    if room.files == 0 || room.files > MAX_FILES || sources.len() > room.files {
        return Err(ChatError::FileCount);
    }
    if room.characters == 0 || room.characters > MAX_FILE_TEXT {
        return Err(ChatError::FileFull);
    }
    let mut files = Vec::with_capacity(sources.len());
    for source in sources {
        if !is_text_file_name(source.name) {
            return Err(ChatError::UnsupportedFile);
        }
        let text = decode_text_bytes(source.bytes, source.complete)?;
        files.push(TextFile {
            name: source.name.to_owned(),
            text,
            truncated: !source.complete,
        });
    }
    let lengths = files.iter().map(|f| units(&f.text)).collect::<Vec<_>>();
    for (file, share) in files
        .iter_mut()
        .zip(share_budget(&lengths, room.characters))
    {
        let end = clip_units(&file.text, share).len();
        if end < file.text.len() {
            if end == 0 {
                return Err(ChatError::FileFull);
            }
            file.text.truncate(end);
            file.truncated = true;
        }
    }
    Ok(files)
}

const TRUNCATED: &str = " truncated=\"true\"";

pub fn message_with_files(text: &str, files: &[TextFile]) -> String {
    if files.is_empty() {
        return text.to_owned();
    }
    let mut blocks = files
        .iter()
        .map(|f| {
            let flag = if f.truncated { TRUNCATED } else { "" };
            format!("<file name=\"{}\"{flag}>\n{}\n</file>", f.name, f.text)
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    if !text.trim().is_empty() {
        blocks.push_str("\n\n");
        blocks.push_str(text);
    }
    blocks
}

pub(super) fn prompt_length(text: &str, files: &[TextFile]) -> usize {
    if files.is_empty() {
        return units(text);
    }
    let mut length = if text.trim().is_empty() {
        0
    } else {
        units(text) + 2
    };
    for (i, f) in files.iter().enumerate() {
        if i > 0 {
            length += 2;
        }
        length += "<file name=\"\">\n\n</file>".len() + units(&f.name) + units(&f.text);
        if f.truncated {
            length += TRUNCATED.len();
        }
    }
    length
}

pub fn file_truncation_notice(files: &[TextFile]) -> String {
    let mut text = String::new();
    for file in files.iter().filter(|f| f.truncated) {
        let len = units(&file.text);
        let count = if len < 1000 {
            len.to_string()
        } else {
            format!("{},{:03}", len / 1000, len % 1000)
        };
        text.push_str(&format!("「{}」太长，只读了前 {count} 个字。", file.name));
    }
    text
}

impl Conversation {
    pub fn draft_file_room(&self) -> FileRoom {
        let files = MAX_FILES.saturating_sub(self.draft_files.len());
        if files == 0 {
            return FileRoom {
                files,
                characters: 0,
            };
        }
        let present: usize = self.draft_files.iter().map(|f| units(&f.text)).sum();
        let used = prompt_length(&self.draft, &self.draft_files) + 2;
        let characters = MAX_FILE_TEXT
            .saturating_sub(present)
            .min(MAX_PROMPT.saturating_sub(used + FILE_MARKUP_ALLOWANCE * files));
        FileRoom { files, characters }
    }
}

impl Workspace {
    pub fn prepare_file_pick(&self) -> Result<FilePick> {
        let room = self.active().draft_file_room();
        if room.files == 0 {
            return Err(ChatError::FileCount);
        }
        if room.characters == 0 {
            return Err(ChatError::FileFull);
        }
        Ok(FilePick {
            page: self.page.clone().ok_or(ChatError::Stale)?,
            room,
        })
    }

    pub fn finish_file_pick(
        &mut self,
        pick: FilePick,
        sources: &[TextFileInput<'_>],
    ) -> Result<String> {
        if !self
            .page
            .as_ref()
            .is_some_and(|page| Arc::ptr_eq(page, &pick.page))
        {
            return Err(ChatError::Stale);
        }
        // Re-evaluate capacity after the asynchronous read.
        self.add_text_files(sources)
    }

    /// Decode the entire selection before mutating the draft. An empty slice
    /// is a canceled dialog. A nonempty result string is a truncation notice.
    pub fn add_text_files(&mut self, sources: &[TextFileInput<'_>]) -> Result<String> {
        if sources.is_empty() {
            return Ok(String::new());
        }
        let files = decode_text_files(sources, self.active().draft_file_room())?;
        let notice = file_truncation_notice(&files);
        self.edit(self.active().id)?.draft_files.extend(files);
        Ok(notice)
    }

    pub fn remove_draft_file(&mut self, index: usize) -> Result<()> {
        if index >= self.active().draft_files.len() {
            return Err(ChatError::NotFound);
        }
        self.edit(self.active().id)?.draft_files.remove(index);
        Ok(())
    }
}
