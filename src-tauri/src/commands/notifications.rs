use crate::ipc::{CommandError, CommandResult};
use crate::runtime::notification;
use crate::store::Store;
use serde::Deserialize;
use tauri::{AppHandle, Manager, State};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TransferSummary {
    #[serde(default)]
    succeeded: u32,
    #[serde(default)]
    failed: u32,
    title: String,
    body: String,
}

/// Whether finished transfers deserve a notification at all: the setting is
/// on (it is unless switched off) and at least one file ended either way.
fn wants_notification(settings: &crate::store::JsonMap, summary: &TransferSummary) -> bool {
    let enabled = settings
        .get("notifyOnTransferComplete")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    enabled && (summary.succeeded > 0 || summary.failed > 0)
}

fn any_focused(states: impl IntoIterator<Item = Option<bool>>) -> bool {
    states.into_iter().any(|focused| focused.unwrap_or(false))
}

fn should_notify(app: &AppHandle) -> bool {
    !any_focused(
        app.webview_windows()
            .values()
            .map(|window| window.is_focused().ok()),
    )
}

#[tauri::command]
pub async fn notifications_transfers_complete(
    app: AppHandle,
    store: State<'_, Store>,
    summary: TransferSummary,
) -> CommandResult<()> {
    if !wants_notification(&store.get_settings().await, &summary) || !should_notify(&app) {
        return Ok(());
    }

    let handle = app.clone();
    let title = summary.title;
    let body = summary.body;
    tauri::async_runtime::spawn_blocking(move || notification::show(&handle, &title, &body))
        .await
        .map_err(|error| CommandError::from_anyhow(&anyhow::anyhow!(error)))?
        .map_err(|error| CommandError::from_anyhow(&anyhow::anyhow!(error)))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(succeeded: u32, failed: u32) -> TransferSummary {
        TransferSummary {
            succeeded,
            failed,
            ..Default::default()
        }
    }

    #[test]
    fn switching_the_setting_off_silences_finished_transfers() {
        let mut settings = crate::store::JsonMap::new();
        assert!(wants_notification(&settings, &summary(1, 0)));
        settings.insert("notifyOnTransferComplete".into(), true.into());
        assert!(wants_notification(&settings, &summary(0, 1)));
        settings.insert("notifyOnTransferComplete".into(), false.into());
        assert!(!wants_notification(&settings, &summary(3, 2)));
    }

    #[test]
    fn a_queue_that_ended_with_nothing_done_says_nothing() {
        assert!(!wants_notification(
            &crate::store::JsonMap::new(),
            &summary(0, 0)
        ));
    }

    #[test]
    fn focus_on_any_open_window_suppresses_notification() {
        // Main unfocused, child confirmation dialog focused -> suppress.
        assert!(any_focused([Some(false), Some(true)]));
        // Main focused, no other windows -> suppress.
        assert!(any_focused([Some(true)]));
        // Both windows unfocused or unreadable -> allow notification.
        assert!(!any_focused([Some(false), Some(false)]));
        assert!(!any_focused([Some(false), None]));
        assert!(!any_focused([]));
    }
}
