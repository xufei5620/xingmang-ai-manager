use super::*;

/// Omitted fields use model defaults. Explicit zero is meaningful, including
/// for a seed or a slider whose resting position happens to be zero.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Parameters {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frequency_penalty: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence_penalty: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<i32>,
}

impl Parameters {
    pub(super) fn valid(&self) -> bool {
        self.temperature.is_none_or(|x| (0.0..=2.0).contains(&x))
            && self.top_p.is_none_or(|x| (0.0..=1.0).contains(&x))
            && self.max_tokens.is_none_or(|x| (1..=131_072).contains(&x))
            && self
                .frequency_penalty
                .is_none_or(|x| (-2.0..=2.0).contains(&x))
            && self
                .presence_penalty
                .is_none_or(|x| (-2.0..=2.0).contains(&x))
    }
}

/// Mutable form copy. Cancel by dropping it. A form from a previous account,
/// conversation or dismissed page cannot apply to the current conversation.
#[derive(Clone)]
pub struct ParameterDraft {
    page: Option<Arc<()>>,
    id: u64,
    pub system_prompt: String,
    pub temperature: String,
    pub top_p: String,
    pub max_tokens: String,
    pub frequency_penalty: String,
    pub presence_penalty: String,
    pub seed: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParameterError {
    pub field: &'static str,
    pub message: &'static str,
}

impl ParameterDraft {
    /// Restore only model options. The prompt belongs to the user.
    pub fn reset(&mut self) {
        self.temperature.clear();
        self.top_p.clear();
        self.max_tokens.clear();
        self.frequency_penalty.clear();
        self.presence_penalty.clear();
        self.seed.clear();
    }

    pub fn parse(&self) -> std::result::Result<Parameters, Vec<ParameterError>> {
        let mut errors = Vec::new();
        if units(&self.system_prompt) > MAX_PROMPT {
            errors.push(ParameterError {
                field: "system_prompt",
                message: "系统提示词最多 40000 个字符",
            });
        }
        let mut number = |field, text: &str, lower, upper, integer: Option<&'static str>, range| {
            let text = text.trim();
            if text.is_empty() {
                return None;
            }
            let value = text.parse::<f64>().unwrap_or(f64::NAN);
            if let Some(message) = integer
                && value.fract() != 0.0
            {
                errors.push(ParameterError { field, message });
                None
            } else if !(lower..=upper).contains(&value) {
                errors.push(ParameterError {
                    field,
                    message: range,
                });
                None
            } else {
                Some(value)
            }
        };
        let parameters = Parameters {
            temperature: number(
                "temperature",
                &self.temperature,
                0.0,
                2.0,
                None,
                "请输入 0 至 2 之间的数值",
            ),
            top_p: number(
                "top_p",
                &self.top_p,
                0.0,
                1.0,
                None,
                "请输入 0 至 1 之间的数值",
            ),
            max_tokens: number(
                "max_tokens",
                &self.max_tokens,
                1.0,
                131_072.0,
                Some("要填整数，比如 4096（不填就是不限）"),
                "请输入 1 至 131072 之间的整数",
            )
            .map(|n| n as u32),
            frequency_penalty: number(
                "frequency_penalty",
                &self.frequency_penalty,
                -2.0,
                2.0,
                None,
                "请输入 -2 至 2 之间的数值",
            ),
            presence_penalty: number(
                "presence_penalty",
                &self.presence_penalty,
                -2.0,
                2.0,
                None,
                "请输入 -2 至 2 之间的数值",
            ),
            seed: number(
                "seed",
                &self.seed,
                i32::MIN as f64,
                i32::MAX as f64,
                Some("随机种子要填整数"),
                "请输入 -2147483648 至 2147483647 之间的整数",
            )
            .map(|n| n as i32),
        };
        if errors.is_empty() {
            Ok(parameters)
        } else {
            Err(errors)
        }
    }
}

fn display(value: Option<impl ToString>) -> String {
    value.map(|v| v.to_string()).unwrap_or_default()
}

impl Workspace {
    pub fn parameter_draft(&self) -> ParameterDraft {
        let chat = self.active();
        let p = chat.parameters;
        ParameterDraft {
            page: self.page.clone(),
            id: chat.id,
            system_prompt: chat.system_prompt.clone(),
            temperature: display(p.temperature),
            top_p: display(p.top_p),
            max_tokens: display(p.max_tokens),
            frequency_penalty: display(p.frequency_penalty),
            presence_penalty: display(p.presence_penalty),
            seed: display(p.seed),
        }
    }

    pub fn apply_parameters(&mut self, draft: &ParameterDraft) -> Result<()> {
        if self.active().id != draft.id
            || !self
                .page
                .as_ref()
                .zip(draft.page.as_ref())
                .is_some_and(|(current, previous)| Arc::ptr_eq(current, previous))
        {
            return Err(ChatError::Stale);
        }
        let parameters = draft
            .parse()
            .map_err(|errors| ChatError::Parameter(errors[0].message))?;
        let chat = self.edit(draft.id)?;
        chat.parameters = parameters;
        chat.system_prompt.clone_from(&draft.system_prompt);
        Ok(())
    }
}
