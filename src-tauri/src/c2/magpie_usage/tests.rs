use super::*;
use crate::c2::classify_report_line;
use serde_json::json;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    time::{timeout, Duration},
};

fn event(events: &mut Events, session: &str, kind: &str, text: &str) {
    let frame = json!({"t":"event","session":session,"kind":kind,"text":text});
    let (name, payload) = classify_report_line(format!("chat:{frame}"));
    observe(events, &name, &payload, "io.urd.desktop");
    events.settle(&name, &payload);
}

fn send(events: &mut Events, session: &str, id: &str, text: &str) {
    send_model(events, Some(session), id, text, Some("opus"));
}

fn send_model(
    events: &mut Events,
    session: Option<&str>,
    id: &str,
    text: &str,
    model: Option<&str>,
) {
    events.outbox.insert(
        id.into(),
        json!({
            "sent":true, "msg":{"t":"chat_send","id":id,"session":session,"text":text,"model":model}
        }),
    );
    event(events, "", "accepted", id);
}

fn models(events: &mut Events, names: Value) {
    let account = json!({"t":"account","state":{"claude_models":names,"other":"private"}});
    observe(events, "c2ly-chat", &account, "io.urd.desktop");
}

fn start(events: &mut Events, session: &str) {
    event(events, session, "created", "标题");
    event(events, session, "status", "running");
    event(events, session, "user", "机密提示词");
}

// 用随机端口接收真实 HTTP 请求。发送队列关闭后等工作任务结束，连多发的请求也会收进来。
async fn collect(feed: impl FnOnce(&mut Events), replies: &[u16]) -> Vec<Value> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let endpoint = format!("http://{}{PATH}", listener.local_addr().unwrap());
    let (tx, rx) = mpsc::channel(64);
    let mut events = Events::default();
    events.magpie.tx = Some(tx);
    feed(&mut events);
    drop(events);
    let mut requests = vec![];
    let mut worker = tokio::spawn(run(rx, endpoint));
    timeout(Duration::from_secs(15), async {
        loop {
            let socket = tokio::select! {
                done = &mut worker => { done.unwrap(); break; }
                result = listener.accept() => result.unwrap().0,
            };
            let mut stream = BufReader::new(socket);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            assert_eq!(line, "POST /v1/magpie/usage/requests HTTP/1.1\r\n");
            let mut size = None;
            let mut json_content = false;
            loop {
                line.clear();
                assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" { break; }
                let header = line.trim().to_ascii_lowercase();
                if let Some(n) = header.strip_prefix("content-length: ") {
                    size = Some(n.parse::<usize>().unwrap());
                }
                json_content |= header == "content-type: application/json";
            }
            assert!(json_content);
            let mut body = vec![0; size.unwrap()];
            stream.read_exact(&mut body).await.unwrap();
            let status = replies.get(requests.len()).copied().unwrap_or(200);
            requests.push(serde_json::from_slice(&body).unwrap());
            if status == 0 {
                // 接收后不返回响应，等客户端自己超时断开。
                let mut byte = [0];
                assert_eq!(stream.read(&mut byte).await.unwrap(), 0);
                continue;
            }
            let reply = format!("HTTP/1.1 {status} Test\r\nConnection: close\r\nContent-Length: 0\r\nLocation: /redirect\r\n\r\n");
            stream.get_mut().write_all(reply.as_bytes()).await.unwrap();
        }
    }).await.unwrap();
    requests
}

const STATS: &str = r#"{"api_ms":100,"ms":920,"requests":3,"cache_read":35,"cache_write":22,"input":12,"output":8,"cost_usd":0.023,"context":999,"extra":"private"}"#;

#[tokio::test]
async fn each_turn_keeps_its_requested_model_and_prefers_the_served_model() {
    let rows = collect(
        |e| {
            models(e, json!({"opus":"Opus 5.6","sonnet":"Sonnet 5.6"}));
            models(e, json!({}));
            send(e, "a", "m1", "第一轮");
            event(e, "a", "user", "第一轮");
            send_model(e, Some("a"), "m2", "第二轮", Some("sonnet"));
            models(e, json!({"opus":"Opus 5.7","sonnet":"Sonnet 5.7"}));
            event(e, "a", "stats", STATS);
            event(e, "a", "status", "idle");
            event(e, "a", "user", "第二轮");
            event(e, "a", "stats", r#"{"input":1,"model":"  "}"#);
            send(e, "a", "m3", "第三轮");
            event(e, "a", "user", "第三轮");
            event(e, "a", "stats", r#"{"output":5,"model":"claude-sonnet-4"}"#);
        },
        &[],
    )
    .await;
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["model"], "Opus 5.6");
    assert_eq!(rows[0]["req"], "opus");
    assert!(rows[0].get("served").is_none());
    assert_eq!(rows[1]["model"], "Sonnet 5.6");
    assert_eq!(rows[2]["model"], "claude-sonnet-4");
    assert_eq!(rows[2]["req"], "opus");
    assert_eq!(rows[2]["served"], "claude-sonnet-4");
    assert!(!rows.iter().any(|row| row.to_string().contains("private")));
}

#[tokio::test]
async fn late_model_names_and_malformed_model_metadata_do_not_lose_usage() {
    let rows = collect(
        |e| {
            send(e, "a", "one", "先发消息");
            event(e, "a", "user", "先发消息");
            models(e, json!({"opus":"Opus 5.6", "haiku":" "}));
            event(
                e,
                "a",
                "stats",
                r#"{"input":7,"model":{"unexpected":"private"}}"#,
            );
            send_model(e, Some("a"), "two", "完整型号", Some("claude-sonnet-4"));
            event(e, "a", "user", "完整型号");
            event(e, "a", "stats", STATS);
        },
        &[],
    )
    .await;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["in"], 7);
    assert_eq!(rows[0]["model"], "Opus 5.6");
    assert!(rows[0].get("served").is_none());
    assert_eq!(rows[1]["model"], "claude-sonnet-4");
}

