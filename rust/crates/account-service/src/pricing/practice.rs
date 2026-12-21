//! Synthetic values follow the offline chat directory. They describe no
//! production prices. Missing and tiered models intentionally have no quote.
use crate::{AccountId, Failure, Realm, sample::ALTERNATE_ID};
use serde_json::json;

pub(crate) fn sample(account: AccountId) -> Result<String, Failure> {
    let image_ratio = match (account.realm(), account.user_id()) {
        (Realm::Xingmang, 71) => 1.5,
        (Realm::Xingmang, ALTERNATE_ID) => 1.0,
        _ => return Err(Failure::WrongRealm),
    };
    let call = |name: &str, price: f64| {
        json!({
            "model_name": name, "enable_groups": ["图片模型"], "quota_type": 1, "model_price": price
        })
    };
    Ok(json!({
        "success":true, "user_id": account.user_id(),
        "group_ratio":{"图片模型":image_ratio, "GPT":1, "Claude-MAX":2},
        "data":[
            {"model_name":"gpt-5.6-sol","enable_groups":["GPT"],"quota_type":0,
             "model_price":0,"model_ratio":0.625,"completion_ratio":8},
            {"model_name":"gpt-6.3-astra","enable_groups":["GPT"],"quota_type":0,
             "model_price":0,"model_ratio":1.25,"completion_ratio":4},
            {"model_name":"claude-sonnet-5","enable_groups":["Claude-MAX"],"quota_type":0,
             "model_price":0,"model_ratio":1.5,"completion_ratio":5},
            {"model_name":"claude-opus-5-5","enable_groups":["Claude-MAX"],"quota_type":0,
             "model_price":0,"billing_mode":"tiered"},
            call("gpt-image-2.6-flare", 0.08),
            call("gpt-image-2", 0.04),
            call("gemini-3-pro-image-preview", 0.06),
            call("grok-imagine-image", 0.02),
            call("grok-imagine-video-1.5", 0.80 / 1.5),
            call("grok-imagine-video", 0.20),
            call("minimax-h3-mini", 0.002),
            {"model_name":"minimax-h3-base","enable_groups":["图片模型"],"quota_type":1,
             "model_price":0,"billing_plugin_variants":[{"duration":6}]}
        ]
    })
    .to_string())
}
