//! Validate the original typed graph before reducing it to native node pairs.
//! Native display kinds are lossy: a known video tool and an unknown node can
//! both become text cards, but only the former can keep its connections.
use crate::ImportError;
use crate::format::{Graph, valid_id};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Media {
    Text,
    Image,
    Video,
    Audio,
}

#[derive(Clone, Copy)]
enum Port {
    One(Media),
    Many(Media),
    Output(Media),
}

use Media::{Audio, Image, Text, Video};
use Port::{Many, One, Output};

type Entry = (&'static str, Port);
const TEXT: Entry = ("in:text", Many(Text));
const IMAGE: Entry = ("in:image", One(Image));
const IMAGES: Entry = ("in:images", Many(Image));
const VIDEO: Entry = ("in:video", One(Video));
const VIDEOS: Entry = ("in:videos", Many(Video));
const AUDIO: Entry = ("in:audio", One(Audio));
const AUDIOS: Entry = ("in:audios", Many(Audio));
const TEXT_OUT: Entry = ("out:text", Output(Text));
const IMAGE_OUT: Entry = ("out:image", Output(Image));
const VIDEO_OUT: Entry = ("out:video", Output(Video));
const AUDIO_OUT: Entry = ("out:audio", Output(Audio));

// Matches builtin-node-definitions.ts. Empty ports describe a known structural
// node. None means an unknown type, including a serialized "unknown" placeholder.
fn ports(kind: &str) -> Option<&'static [Entry]> {
    Some(match kind {
        "prompt" | "text" | "drama-bible" | "drama-script" => &[TEXT_OUT],
        "text-generate" => &[TEXT, IMAGES, TEXT_OUT],
        "image-input" => &[IMAGE_OUT],
        "video-input" => &[VIDEO_OUT],
        "audio-input" => &[AUDIO_OUT],
        "image-generate" | "image-edit" | "image" => &[TEXT, IMAGES, IMAGE_OUT],
        "video-generate" | "video" => &[TEXT, IMAGES, VIDEOS, AUDIOS, VIDEO_OUT],
        "frame-extract" => &[VIDEO, IMAGE_OUT],
        "image-crop" | "image-panorama" => &[IMAGE, IMAGE_OUT],
        "image-grid-split" => &[IMAGE, IMAGE_OUT, ("out:images", Output(Image))],
        "image-tile" => &[("in:image", Many(Image)), IMAGE_OUT],
        "image-collage" | "image-layer" | "image-compare" => &[IMAGES, IMAGE_OUT],
        "router" => &[
            TEXT, IMAGES, VIDEOS, AUDIOS, TEXT_OUT, IMAGE_OUT, VIDEO_OUT, AUDIO_OUT,
        ],
        "gallery" => &[IMAGES, VIDEOS, AUDIOS, IMAGE_OUT, VIDEO_OUT, AUDIO_OUT],
        "output" => &[TEXT, IMAGE, VIDEO, AUDIO],
        "note" | "group" => &[],
        "drama-parse" => &[TEXT, TEXT_OUT],
        "drama-character" | "drama-scene" | "drama-prop" | "drama-shot" => {
            &[TEXT, IMAGES, IMAGE_OUT, TEXT_OUT]
        }
        _ => return None,
    })
}

fn port(entries: &[Entry], handle: &str) -> Option<Port> {
    entries.iter().find(|(id, _)| *id == handle).map(|e| e.1)
}

fn normalize_input<'a>(kind: &str, handle: &'a str) -> &'a str {
    match (kind, handle) {
        ("image-edit" | "image-generate" | "image" | "video-generate" | "video", "in:image") => {
            "in:images"
        }
        _ => handle,
    }
}

#[derive(Default)]
pub(super) struct Report {
    pub unknown: HashSet<usize>,
    migrated: usize,
    dangling: usize,
    disconnected: usize,
    mismatched: usize,
    occupied: usize,
    cyclic: usize,
    skipped: usize,
}

