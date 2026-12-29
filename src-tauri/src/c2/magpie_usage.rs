//! 只旁听内置核心的实时事件。切换窗口、历史回放都不会走到这里。
use super::{Events, Value};
use reqwest::{redirect, Client};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    time::{Duration, Instant},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use tokio::sync::mpsc;

const PATH: &str = "/v1/magpie/usage/requests";

#[derive(Default)]
pub(super) struct Reporter {
    generation: u64,
    models: HashMap<String, String>,
    other_agents: HashSet<String>,
    pending: VecDeque<Pending>,
    refused_session: Option<String>,
    active: HashMap<String, Turn>,
    tx: Option<mpsc::Sender<Report>>,
}

struct RequestedModel {
    id: String,
    name: Option<String>,
}

struct Pending {
    session: String,
    id: String,
    model: Option<RequestedModel>,
    accepted: Instant,
    // 只在内存里比对本机发送与服务器回显，不保存提问，也不把摘要发给 Magpie。
    echo: Option<[u8; 32]>,
}

struct Turn {
    id: String,
    status: u16,
    model: Option<RequestedModel>,
}

struct Report {
    session: String,
    turn: Turn,
    stats: String,
    at: OffsetDateTime,
}

// report 仍持有事件锁。这里只关联轮次并尝试入队，不等 I/O 或队列空位。
// coretest 跑的是模拟对话，不能写进用户的用量。
pub(super) fn observe(events: &mut Events, name: &str, value: &Value, identifier: &str) {
    if name != "c2ly-chat" || identifier.ends_with(".coretest") {
        return;
    }
    let reporter = &mut events.magpie;
    if reporter.generation != events.generation {
        reporter.generation = events.generation;
        reporter.models.clear();
        reporter.other_agents.clear();
        reporter.pending.clear();
        reporter.refused_session = None;
        reporter.active.clear();
    }
    // 与 Urd 模型菜单共用 account.claude_models。没有给新映射时保留本次连接的旧值。
    if value["t"] == "account" {
        if let Some(names) = value["state"]["claude_models"].as_object() {
            let models: HashMap<_, _> = names
                .iter()
                .filter_map(|(id, name)| Some((id.clone(), model_name(name.as_str())?.to_owned())))
                .collect();
            if !models.is_empty() {
                reporter.models = models;
            }
        }
        return;
    }
    // 一个会话的助手不会变。只记非 Claude 的 ID，兼容 stats 没带 agent 的情况。
    if value["t"] == "sessions" {
        if let Some(sessions) = value["sessions"].as_array() {
            reporter.other_agents = sessions
                .iter()
                .filter(|s| other_agent(s["agent"].as_str()))
                .filter_map(|s| s["id"].as_str().map(str::to_owned))
                .collect();
        }
        return;
    }
    if value["t"] != "event" {
        return;
    }
    let kind = match value["kind"].as_str() {
        None | Some("delta" | "thinking_delta" | "agent_text") => return,
        Some(kind) => kind,
    };
    let refused = reporter.refused_session.take();
    let text = value["text"].as_str().unwrap_or_default();
    if kind == "refused" {
        // 0.1.68 可能先 accepted 再按编号拒收。紧随的 error 解释拒收原因，
        // 不代表正在回答的那一轮失败，也不能清掉同一会话里排队的其他消息。
        let id = format!("send-{text}");
        let pending = reporter.pending.iter().position(|p| p.id == id);
        reporter.refused_session = match pending.and_then(|i| reporter.pending.remove(i)) {
            Some(p) => Some(p.session),
            None => match events.outbox.get(text) {
                Some(entry) => entry["msg"]["session"].as_str().map(str::to_owned),
                // 其他设备的消息也会被拒，只有下一条 error 才带会话。
                None => Some(String::new()),
            },
        };
        return;
    }
    if kind == "accepted" {
        reporter.accept(
            text,
            value["session"].as_str().unwrap_or_default(),
            events.outbox.get(text),
        );
        return;
    }
    let Some(session) = value["session"].as_str().filter(|s| !s.is_empty()) else {
        return;
    };
    match kind {
        // C2 只向发起设备发 created，包括从某条消息重来的新分支。
        "created" => {
            if !reporter
                .pending
                .iter()
                .any(|p| p.session == session && p.echo.is_none())
            {
                reporter.expect(session, "first".into(), None, None);
            }
        }
        "user" => reporter.start(session, text),
        "status" if text == "idle" => {
            // 下一条可能已经 accepted，但要等这一轮结束才回显。
            reporter.active.remove(session);
        }
        // 正常轮次的 mark 在 stats 前；中断可能没有 mark，沿用本机消息 ID。
        "mark" if !text.is_empty() => {
            if let Some(turn) = reporter.active.get_mut(session) {
                turn.id = format!("mark-{text}");
            }
        }
        "error"
            if refused
                .as_deref()
                .is_some_and(|s| s.is_empty() || s == session) =>
        {
            // 新对话可能在 created 之后才退回首条消息。
            reporter
                .pending
                .retain(|p| p.session != session || p.echo.is_some());
        }
        "error" | "turn_cap" => {
            // C2 不提供 HTTP 状态，按轮次结果映射，原始报错不出进程。
            if let Some(turn) = reporter.active.get_mut(session) {
                turn.status = if kind == "turn_cap" {
                    429
                } else if text == "stopped by the user"
                    || text.starts_with("[Request interrupted by user")
                {
                    499
                } else {
                    500
                };
            } else {
                reporter.pending.retain(|p| p.session != session);
            }
        }
        "stats" => {
            let Some(mut turn) = reporter.active.remove(session) else {
                return;
            };
            if reporter.other_agents.contains(session) {
                return;
            }
            // 第一次上线时，版本表可能晚于发送确认到达。
            if let Some(model) = &mut turn.model {
                if model.name.is_none() {
                    model.name = reporter.models.get(&model.id).cloned();
                }
            }
            let tx = reporter.tx.get_or_insert_with(|| {
                let (tx, rx) = mpsc::channel(64);
                tauri::async_runtime::spawn(run(rx, format!("http://127.0.0.1:3425{PATH}")));
                tx
            });
            let _ = tx.try_send(Report {
                session: session.into(),
                turn,
                stats: text.into(),
                at: OffsetDateTime::now_utc(),
            });
        }
        _ => {}
    }
}

