#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Problem {
    Invalid(xingmang_account_core::video::Error),
    Unsupported,
    Authorization(crate::chat::Problem),
    Source,
    Output,
    Busy,
    Duplicate,
    Record,
    RecordLost,
    Missing,
    Offline,
    Stopped,
    StoppedAfterSend,
    Unconfirmed,
    Rejected(u16),
    PollRejected,
    PollInterrupted,
    Failed,
    Cancelled,
    Download,
    Save,
}

impl Problem {
    pub fn message(self) -> &'static str {
        match self {
            Self::Invalid(error) => error.message(),
            Self::Unsupported => "当前账号不支持视频生成。",
            Self::Authorization(crate::chat::Problem::Model) => {
                "当前分组不提供这个视频模型，请重新选择。"
            }
            Self::Authorization(error) => error.message(),
            Self::Source => "参考素材不可用，请检查所属账号、项目、格式和大小。",
            Self::Output => "视频保存位置无法写入，请检查磁盘空间和权限。本次没有提交。",
            Self::Busy => "还有视频任务正在处理，请稍后查看。",
            Self::Duplicate => "该请求已有记录，请查看原任务，不要重复提交。",
            Self::Record => "无法核对本地视频记录，请检查磁盘空间和权限，暂时不要重复提交。",
            Self::RecordLost => "视频任务已创建，但本地恢复记录保存失败。请勿重复提交。",
            Self::Missing => "当前账号和项目下找不到这条视频记录。",
            Self::Offline => "无法连接视频服务，本次没有提交。",
            Self::Stopped => "已停止本次操作。",
            Self::StoppedAfterSend => "已停止等待，服务端可能仍在生成。请稍后续查原任务。",
            Self::Unconfirmed => "视频提交结果不明确，服务端可能已创建任务，请勿立即重复提交。",
            Self::Rejected(401) => "视频授权已失效，请重新登录后核对分组。",
            Self::Rejected(402) => "余额或额度不足，请检查账号用量。",
            Self::Rejected(403) => "当前账号暂无该视频模型权限，请切换其他模型。",
            Self::Rejected(413) => "参考素材过大，请压缩或减少素材。",
            Self::Rejected(422) => "视频参数或参考素材不符合要求，请检查生成模式和素材数量。",
            Self::Rejected(429) => "同时生成的视频过多，或当前模型正在冷却。",
            Self::Rejected(_) => "服务端拒绝了本次视频请求，请核对参数。",
            Self::PollRejected => "暂时无权查询或找不到原任务，请核对账号和分组，不要重复提交。",
            Self::PollInterrupted => {
                "暂时无法确认进度，服务端可能仍在生成。请续查原任务，不要重复提交。"
            }
            Self::Failed => "服务端确认视频生成失败。",
            Self::Cancelled => "服务端确认视频任务已取消。",
            Self::Download => "未能完整取回视频，请稍后续查原任务，不要重新生成。",
            Self::Save => "视频未能保存，请检查磁盘空间和权限后续查原任务，不要重新生成。",
        }
    }
}
