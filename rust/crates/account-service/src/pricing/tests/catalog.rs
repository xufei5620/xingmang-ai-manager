use super::*;

fn decode_value(data: Value, ratios: Value) -> Directory {
    let session = login(Xingmang);
    let auth = session.auth.as_ref().unwrap();
    let value = json!({"success":true,"user_id":71,"data":data,"group_ratio":ratios});
    let result = decode::directory(auth, value.to_string().as_bytes()).unwrap();
    assert!(session.sign_out());
    result
}

#[test]
fn token_input_output_and_per_call_prices_are_adjusted_exactly_once() {
    let data = decode_value(
        json!([
            {"model_name":"gpt-5.6-sol","quota_type":0,"model_price":-1,"model_ratio":0.625,
             "completion_ratio":8,"enable_groups":["GPT","default","default"]},
            {"model_name":"embed","quota_type":0,"model_price":0,"model_ratio":0.05,
             "enable_groups":["GPT"]},
            {"model_name":"gpt-image-2","quota_type":1,"model_price":0.04,
             "enable_groups":["图片模型"]},
            {"model_name":"tiered","quota_type":1,"model_price":0,"billing_mode":"tiered",
             "enable_groups":["Claude"]},
        ]),
        json!({"Claude":1,"GPT":1,"default":2,"图片模型":1.5}),
    );
    assert_eq!(data.groups, ["图片模型", "Claude", "default", "GPT"]);
    let rows = data
        .rows
        .iter()
        .map(|row| (row.group.as_str(), row.model.as_str(), row.kind))
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        [
            (
                "图片模型",
                "gpt-image-2",
                PriceKind::Call { per_call: 0.06 }
            ),
            ("Claude", "tiered", PriceKind::Tiered),
            (
                "default",
                "gpt-5.6-sol",
                PriceKind::Token {
                    input: 2.5,
                    output: 20.0
                }
            ),
            (
                "GPT",
                "embed",
                PriceKind::Token {
                    input: 0.1,
                    output: 0.1
                }
            ),
            (
                "GPT",
                "gpt-5.6-sol",
                PriceKind::Token {
                    input: 1.25,
                    output: 10.0
                }
            ),
        ]
    );
    assert_eq!(data.rows[0].ratio, 1.5);
    assert_eq!(data.rows[2].ratio, 2.0);
}

#[test]
fn expressions_plugins_and_missing_or_absurd_numbers_never_create_false_quotes() {
    let mut entries = Vec::new();
    for (index, change) in [
        json!({"billing_plugin_variants":[{}]}),
        json!({"billing_mode":" t "}),
        json!({"billing_expr":"1 + 1"}),
        json!({"billing_expr":"  ","billing_plugin_variants":[],"model_price":0}),
        json!({"model_price":0.000000000001}),
        json!({"model_price":1000}),
        json!({"model_price":1001}),
        json!({"model_price":-1}),
        json!({"quota_type":0}),
        json!({"quota_type":7}),
        json!({"quota_type":0,"model_ratio":5001}),
        json!({"quota_type":0,"model_ratio":1,"completion_ratio":6000}),
        json!({"quota_type":0,"model_ratio":-0.5}),
        json!({"model_price":null}),
        json!({"model_price":"0"}),
        json!({"quota_type":"1"}),
        json!({"enable_groups":null}),
        json!({"enable_groups":["vip","constructor","toString","__proto__"]}),
    ]
    .into_iter()
    .enumerate()
    {
        let mut row = json!({"model_name":format!("model-{index:02}"),"quota_type":1,
            "model_price":0.25,"enable_groups":["GPT"]});
        row.as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        entries.push(row);
    }
    let data = decode_value(Value::Array(entries), json!({"GPT":1,"vip":"1"}));
    let kinds = data.rows.iter().map(|row| row.kind).collect::<Vec<_>>();
    assert_eq!(
        kinds,
        [
            PriceKind::Tiered,
            PriceKind::Tiered,
            PriceKind::Tiered,
            PriceKind::Call { per_call: 0.0 },
            PriceKind::Call {
                per_call: 0.000000000001
            },
            PriceKind::Call { per_call: 1000.0 },
        ]
    );
}

#[test]
fn underflow_is_not_a_free_price_or_a_free_group() {
    let session = login(Xingmang);
    let auth = session.auth.as_ref().unwrap();
    let data = decode::directory(
        auth,
        br#"{
        "success":true,
        "group_ratio":{"A":1,"B":1e-500,"C":1e-300},
        "data":[
            {"model_name":"invalid","quota_type":1,"model_price":1e-500,"enable_groups":["all"]},
            {"model_name":"mini","quota_type":1,"model_price":1e-300,"enable_groups":["all"]},
            {"model_name":"zero","quota_type":1,"model_price":0.0e-7,"enable_groups":["A"]}
        ]
    }"#,
    )
    .unwrap();
    assert_eq!(data.groups, ["A"]);
    assert_eq!(data.rows.len(), 2);
    assert_eq!(data.rows[0].model, "mini");
    assert!(data.rows[0].per_call().unwrap() > 0.0);
    assert_eq!(data.rows[1].per_call(), Some(0.0));
    assert!(session.sign_out());
}