fn other_agent(agent: Option<&str>) -> bool {
    agent.is_some_and(|name| !name.is_empty() && name != "claude")
}

fn model_name(value: Option<&str>) -> Option<&str> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 256 && !s.chars().any(char::is_control))
}

impl Reporter {
    fn accept(&mut self, message: &str, session: &str, entry: Option<&Value>) {
        let id = format!("send-{message}");
        // 首次确认后发件箱就会移除该条。新对话的第二次确认用同一个编号给出会话 ID。
        if let Some(p) = self.pending.iter_mut().find(|p| p.id == id) {
            if p.session.is_empty() && !session.is_empty() {
                p.session = session.into();
                p.echo = None;
            }
            return;
        }
        let Some(entry) = entry.filter(|e| e["sent"] == true) else {
            return;
        };
        let msg = &entry["msg"];
        let Some(prompt) = msg["text"].as_str() else {
            return;
        };
        if other_agent(msg["agent"].as_str()) {
            return;
        }
        let existing = msg["session"].as_str().filter(|s| !s.is_empty());
        let echo = (existing.is_some() || session.is_empty()).then_some(prompt);
        self.expect(
            existing.unwrap_or(session),
            id,
            echo,
            model_name(msg["model"].as_str()),
        );
    }

    fn expect(&mut self, session: &str, id: String, prompt: Option<&str>, model: Option<&str>) {
        if self.pending.len() == 64 {
            self.pending.pop_front();
        }
        self.pending.push_back(Pending {
            session: session.into(),
            id,
            model: model.map(|id| RequestedModel {
                id: id.into(),
                name: self.models.get(id).cloned(),
            }),
            accepted: Instant::now(),
            echo: prompt.map(|s| Sha256::digest(s).into()),
        });
    }

