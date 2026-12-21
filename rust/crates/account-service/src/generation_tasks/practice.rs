use super::{Failure, Query};
use serde_json::json;
use std::sync::atomic::Ordering;

pub(crate) fn sample(query: &Query) -> Result<String, Failure> {
    let owner = query.owner.user_id();
    let count = match owner {
        71 => 24,
        72 => 3,
        _ => return Err(Failure::Offline),
    };
    let now = (crate::now() / 1000) as i64 / 3600 * 3600;
    let filter = &query.filters;
    let mut all = Vec::new();
    for i in 1..=count {
        let id = format!("demo-{owner}-{i:03}");
        let platform = if i % 2 == 0 { "video" } else { "image" };
        let action = if i % 3 == 0 { "EDIT" } else { "GENERATE" };
        let submitted = now - i * 1800;
        let status = match i {
            1 => "SUCCESS",
            2 if query.demo.load(Ordering::Acquire) => "SUCCESS",
            2 => "IN_PROGRESS",
            9 => "UNKNOWN",
            _ => [
                "QUEUED",
                "NOT_START",
                "SUBMITTED",
                "FAILURE",
                "SUCCESS",
                "CHECKING",
                "IN_PROGRESS",
            ][i as usize % 7],
        };
        if !id.contains(&filter.task_id)
            || !platform.contains(&filter.platform)
            || !action.contains(&filter.action)
            || (!filter.status.is_empty() && filter.status != status)
            || query.start.is_some_and(|t| submitted < t)
            || query.end.is_some_and(|t| submitted > t)
        {
            continue;
        }
        let progress = match status {
            "SUCCESS" => "100%",
            "IN_PROGRESS" => "70%",
            _ => "0%",
        };
        let done = matches!(status, "SUCCESS" | "FAILURE");
        all.push(json!({"id":i,"user_id":owner,"task_id":id,"platform":platform,"group":"创作","quota":if done {i*1000} else {0},
            "action":action,"status":status,"progress":progress,"submit_time":submitted,"start_time":submitted+5,
            "finish_time":if done{submitted+240}else{0},"properties":{"origin_model_name":if i%2==0{"星图视频"}else{"山海绘图"}},
            "fail_reason":if status=="FAILURE"{"演示任务处理超时"}else{""},
            "result_url":if status=="SUCCESS"{format!("https://results.example.test/{id}")}else{String::new()}}));
    }
    let total = all.len();
    let offset = (query.page - 1) * query.page_size;
    let items: Vec<_> = all
        .into_iter()
        .skip(offset as usize)
        .take(query.page_size as usize)
        .collect();
    if items
        .iter()
        .any(|row| row["id"] == 2 && row["status"] == "IN_PROGRESS")
    {
        query.demo.store(true, Ordering::Release);
    }
    Ok(json!({"success":true,"user_id":owner,"data":{"page":query.page,"page_size":query.page_size,"total":total,"items":items}}).to_string())
}