#[test]
fn only_usable_groups_survive_all_and_the_first_valid_model_wins() {
    let data = decode_value(
        json!([
            {"model_name":"everywhere","quota_type":1,"model_price":"bad","enable_groups":["all"]},
            {"model_name":" everywhere ","quota_type":1,"model_price":1,"enable_groups":["all","GPT"]},
            {"model_name":"everywhere","quota_type":1,"model_price":0,"enable_groups":["GPT"]},
            {"model_name":"elsewhere","quota_type":1,"model_price":2,"enable_groups":["vip"," GPT "]},
            {"model_name":"no-groups","quota_type":1,"model_price":2},
            null, [], {}
        ]),
        json!({"GPT":1,"Claude":0,"vip":-1,"invalid":"2","":1}),
    );
    assert_eq!(
        data.rows
            .iter()
            .map(|row| (row.group.as_str(), row.model.as_str(), row.per_call()))
            .collect::<Vec<_>>(),
        [
            ("Claude", "everywhere", Some(0.0)),
            ("GPT", "elsewhere", Some(2.0)),
            ("GPT", "everywhere", Some(1.0))
        ]
    );
}

#[test]
fn labels_and_fields_that_could_reveal_credentials_never_reach_the_directory() {
    let mut models = vec![json!({"model_name":"safe","quota_type":1,"model_price":0.1,
        "enable_groups":["all"],"description":"sk-hidden-value","access_token":"hidden",
        "billing_expr":"private expression"})];
    let mut ratios = json!({"GPT":2});
    for invalid in [
        "sk-private-example",
        "Bearer abcde",
        "prefix local-example",
        "x\ny",
        "****",
        "x\u{202e}y",
        "api_key=private",
        "🔵".repeat(101).as_str(),
    ] {
        models.push(
            json!({"model_name":invalid,"quota_type":1,"model_price":0,"enable_groups":["GPT"]}),
        );
        ratios[invalid] = json!(1);
    }
    let data = decode_value(Value::Array(models), ratios);
    assert_eq!(data.groups, ["GPT"]);
    assert_eq!(
        data.rows,
        [PriceRow {
            model: "safe".into(),
            group: "GPT".into(),
            ratio: 2.0,
            kind: PriceKind::Tiered
        }]
    );
}

#[test]
fn malformed_envelopes_wrong_accounts_and_ambiguous_ratios_are_rejected() {
    let session = login(Xingmang);
    let auth = session.auth.as_ref().unwrap();
    for raw in [
        r#"{"success":false,"data":[]}"#,
        r#"{"success":true,"data":{}}"#,
        r#"{"code":0,"success":true,"data":[]}"#,
        r#"{"success":true,"user_id":null,"data":[]}"#,
        r#"{"success":true,"data":[],"group_ratio":{"GPT":1,"GPT":2}}"#,
        r#"{"success":true,"data":[],"data":[]}"#,
        r#"{"success":true}"#,
        "[]",
    ] {
        assert!(matches!(
            decode::directory(auth, raw.as_bytes()),
            Err(Failure::Network)
        ));
    }
    assert!(matches!(
        decode::directory(auth, br#"{"success":true,"user_id":72,"data":[]}"#),
        Err(Failure::Stale)
    ));
    assert!(session.sign_out());
}

#[test]
fn limits_are_applied_to_wire_order_before_expansion_and_to_sorted_output_afterwards() {
    let mut enabled = vec!["missing"; 64];
    enabled.push("all");
    let mut models = vec![
        json!({"model_name":"not-enabled","quota_type":1,"model_price":1,
            "enable_groups":enabled}),
    ];
    models.resize(2000, Value::Null);
    models.push(
        json!({"model_name":"too-late","quota_type":1,"model_price":1,"enable_groups":["GPT"]}),
    );
    assert!(
        decode_value(Value::Array(models), json!({"GPT":1}))
            .rows
            .is_empty()
    );
    let models = (0..1500)
        .rev()
        .map(|n| {
            json!({
                "model_name":format!("m-{n:04}"),"quota_type":1,"model_price":1,
                "enable_groups":["all"],"description":"x".repeat(400)
            })
        })
        .collect::<Vec<_>>();
    let data = decode_value(Value::Array(models), json!({"B":1,"A":1}));
    assert_eq!(data.rows.len(), 1000);
    assert_eq!(data.groups, ["A"]);
    assert_eq!(data.rows.first().unwrap().model, "m-0000");
    assert_eq!(data.rows.last().unwrap().model, "m-0999");
}