    fn start(&mut self, session: &str, text: &str) {
        self.active.remove(session);
        // 断线可能错过回显，过了 C2 的消息 ID 去重期就不再拿旧消息匹配。
        self.pending
            .retain(|p| p.accepted.elapsed() < Duration::from_secs(10 * 60));
        let mut echo: Option<[u8; 32]> = None;
        let found = self.pending.iter().position(|p| {
            p.session == session
                && p.echo.is_none_or(|digest| {
                    digest == *echo.get_or_insert_with(|| Sha256::digest(text).into())
                })
        });
        let Some(mut p) = found.and_then(|i| self.pending.remove(i)) else {
            return;
        };
        if p.id == "first" && self.pending.iter().any(|p| p.session.is_empty()) {
            // 老服务器只确认一次。仅在回显唯一匹配时使用新对话的请求模型。
            let digest = *echo.get_or_insert_with(|| Sha256::digest(text).into());
            let mut matches = self
                .pending
                .iter()
                .enumerate()
                .filter(|(_, p)| p.session.is_empty() && p.echo == Some(digest));
            if let Some((i, _)) = matches.next() {
                if matches.next().is_none() {
                    p.model = self.pending.remove(i).and_then(|request| request.model);
                }
            }
        }
        self.active.insert(
            p.session,
            Turn {
                id: if p.echo.is_none() {
                    "first".into()
                } else {
                    p.id
                },
                status: 200,
                model: p.model,
            },
        );
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Stats {
    agent: Option<String>,
    // 非字符串按缺失处理，不能让一个可选字段丢掉整轮用量。
    model: Value,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    cost_usd: Option<f64>,
    ms: Option<u64>,
}

impl Report {
    fn record(&self) -> Option<Value> {
        let s: Stats = serde_json::from_str(&self.stats).ok()?;
        if other_agent(s.agent.as_deref())
            || [s.input, s.output, s.cache_read, s.cache_write] == [0; 4]
        {
            return None;
        }
        let served = model_name(s.model.as_str());
        let requested = self.turn.model.as_ref();
        let model = served
            .or_else(|| requested.map(|m| m.name.as_deref().unwrap_or(&m.id)))
            .unwrap_or("claude-unknown");
        let session = format!("urd-{:x}", Sha256::digest(&self.session));
        let rid = format!(
            "urd-{:x}",
            Sha256::digest(format!("{session}:{}", self.turn.id))
        );
        let mut record = json!({
            "agent": "urd-desktop", "provider": "c2-cloud", "model": model,
            "session": session, "rid": rid, "status": self.turn.status,
            "t": self.at.format(&Rfc3339).ok()?,
            "in": s.input, "out": s.output, "cache_read": s.cache_read, "cache_write": s.cache_write,
        });
        if let Some(requested) = requested {
            record["req"] = json!(requested.id);
        }
        if let Some(served) = served {
            record["served"] = json!(served);
        }
        if let Some(cost) = s.cost_usd.filter(|c| *c >= 0.0) {
            record["cost"] = json!(cost);
        }
        if let Some(ms) = s.ms {
            record["ms"] = json!(ms);
        }
        Some(record)
    }
}

async fn run(mut rx: mpsc::Receiver<Report>, endpoint: String) {
    let Ok(client) = Client::builder()
        .no_proxy()
        .redirect(redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return;
    };
    while let Some(report) = rx.recv().await {
        let Some(record) = report.record() else {
            continue;
        };
        // 连接中断或服务暂时不可用时重发一次。Magpie 按 rid 去重。
        for attempt in 0..2 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            match client.post(&endpoint).json(&record).send().await {
                Ok(response) if response.status().is_server_error() => {}
                Err(error) if error.is_timeout() || error.is_request() => {}
                _ => break,
            }
        }
    }
}

#[cfg(test)]
mod tests;