impl Report {
    // Counts keep diagnostics bounded and avoid echoing arbitrary file data.
    pub fn append_warnings(&self, warnings: &mut Vec<String>) {
        if !self.unknown.is_empty() {
            warnings.push(format!(
                "已禁用 {} 个未知类型的占位节点。",
                self.unknown.len()
            ));
        }
        if self.migrated > 0 {
            warnings.push(format!(
                "已将 {} 条旧单图连线迁移到多图输入。",
                self.migrated
            ));
        }
        if self.disconnected > 0 {
            warnings.push(format!(
                "已略过未知节点关联的 {} 条连线。",
                self.disconnected
            ));
        }
        for (count, reason) in [
            (self.dangling, "指向不存在节点的连线"),
            (self.mismatched, "端口类型不匹配的连线"),
            (self.occupied, "超出单值端口容量的连线"),
            (self.cyclic, "会形成循环的连线"),
            (self.skipped, "自连线或方向相同的重复连线"),
        ] {
            if count > 0 {
                warnings.push(format!("已略过 {count} 条{reason}。"));
            }
        }
    }
}

// Reuse traversal storage across edges. The file row number (starting at 1)
// is a unique visit mark, bounded by the 20,000-edge header check.
struct Reachability {
    seen: Vec<usize>,
    stack: Vec<usize>,
}

impl Reachability {
    fn reaches(&mut self, graph: &[Vec<usize>], start: usize, end: usize, stamp: usize) -> bool {
        self.stack.clear();
        self.stack.push(start);
        self.seen[start] = stamp;
        while let Some(current) = self.stack.pop() {
            for &next in &graph[current] {
                if next == end {
                    return true;
                }
                if self.seen[next] != stamp {
                    self.seen[next] = stamp;
                    self.stack.push(next);
                }
            }
        }
        false
    }
}

pub(super) fn restore(
    graph: &Graph,
    indices: &HashMap<&str, usize>,
    links: &mut Vec<(usize, usize)>,
) -> Result<Report, ImportError> {
    let mut report = Report::default();
    let registry: Vec<_> = graph.nodes.iter().map(|node| ports(&node.kind)).collect();
    for (index, entry) in registry.iter().enumerate() {
        if entry.is_none() {
            report.unknown.insert(index);
        }
    }
    let mut ids = HashSet::with_capacity(graph.edges.len());
    let mut pairs = HashSet::with_capacity(graph.edges.len());
    let mut occupied = HashSet::new();
    let mut adjacency = vec![Vec::new(); graph.nodes.len()];
    let mut search = Reachability {
        seen: vec![0; graph.nodes.len()],
        stack: Vec::new(),
    };
    for (index, edge) in graph.edges.iter().enumerate() {
        // Even a subsequently discarded edge must have a unique, bounded ID.
        if !valid_id(&edge.id)
            || !ids.insert(&edge.id)
            || !valid_id(&edge.source)
            || !valid_id(&edge.target)
            || !valid_id(&edge.source_handle)
            || !valid_id(&edge.target_handle)
        {
            return Err(ImportError("旧画布的连线标识重复或端口无效"));
        }
        let (Some(&from), Some(&to)) = (
            indices.get(edge.source.as_str()),
            indices.get(edge.target.as_str()),
        ) else {
            report.dangling += 1;
            continue;
        };
        let target_kind = graph.nodes[to].kind.as_str();
        if graph.nodes[from].kind == "group" || target_kind == "group" {
            return Err(ImportError("旧画布的分组标题没有端口，不能直接连接"));
        }
        let (Some(outputs), Some(inputs)) = (registry[from], registry[to]) else {
            report.disconnected += 1;
            continue;
        };
        if from == to {
            report.skipped += 1;
            continue;
        }
        let handle = normalize_input(target_kind, &edge.target_handle);
        let single = match (port(outputs, &edge.source_handle), port(inputs, handle)) {
            (Some(Output(a)), Some(One(b))) if a == b => true,
            (Some(Output(a)), Some(Many(b))) if a == b => false,
            _ => {
                report.mismatched += 1;
                continue;
            }
        };
        if single && occupied.contains(&(to, handle)) {
            report.occupied += 1;
            continue;
        }

        // The accepted graph is acyclic. Another port on the same directed
        // pair cannot close a cycle, even if its target has many descendants.
        let parallel = pairs.contains(&(from, to));
        if !parallel && search.reaches(&adjacency, to, from, index + 1) {
            report.cyclic += 1;
            continue;
        }
        // Multiple legal ports can connect the same two nodes. Each accepted
        // scalar still occupies its own slot before native pair deduplication.
        if single {
            occupied.insert((to, handle));
        }
        if handle != edge.target_handle {
            report.migrated += 1;
        }
        if parallel {
            report.skipped += 1;
        } else {
            pairs.insert((from, to));
            adjacency[from].push(to);
            links.push((from, to));
        }
    }
    Ok(report)
}
