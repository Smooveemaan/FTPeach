use crate::ipc::CommandResult;
use crate::runtime::startup_prefetch::StartupPrefetch;
use crate::store::Store;
use serde_json::Value;
use tauri::State;

#[tauri::command]
pub async fn tabs_get(
    store: State<'_, Store>,
    prefetch: State<'_, StartupPrefetch>,
) -> CommandResult<Value> {
    if let Some(tabs) = prefetch.take_tabs().await {
        return Ok(tabs);
    }
    Ok(store.get_tabs().await)
}

#[tauri::command]
pub async fn tabs_set(
    store: State<'_, Store>,
    prefetch: State<'_, StartupPrefetch>,
    state: Value,
) -> CommandResult<()> {
    prefetch.invalidate_tabs();
    store.set_tabs(state).await?;
    Ok(())
}

#[tauri::command]
pub async fn tabs_clear(
    store: State<'_, Store>,
    prefetch: State<'_, StartupPrefetch>,
) -> CommandResult<()> {
    prefetch.invalidate_tabs();
    store.clear_tabs().await?;
    Ok(())
}