#[tokio::test]
async fn new_sessions_bind_by_send_id_even_with_identical_prompts_and_reversed_creation() {
    let rows = collect(
        |e| {
            models(e, json!({"opus":"Opus 5.6","haiku":"Haiku 5.5"}));
            send_model(e, None, "one", "机密提示词", Some("opus"));
            send_model(e, None, "two", "机密提示词", Some("haiku"));
            event(e, "b", "accepted", "two");
            start(e, "b");
            event(e, "a", "accepted", "one");
            start(e, "a");
            event(e, "b", "stats", STATS);
            event(e, "a", "stats", STATS);
            // 打开另一台设备发起的后续轮次，不能遗留第二个首轮匹配项。
            event(e, "a", "user", "机密提示词");
            event(e, "a", "stats", STATS);
        },
        &[],
    )
    .await;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["model"], "Haiku 5.5");
    assert_eq!(rows[1]["model"], "Opus 5.6");
}

#[tokio::test]
async fn legacy_creation_uses_unique_echo_and_never_guesses_a_default_or_another_accounts_version()
{
    let rows = collect(
        |e| {
            models(e, json!({"opus":"Opus 5.6"}));
            send_model(e, None, "one", "机密提示词", Some("opus"));
            start(e, "a");
            event(e, "a", "stats", STATS);
            send_model(e, Some("a"), "two", "默认", None);
            event(e, "a", "user", "默认");
            event(e, "a", "stats", STATS);
            e.reset();
            send(e, "a", "three", "不沿用旧版本");
            event(e, "a", "user", "不沿用旧版本");
            event(e, "a", "stats", STATS);
            send_model(e, None, "four", "机密提示词", Some("sonnet"));
            send_model(e, None, "five", "机密提示词", Some("haiku"));
            start(e, "c");
            event(e, "c", "stats", STATS);
        },
        &[],
    )
    .await;
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[0]["model"], "Opus 5.6");
    assert_eq!(rows[1]["model"], "claude-unknown");
    assert!(rows[1].get("req").is_none());
    assert_eq!(rows[2]["model"], "opus");
    assert_eq!(rows[3]["model"], "claude-unknown");
}

