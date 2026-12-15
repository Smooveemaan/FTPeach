//! Tracks Linux notifications and their Wayland activation tokens on one D-Bus connection.

use anyhow::{Context, Result};
use gtk::prelude::GtkWindowExt;
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tauri::{AppHandle, Manager};
use zbus::{
    blocking::{Connection, MessageIterator},
    zvariant::Value,
};

const DESTINATION: &str = "org.freedesktop.Notifications";
const PATH: &str = "/org/freedesktop/Notifications";
const DESKTOP_ENTRY: &str = "FTPeach";

fn notification_identity<'a>(
    flatpak_id: Option<&'a str>,
    resource_icon: &'a str,
) -> (&'a str, &'a str) {
    match flatpak_id {
        Some(id) => (id, id),
        None => (DESKTOP_ENTRY, resource_icon),
    }
}

#[derive(Default)]
struct Notifications(Mutex<Option<Arc<Client>>>);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Capabilities {
    actions: bool,
    body_markup: bool,
}

impl Capabilities {
    fn query(connection: &Connection) -> Result<Self> {
        let reply = connection
            .call_method(
                Some(DESTINATION),
                PATH,
                Some(DESTINATION),
                "GetCapabilities",
                &(),
            )
            .and_then(|message| message.body().deserialize::<Vec<String>>());
        match reply {
            Ok(caps) => Ok(Self {
                actions: caps.iter().any(|cap| cap == "actions"),
                body_markup: caps.iter().any(|cap| cap == "body-markup"),
            }),
            Err(error) if is_reconnectable_error(&error) => Err(error.into()),
            Err(error) => {
                log::debug!("could not query Linux notification capabilities: {error}");
                Ok(Self::default())
            }
        }
    }
}

struct AliveGuard(Arc<AtomicBool>);

impl Drop for AliveGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

struct Client {
    connection: Connection,
    shown: Arc<Mutex<HashMap<u32, Option<String>>>>,
    alive: Arc<AtomicBool>,
    capabilities: Capabilities,
}

impl Drop for Client {
    fn drop(&mut self) {
        self.mark_dead();
    }
}

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

fn escape_pango(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn is_invalid_id_error(error: &zbus::Error) -> bool {
    matches!(
        error,
        zbus::Error::MethodError(name, _, _) if name.as_str().ends_with(".InvalidId")
    )
}

fn is_reconnectable_error(error: &zbus::Error) -> bool {
    match error {
        zbus::Error::InputOutput(_) | zbus::Error::Failure(_) => true,
        zbus::Error::MethodError(name, _, _) => matches!(
            name.as_str(),
            "org.freedesktop.DBus.Error.ServiceUnknown"
                | "org.freedesktop.DBus.Error.NameHasNoOwner"
                | "org.freedesktop.DBus.Error.NoReply"
                | "org.freedesktop.DBus.Error.Disconnected"
        ),
        _ => false,
    }
}

impl Notifications {
    fn invalidate_if_same(&self, failed: &Arc<Client>) {
        let mut slot = lock(&self.0);
        if slot
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, failed))
        {
            *slot = None;
        }
    }

    fn get_or_connect(&self, connect: impl FnOnce() -> Result<Arc<Client>>) -> Result<Arc<Client>> {
        let mut slot = lock(&self.0);
        if slot.as_ref().is_none_or(|client| !client.is_alive()) {
            *slot = Some(connect()?);
        }
        slot.as_ref()
            .context("notification connection unavailable")
            .cloned()
    }
}

