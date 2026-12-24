//! Transfer IPC adapters. Workflows live in the application layer.
use crate::ipc::CommandResult;
use crate::local_fs::local_open::ApprovedLocalPaths;
use crate::session::Sessions;
use crate::transfer::progress::ProgressEmitter;
use std::path::Path;
use tauri::State;

fn preflight_recursive_intent(
    approved_paths: &ApprovedLocalPaths,
    intent: &crate::application::recursive_transfer::Intent,
) -> CommandResult<()> {
    for endpoint in [&intent.source, &intent.target] {
        if let crate::application::recursive_transfer::Endpoint::Local { path } = endpoint {
            approved_paths.preflight(Path::new(path))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn transfer_recursive(
    window: tauri::WebviewWindow,
    authorization: State<'_, crate::security::sensitive::AuthorizationState>,
    approved_paths: State<'_, ApprovedLocalPaths>,
    sessions: State<'_, Sessions>,
    progress: State<'_, ProgressEmitter>,
    intent: crate::application::recursive_transfer::Intent,
    authorization_token: Option<String>,
) -> CommandResult<crate::application::recursive_transfer::Report> {
    preflight_recursive_intent(&approved_paths, &intent)?;
    if intent.moving
        && let crate::application::recursive_transfer::Endpoint::Local { path } = &intent.source
    {
        crate::security::sensitive::consume(
            &window,
            &authorization,
            authorization_token.as_deref().unwrap_or(""),
            crate::security::sensitive::SensitiveOperation::FsDelete,
            path,
        )?;
    }
    Ok(crate::application::recursive_transfer::run(&sessions, Some(&progress), intent).await)
}

#[tauri::command]
pub fn transfer_cancel_recursive(
    id: String,
    intent: Option<crate::application::transfer_service::CancelIntent>,
) {
    // Naming no intent means Stop, as it always has.
    crate::application::recursive_transfer::cancel(
        &id,
        intent.unwrap_or(crate::application::transfer_service::CancelIntent::Stop),
    );
}

#[tauri::command]
pub async fn transfer_discard_recursive(
    sessions: State<'_, Sessions>,
    id: String,
) -> CommandResult<()> {
    crate::application::recursive_transfer::discard(&sessions, &id).await
}

/// Returns the verified resumable byte count for a single file transfer only
/// when FTPeach owns a matching incomplete `.part` / staging artifact for this
/// exact source and destination.
#[tauri::command]
pub async fn transfer_check_resumable(
    approved_paths: State<'_, ApprovedLocalPaths>,
    sessions: State<'_, Sessions>,
    direction: String,
    connection_id: String,
    local_path: String,
    remote_path: String,
    expected_size: Option<u64>,
) -> CommandResult<Option<u64>> {
    approved_paths.preflight(Path::new(&local_path))?;
    if !crate::security::connection_guard::is_safe_remote_path_argument(&remote_path) {
        return Ok(None);
    }
    match direction.as_str() {
        "download" => {
            let server = sessions.server_for(&connection_id).await;
            if server.is_empty() {
                return Ok(None);
            }
            let local = std::path::PathBuf::from(local_path);
            let len = tokio::task::spawn_blocking(move || {
                crate::protocol::transfer_file::resumable_len_for_source(
                    &local,
                    &server,
                    &remote_path,
                    expected_size,
                )
            })
            .await
            .ok()
            .flatten();
            Ok(len)
        }
        "upload" => {
            let key = crate::transfer::upload_staging::Key {
                connection_id,
                remote_path,
            };
            Ok(
                crate::transfer::upload_staging::resumable_upload_len(&key, Path::new(&local_path))
                    .await,
            )
        }
        _ => Ok(None),
    }
}

#[tauri::command]
pub fn transfer_validate_remote_copy(
    source_path: String,
    target_path: String,
    source_connection_id: String,
    target_connection_id: String,
    moving: bool,
) -> CommandResult<()> {
    crate::application::transfer_service::transfer_validate_remote_copy(
        source_path,
        target_path,
        source_connection_id,
        target_connection_id,
        moving,
    )
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn transfer_upload(
    approved_paths: State<'_, ApprovedLocalPaths>,
    sessions: State<'_, Sessions>,
    progress: State<'_, ProgressEmitter>,
    connection_id: String,
    transfer_id: String,
    local_path: String,
    remote_path: String,
    resume: bool,
    overwrite: Option<bool>,
) -> CommandResult<()> {
    approved_paths.preflight(Path::new(&local_path))?;
    crate::application::transfer_service::transfer_upload(
        &sessions,
        &progress,
        connection_id,
        transfer_id,
        local_path,
        remote_path,
        resume,
        overwrite,
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn transfer_download(
    approved_paths: State<'_, ApprovedLocalPaths>,
    sessions: State<'_, Sessions>,
    progress: State<'_, ProgressEmitter>,
    connection_id: String,
    transfer_id: String,
    remote_path: String,
    local_path: String,
    resume: bool,
    overwrite: Option<bool>,
) -> CommandResult<()> {
    approved_paths.preflight(Path::new(&local_path))?;
    crate::application::transfer_service::transfer_download(
        &sessions,
        &progress,
        connection_id,
        transfer_id,
        remote_path,
        local_path,
        resume,
        overwrite,
    )
    .await
}

#[tauri::command]
pub async fn transfer_cancel(
    sessions: State<'_, Sessions>,
    connection_id: String,
    transfer_id: String,
    intent: crate::application::transfer_service::CancelIntent,
) -> CommandResult<()> {
    // Linux drag-out rows use the ordinary Stop command for recursive downloads too.
    #[cfg(target_os = "linux")]
    crate::application::recursive_transfer::cancel(&transfer_id, intent);
    crate::application::transfer_service::transfer_cancel(
        &sessions,
        connection_id,
        transfer_id,
        intent,
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn transfer_remote_copy(
    sessions: State<'_, Sessions>,
    progress: State<'_, ProgressEmitter>,
    source_connection_id: String,
    target_connection_id: String,
    transfer_id: String,
    source_path: String,
    target_path: String,
    overwrite: Option<bool>,
) -> CommandResult<()> {
    crate::application::transfer_service::transfer_remote_copy(
        &sessions,
        &progress,
        source_connection_id,
        target_connection_id,
        transfer_id,
        source_path,
        target_path,
        overwrite,
    )
    .await
}

#[tauri::command]
pub async fn transfer_cancel_remote_copy(
    sessions: State<'_, Sessions>,
    source_connection_id: String,
    target_connection_id: String,
    transfer_id: String,
) -> CommandResult<()> {
    crate::application::transfer_service::transfer_cancel_remote_copy(
        &sessions,
        source_connection_id,
        target_connection_id,
        transfer_id,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::recursive_transfer::{Endpoint, Intent};
    use crate::ipc::ErrorCode;

    #[test]
    fn recursive_transfer_preflight_blocks_unapproved_network_source_and_target() {
        let approved = ApprovedLocalPaths::default();
        let make_intent = |source, target| Intent {
            id: "t1".into(),
            source,
            target,
            moving: false,
            overwrite: false,
            skip_existing: false,
            conflict_policy: None,
            resume_from: None,
        };

        let remote_ep = Endpoint::Remote {
            connection_id: "c1".into(),
            path: "/remote".into(),
        };
        let unc_source = make_intent(
            Endpoint::Local {
                path: r"\\evil.example\share\src".into(),
            },
            remote_ep.clone(),
        );
        assert_eq!(
            preflight_recursive_intent(&approved, &unc_source)
                .unwrap_err()
                .code,
            ErrorCode::NetworkPathNotChosen
        );

        let unc_target = make_intent(
            remote_ep,
            Endpoint::Local {
                path: r"\\evil.example\share\dst".into(),
            },
        );
        assert_eq!(
            preflight_recursive_intent(&approved, &unc_target)
                .unwrap_err()
                .code,
            ErrorCode::NetworkPathNotChosen
        );
    }
}
