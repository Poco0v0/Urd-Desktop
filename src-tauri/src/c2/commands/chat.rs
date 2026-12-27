//! Adapted from c2lycloud/c2-cloud-client 162274b, apps/desktop/src-tauri/src/main.rs.
//! Apache-2.0, Copyright 2026 The C2 Cloud authors.
use c2ly_protocol::ClientMsg;
use serde_json::{json, Value};

/// Conversations: what the user types goes to the server over the live connection.
#[tauri::command]
pub(crate) fn chat_send(
    session: Option<String>,
    text: String,
    model: Option<String>,
    effort: Option<String>,
) -> Result<(), String> {
    c2ly_core::chat::send(ClientMsg::ChatSend {
        session,
        text,
        model,
        effort,
        images: Vec::new(),
        folder: None,
        plan: None,
        place: None,
        ask: None,
        agent: None,
        id: None,
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn stop_here(state: tauri::State<super::super::Core>, session: String) -> Value {
    // The computer's part ends now, line or no line. The server is told now, or by the core once
    // it is reached again: `known` says it knows which turn that was.
    let (what, told) = c2ly_core::stop_now(&session, false);
    let known = what.is_some();
    if let Some(what) = what {
        state.events.lock().unwrap().owe(session, what);
    }
    json!({ "told": told, "known": known })
}

#[tauri::command]
pub(crate) fn chat_list() -> Result<(), String> {
    c2ly_core::chat::send(ClientMsg::ChatList).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn chat_history(session: String) -> Result<(), String> {
    c2ly_core::chat::send(ClientMsg::ChatHistory {
        session,
        before: None,
        live: false,
    })
    .map_err(|e| e.to_string())
}