impl Client {
    fn new(
        connection: Connection,
        on_click: impl Fn(Option<String>) + Send + 'static,
    ) -> Result<Arc<Self>> {
        let shown = Arc::new(Mutex::new(HashMap::<u32, Option<String>>::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let capabilities = Capabilities::query(&connection)?;
        let rule = zbus::MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .sender(DESTINATION)?
            .path(PATH)?
            .interface(DESTINATION)?
            .build();
        let signals = MessageIterator::for_match_rule(rule, &connection, None)?;
        let client = Arc::new(Self {
            connection,
            shown,
            alive: alive.clone(),
            capabilities,
        });
        let weak = Arc::downgrade(&client);
        std::thread::Builder::new()
            .name("linux-notifications".into())
            .spawn(move || {
                let _guard = AliveGuard(alive);
                for signal in signals {
                    let (Some(client), Ok(signal)) = (weak.upgrade(), signal) else {
                        return;
                    };
                    let header = signal.header();
                    match header.member().map(|member| member.as_str()) {
                        Some("ActivationToken") => {
                            if let Ok((id, token)) = signal.body().deserialize::<(u32, String)>()
                                && let Some(saved) = lock(&client.shown).get_mut(&id)
                            {
                                *saved = Some(token);
                            }
                        }
                        Some("ActionInvoked") => {
                            if let Ok((id, action)) = signal.body().deserialize::<(u32, String)>() {
                                let token = lock(&client.shown).get(&id).cloned();
                                if action == "default"
                                    && let Some(token) = token
                                {
                                    on_click(token);
                                }
                            }
                        }
                        Some("NotificationClosed") => {
                            if let Ok((id, _reason)) = signal.body().deserialize::<(u32, u32)>() {
                                lock(&client.shown).remove(&id);
                            }
                        }
                        _ => {}
                    }
                }
            })?;
        Ok(client)
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn mark_dead(&self) {
        if self.alive.swap(false, Ordering::SeqCst) {
            // Closing the connection unblocks the signal-listener thread so
            // replacing a dead client never leaks an OS thread or D-Bus socket.
            let _ = self.connection.clone().close();
        }
    }

    fn show(&self, title: &str, body: &str, icon: &str) -> Result<()> {
        let flatpak_id = crate::app_config::flatpak_app_id();
        let (desktop_entry, icon) = notification_identity(flatpak_id.as_deref(), icon);
        let hints = HashMap::from([("desktop-entry", Value::from(desktop_entry))]);
        let actions: Vec<&str> = if self.capabilities.actions {
            vec!["default", ""]
        } else {
            Vec::new()
        };
        let body: Cow<'_, str> = if self.capabilities.body_markup {
            Cow::Owned(escape_pango(body))
        } else {
            Cow::Borrowed(body)
        };
        // Record the returned id before the listener can consume an immediate click.
        let mut shown = lock(&self.shown);
        let reply = self.connection.call_method(
            Some(DESTINATION),
            PATH,
            Some(DESTINATION),
            "Notify",
            &(
                DESKTOP_ENTRY,
                0u32,
                icon,
                title,
                body.as_ref(),
                actions,
                hints,
                -1i32,
            ),
        );
        let message = match reply {
            Ok(message) => message,
            Err(error) => {
                if is_reconnectable_error(&error) {
                    self.mark_dead();
                }
                return Err(error.into());
            }
        };
        let id: u32 = message.body().deserialize()?;
        shown.insert(id, None);
        Ok(())
    }

    fn clear(&self) -> Result<()> {
        let ids = lock(&self.shown).keys().copied().collect::<Vec<_>>();
        let mut result = Ok(());
        for id in ids {
            match self.connection.call_method(
                Some(DESTINATION),
                PATH,
                Some(DESTINATION),
                "CloseNotification",
                &(id,),
            ) {
                Ok(_) => {
                    lock(&self.shown).remove(&id);
                }
                Err(error) if is_invalid_id_error(&error) => {
                    lock(&self.shown).remove(&id);
                }
                Err(error) => {
                    if is_reconnectable_error(&error) {
                        self.mark_dead();
                    }
                    result = Err(error.into());
                }
            }
        }
        result
    }
}

/// Installs the state shared by delivered Linux notifications.
pub fn register_identity(app: &AppHandle) {
    app.manage(Notifications::default());
}

/// Delivers a transfer notification with its desktop identity and activation action.
pub fn show(app: &AppHandle, title: &str, body: &str) -> Result<(), String> {
    let state = app
        .try_state::<Notifications>()
        .ok_or_else(|| "Linux notification state is not initialized".to_string())?;
    let result = (|| -> Result<()> {
        let active = state.get_or_connect(|| {
            let app = app.clone();
            Client::new(Connection::session()?, move |token| {
                let handle = app.clone();
                if let Err(error) = app.run_on_main_thread(move || {
                    if let Some(window) = handle.get_webview_window("main")
                        && let Some(token) = token
                        && let Ok(window) = window.gtk_window()
                    {
                        window.set_startup_id(&token);
                    }
                    super::handle_notification_action(&handle);
                }) {
                    log::warn!("could not activate the notification window: {error}");
                }
            })
        })?;
        let icon = match crate::app_config::flatpak_app_id() {
            Some(id) => id,
            None => app
                .path()
                .resolve("icons/app-icon.png", tauri::path::BaseDirectory::Resource)?
                .to_string_lossy()
                .into_owned(),
        };
        let outcome = active.show(title, body, &icon);
        if !active.is_alive() {
            state.invalidate_if_same(&active);
        }
        outcome
    })();
    result.map_err(|error| error.to_string())
}

/// Dismisses this application's notifications when its main window gains focus.
pub fn clear_delivered(app: &AppHandle) {
    let client = {
        let Some(notifications) = app.try_state::<Notifications>() else {
            return;
        };
        let mut slot = lock(&notifications.0);
        if slot.as_ref().is_some_and(|client| !client.is_alive()) {
            *slot = None;
            return;
        }
        slot.clone()
    };
    if let Some(client) = client {
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(error) = client.clear() {
                log::warn!("could not clear delivered notifications: {error}");
            }
            if !client.is_alive()
                && let Some(notifications) = handle.try_state::<Notifications>()
            {
                notifications.invalidate_if_same(&client);
            }
        });
    }
}

#[cfg(test)]
mod tests;
