use super::SizePolicy;
use crate::{chat, chat_stream::StreamError};

/// Raw provider messages, URLs and library errors never enter the UI.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Problem {
    Authorization(chat::Problem),
    Relay(StreamError),
    Identifier,
    Model,
    Prompt,
    Edit,
    Source,
    LargeReference,
    Mask,
    Size(SizePolicy),
    Quality,
    Resolution,
    Output,
    Busy,
    Duplicate,
    Timeout,
    Offline,
    Stopped,
    StoppedAfterSend,
    Unconfirmed,
    Moderation,
    InvalidImage,
    DownloadHeld,
    DownloadExpired,
    Save,
    MemoryOnly,
}

impl Problem {
    pub fn message(self) -> &'static str {
        match self {
            Self::Authorization(chat::Problem::Unconfirmed) => {
                "暂时无法确认图片密钥是否创建成功，请先刷新。这次没有提交图片生成。"
            }
            Self::Authorization(reason) => reason.message(),
            Self::Relay(reason) => reason.message(),
            Self::Identifier => "请检查请求编号和所选分组。",
            Self::Model => "当前分组不支持所选图片模型，请刷新后重新选择。",
            Self::Prompt => "请输入有效的图片描述，最多 40000 字。",
            Self::Edit => "当前模型不支持参考图，请选择支持改图的型号。",
            Self::Source => {
                "请选取当前账号的 1 至 4 张不同参考图，每张不超过 20 MiB，合计不超过 64 MiB。"
            }
            Self::LargeReference => "参考图过大，请缩小或压缩图片后重试。",
            Self::Mask => "局部修改仅支持 GPT Image 2，请使用一张原图和像素尺寸一致的 PNG 蒙版。",
            Self::Size(SizePolicy::Divisible { max: 1024, .. }) => {
                "图片宽高须为 16 的倍数，且在 256 到 1024 之间。"
            }
            Self::Size(SizePolicy::Divisible { .. }) => {
                "图片宽高须为 16 的倍数，且在 256 到 4096 之间。"
            }
            Self::Size(_) => "当前模型不支持此图片尺寸，请重新选择。",
            Self::Quality => "当前模型不支持此画质，请重新选择。",
            Self::Resolution => "当前模型不支持此清晰度，请重新选择。",
            Self::Output => "保存位置不可写或可用空间不足，请检查磁盘。这次没有提交图片生成。",
            Self::Busy => "图片生成队列已满，请稍后重试。",
            Self::Duplicate => "这次生成已经提交或正在排队，请勿重复提交。",
            Self::Timeout => "准备图片生成超时，这次没有提交。",
            Self::Offline => "图片服务无法连接，这次没有提交。",
            Self::Stopped => "已取消图片生成。",
            Self::StoppedAfterSend => {
                "已停止等待。服务端可能继续生成并计费，请先查看作品库，避免重复提交。"
            }
            Self::Unconfirmed => "图片生成结果不明确，服务端可能仍在生成并计费，请勿立即重复提交。",
            Self::Moderation => "本次描述或参考图未通过安全审核，请调整描述或更换图片后重试。",
            Self::InvalidImage => {
                "返回的图片格式、内容或大小不符合要求，可能已计费，请勿立即重复生成。"
            }
            Self::DownloadHeld => "图片已生成但下载失败，请选择重新下载，无需重新生成。",
            Self::DownloadExpired => "图片下载链接已失效或记录已过期，请先查看作品库。",
            Self::Save => "图片已生成但本地保存失败，可能已计费，请先检查磁盘空间，避免重复生成。",
            Self::MemoryOnly => {
                "图片已生成，暂时只保存在内存中，退出后将丢失。请释放磁盘空间后补存，请勿重新生成。"
            }
        }
    }
}