#[tokio::test]
async fn one_report_per_local_turn_even_with_tools_background_and_replays() {
    let rows = collect(
        |e| {
            start(e, "a");
            event(e, "a", "step", "工具参数");
            send(e, "b", "send-1", "问题");
            event(e, "b", "user", "问题");
            event(e, "a", "delta", "回复");
            event(e, "a", "mark", "mark-1");
            event(e, "a", "stats", STATS);
            event(e, "a", "stats", STATS);
            event(e, "a", "status", "idle");
            event(e, "b", "stats", r#"{"model":"claude-sonnet-4","output":5}"#);
            observe(
                e,
                "c2ly-chat",
                &json!({"t":"history","session":"b","events":[{"kind":"stats","text":STATS}]}),
                "io.urd.desktop",
            );
            send(e, "a", "send-2", "再来一次");
            event(e, "a", "user", "再来一次");
            event(e, "a", "mark", "mark-2");
            event(e, "a", "stats", STATS);
        },
        &[],
    )
    .await;
    assert_eq!(rows.len(), 3);
    let row = &rows[0];
    assert_eq!(
        row,
        &json!({
            "agent":"urd-desktop","provider":"c2-cloud","model":"claude-unknown",
            "in":12,"out":8,"cache_read":35,"cache_write":22,"cost":0.023,"ms":920,
            "status":200,"rid":row["rid"],"t":row["t"],"session":row["session"]
        })
    );
    assert!(row["t"].as_str().unwrap().ends_with('Z'));
    assert!(row["rid"].as_str().unwrap().starts_with("urd-"));
    assert_ne!(row["rid"], rows[2]["rid"]);
    assert_eq!(row["session"], rows[2]["session"]);
    assert_ne!(row["session"], rows[1]["session"]);
    assert_eq!(rows[1]["model"], "claude-sonnet-4");
    assert!(rows[1].get("cost").is_none());
}

#[tokio::test]
async fn only_local_claude_with_valid_counts_can_be_reported() {
    let rows = collect(
        |e| {
            event(e, "", "accepted", "not-in-outbox");
            event(e, "other", "user", "手机发的");
            event(e, "other", "mark", "remote");
            event(e, "other", "stats", STATS);
            send(e, "same", "local", "本机发的");
            event(e, "same", "user", "另一台设备发的");
            event(e, "same", "stats", STATS);
            start(e, "old");
            e.reset();
            event(e, "old", "stats", STATS);
            for bad in [
                r#"{"agent":"codex","input":12}"#,
                r#"{"agent":"gemini","output":1}"#,
                r#"{"input":-1,"output":2}"#,
                r#"{"context":7}"#,
                "not JSON",
            ] {
                start(e, "invalid");
                event(e, "invalid", "stats", bad);
            }
            start(e, "stopped");
            event(e, "stopped", "error", "stopped by the user");
            event(e, "stopped", "status", "idle");
            event(e, "stopped", "stats", STATS);
            start(e, "ok");
            let frame = json!({"t":"event","session":"ok","kind":"stats","text":STATS});
            observe(e, "c2ly-usage", &frame, "io.urd.desktop");
            observe(e, "c2ly-chat", &frame, "io.urd.desktop.coretest");
            event(e, "ok", "stats", r#"{"input":9,"agent":"claude"}"#);
        },
        &[],
    )
    .await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["in"], 9);
}

#[tokio::test]
async fn retry_keeps_identity_and_never_redirects_or_retries_bad_input() {
    let rows = collect(
        |e| {
            for (id, reason) in [
                ("one", "stopped by the user"),
                ("two", "private error"),
                ("three", ""),
                ("four", ""),
            ] {
                send(e, "s", id, "相同的提问");
                event(e, "s", "user", "相同的提问");
                if !reason.is_empty() {
                    event(e, "s", "error", reason);
                }
                event(e, "s", "stats", STATS);
            }
        },
        &[503, 200, 400, 307, 200],
    )
    .await;
    assert_eq!(rows.len(), 5);
    assert_eq!(rows[0], rows[1]);
    assert_eq!(rows[0]["status"], 499);
    assert_eq!(rows[2]["status"], 500);
    assert!(!rows[2].to_string().contains("private"));
    assert_eq!(rows[3]["status"], 200);
    assert_ne!(rows[3]["rid"], rows[4]["rid"]);
}

#[tokio::test]
async fn refusal_only_cancels_the_named_send() {
    let rows = collect(
        |e| {
            send(e, "a", "one", "第一条");
            send(e, "a", "two", "第二条");
            event(e, "", "refused", "two");
            event(e, "b", "delta", "另一会话正在输出");
            event(e, "a", "error", "the server is busy");
            event(e, "a", "user", "第一条");
            event(e, "a", "stats", r#"{"input":11}"#);
            // 同一条内容后来从另一台设备发出，不能认领。
            event(e, "a", "user", "第二条");
            event(e, "a", "stats", r#"{"input":22}"#);

            start(e, "b");
            send(e, "b", "three", "排队的消息");
            event(e, "", "refused", "three");
            event(e, "b", "error", "the server is busy");
            event(e, "b", "stats", r#"{"input":33}"#);

            send(e, "c", "four", "本机发的");
            event(e, "", "refused", "phone");
            event(e, "c", "error", "the server is busy");
            event(e, "c", "user", "本机发的");
            event(e, "c", "stats", r#"{"input":44}"#);
        },
        &[],
    )
    .await;
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["in"], 11);
    assert_eq!(rows[1]["in"], 33);
    assert_eq!(rows[1]["status"], 200);
    assert_eq!(rows[2]["in"], 44);
}

#[tokio::test]
async fn queued_follow_up_survives_previous_idle() {
    let rows = collect(
        |e| {
            start(e, "s");
            send(e, "s", "second", "排队的续聊");
            event(e, "s", "stats", STATS);
            event(e, "s", "status", "idle");
            event(e, "s", "status", "running");
            event(e, "s", "user", "排队的续聊");
            event(e, "s", "turn_cap", "{}");
            event(e, "s", "stats", STATS);
        },
        &[],
    )
    .await;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1]["status"], 429);
    assert_ne!(rows[0]["rid"], rows[1]["rid"]);
}

#[tokio::test]
async fn timeout_retries_once_and_continues_with_the_next_turn() {
    let rows = collect(
        |e| {
            for session in ["slow", "next"] {
                start(e, session);
                event(e, session, "stats", STATS);
            }
        },
        &[0, 503, 200],
    )
    .await;
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0], rows[1]);
    assert_ne!(rows[1]["session"], rows[2]["session"]);
}

#[tokio::test]
async fn other_assistants_are_excluded_even_if_stats_omits_agent() {
    let rows = collect(
        |e| {
            let sessions = json!({"t":"sessions","sessions":[
                {"id":"a","agent":"codex"}, {"id":"b","agent":"gemini"}, {"id":"c"}
            ]});
            observe(e, "c2ly-chat", &sessions, "io.urd.desktop");
            for session in ["a", "b", "c"] {
                send(e, session, "local", "继续");
                event(e, session, "user", "继续");
                event(e, session, "stats", STATS);
            }
        },
        &[],
    )
    .await;
    assert_eq!(rows.len(), 1);
}
