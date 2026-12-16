use dbus::MessageType;
use dbus::arg::{PropMap, RefArg, Variant, prop_cast};
use dbus::blocking::{Connection, stdintf::org_freedesktop_dbus::Properties};
use dbus::message::MatchRule;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

const PORTAL_UNKNOWN: u8 = 0;
const PORTAL_UNLOCKED: u8 = 1;
const PORTAL_LOCKED: u8 = 2;
const PORTAL_UNAVAILABLE: u8 = 3;

struct ReusableBus<C> {
    connection: Option<C>,
}

impl<C> ReusableBus<C> {
    const fn new() -> Self {
        Self { connection: None }
    }

    fn query(
        &mut self,
        mut connect: impl FnMut() -> Option<C>,
        mut probe: impl FnMut(&C) -> Result<bool, dbus::Error>,
    ) -> Option<bool> {
        let reused = self.connection.is_some();
        if self.connection.is_none() {
            self.connection = connect();
        }
        let conn = self.connection.as_ref()?;
        match probe(conn) {
            Ok(locked) => Some(locked),
            Err(_) if reused => {
                // The cached D-Bus connection may have been dropped (e.g.
                // dbus-daemon restart); reconnect once and retry.
                self.connection = connect();
                let fresh = self.connection.as_ref()?;
                match probe(fresh) {
                    Ok(locked) => Some(locked),
                    Err(_) => {
                        self.connection = None;
                        None
                    }
                }
            }
            Err(_) => {
                self.connection = None;
                None
            }
        }
    }
}

static SYSTEM_BUS: Mutex<ReusableBus<Connection>> = Mutex::new(ReusableBus::new());
static PORTAL_STATE: OnceLock<Arc<AtomicU8>> = OnceLock::new();

pub(super) async fn session_locked_async() -> Option<bool> {
    if crate::app_config::is_flatpak() {
        return portal_session_locked();
    }
    let login1 = tokio::task::spawn_blocking(|| {
        let mut bus = SYSTEM_BUS.lock().ok()?;
        bus.query(|| Connection::new_system().ok(), locked_hint)
    })
    .await
    .ok()
    .flatten();
    login1.or_else(portal_session_locked)
}

fn locked_hint(connection: &Connection) -> Result<bool, dbus::Error> {
    // "auto" also resolves the graphical session for a systemd user service.
    connection
        .with_proxy(
            "org.freedesktop.login1",
            "/org/freedesktop/login1/session/auto",
            Duration::from_millis(250),
        )
        .get("org.freedesktop.login1.Session", "LockedHint")
}

fn portal_session_locked() -> Option<bool> {
    let state = PORTAL_STATE.get_or_init(|| {
        let state = Arc::new(AtomicU8::new(PORTAL_UNKNOWN));
        let worker_state = state.clone();
        let _ = std::thread::Builder::new()
            .name("ftpeach-portal-lock".into())
            .spawn(move || {
                let stop = Arc::new(AtomicBool::new(false));
                let result = Connection::new_session().and_then(|conn| {
                    run_portal_monitor(conn, worker_state.clone(), stop, Duration::from_secs(3600))
                });
                if let Err(error) = result {
                    log::debug!("org.freedesktop.portal.Inhibit monitor unavailable: {error}");
                }
                worker_state.store(PORTAL_UNAVAILABLE, Ordering::Release);
            });
        state
    });
    match state.load(Ordering::Acquire) {
        PORTAL_LOCKED => Some(true),
        PORTAL_UNLOCKED => Some(false),
        _ => None,
    }
}

fn portal_session_path(unique_name: &str, token: &str) -> String {
    let sender = unique_name.trim_start_matches(':').replace('.', "_");
    format!("/org/freedesktop/portal/desktop/session/{sender}/{token}")
}

fn run_portal_monitor(
    connection: Connection,
    state: Arc<AtomicU8>,
    stop: Arc<AtomicBool>,
    poll_timeout: Duration,
) -> Result<(), dbus::Error> {
    let token = format!("ftpeach_lock_{}", uuid::Uuid::new_v4().simple());
    let expected_session = portal_session_path(&connection.unique_name(), &token);
    let rule = MatchRule::new_signal("org.freedesktop.portal.Inhibit", "StateChanged")
        .with_sender("org.freedesktop.portal.Desktop")
        .with_path("/org/freedesktop/portal/desktop");
    connection.add_match_no_cb(&rule.match_str())?;

    let mut options: PropMap = HashMap::new();
    options.insert(
        "session_handle_token".to_owned(),
        Variant(Box::new(token) as Box<dyn RefArg>),
    );
    let proxy = connection.with_proxy(
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        Duration::from_secs(2),
    );
    let (_handle,): (dbus::Path<'static>,) = proxy.method_call(
        "org.freedesktop.portal.Inhibit",
        "CreateMonitor",
        ("", options),
    )?;

    let mut screensaver_active = false;
    let mut session_state = 1u32;

    while !stop.load(Ordering::Acquire) {
        match connection.channel().blocking_pop_message(poll_timeout) {
            Ok(Some(message))
                if message.msg_type() == MessageType::Signal
                    && message.interface().as_deref() == Some("org.freedesktop.portal.Inhibit")
                    && message.member().as_deref() == Some("StateChanged") =>
            {
                if let Ok((session_handle, props)) = message.read2::<dbus::Path<'_>, PropMap>() {
                    if &*session_handle != expected_session {
                        continue;
                    }
                    let saw_screensaver = prop_cast::<bool>(&props, "screensaver-active").copied();
                    let saw_session = prop_cast::<u32>(&props, "session-state").copied();
                    if let Some(active) = saw_screensaver {
                        screensaver_active = active;
                    }
                    if let Some(next_state) = saw_session {
                        session_state = next_state;
                        // XDG Inhibit portal requires QueryEndResponse within 1 s of Query End (2).
                        if next_state == 2 {
                            let _: Result<(), dbus::Error> = proxy.method_call(
                                "org.freedesktop.portal.Inhibit",
                                "QueryEndResponse",
                                (session_handle,),
                            );
                        }
                    }
                    if saw_screensaver.is_some() || saw_session.is_some() {
                        let locked = screensaver_active || session_state == 3;
                        state.store(
                            if locked {
                                PORTAL_LOCKED
                            } else {
                                PORTAL_UNLOCKED
                            },
                            Ordering::Release,
                        );
                    }
                }
            }
            Ok(Some(_)) | Ok(None) => {}
            Err(_) => break,
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_inputs::linux::TestBus;
    use dbus::{MessageType, arg::Variant, channel::Sender};

    #[test]
    fn reads_locked_and_unlocked_hints_and_rejects_missing_service() {
        let bus = TestBus::start();
        let client = bus.connect();
        assert!(locked_hint(&client).is_err());
        let server = bus.connect();
        server
            .request_name("org.freedesktop.login1", false, false, false)
            .unwrap();
        let worker = std::thread::spawn(move || {
            for locked in [false, true] {
                let message = loop {
                    let message = server
                        .channel()
                        .blocking_pop_message(Duration::from_secs(2))
                        .unwrap()
                        .unwrap();
                    if message.msg_type() == MessageType::MethodCall {
                        break message;
                    }
                };
                assert_eq!(
                    message.path().unwrap().to_string(),
                    "/org/freedesktop/login1/session/auto"
                );
                let (interface, property): (String, String) = message.read2().unwrap();
                assert_eq!(interface, "org.freedesktop.login1.Session");
                assert_eq!(property, "LockedHint");
                server
                    .send(message.method_return().append1(Variant(locked)))
                    .unwrap();
                server.channel().flush();
            }
        });
        assert_eq!(locked_hint(&client).ok(), Some(false));
        assert_eq!(locked_hint(&client).ok(), Some(true));
        worker.join().unwrap();
    }

    #[test]
    fn reusable_bus_reuses_connection_and_reconnects_after_disconnect() {
        let mut bus = ReusableBus::<usize>::new();
        let mut connects = 0usize;

        let make_connect = |connects: &mut usize| {
            *connects += 1;
            Some(*connects)
        };

        // Two successful queries reuse connection #1 without reconnecting.
        assert_eq!(
            bus.query(|| make_connect(&mut connects), |_| Ok(false)),
            Some(false)
        );
        assert_eq!(
            bus.query(|| make_connect(&mut connects), |_| Ok(true)),
            Some(true)
        );
        assert_eq!(connects, 1);

        // When connection #1 fails, ReusableBus reconnects once (connection #2) and succeeds.
        let res = bus.query(
            || make_connect(&mut connects),
            |conn| {
                if *conn == 1 {
                    Err(dbus::Error::new_failed("disconnected"))
                } else {
                    Ok(true)
                }
            },
        );
        assert_eq!(res, Some(true));
        assert_eq!(connects, 2);

        // Subsequent query reuses connection #2.
        assert_eq!(
            bus.query(
                || make_connect(&mut connects),
                |conn| {
                    assert_eq!(*conn, 2);
                    Ok(false)
                }
            ),
            Some(false)
        );
        assert_eq!(connects, 2);
    }

    fn wait_for_portal_state(state: &AtomicU8, expected: u8) {
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            if state.load(Ordering::Acquire) == expected {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(state.load(Ordering::Acquire), expected);
    }

    #[test]
    fn portal_monitor_tracks_screensaver_and_session_ending_over_dbus() {
        let bus = TestBus::start();
        let server = bus.connect();
        server
            .request_name("org.freedesktop.portal.Desktop", false, false, false)
            .unwrap();
        let client = bus.connect();
        let client_name = client.unique_name().to_string();
        let state = Arc::new(AtomicU8::new(PORTAL_UNKNOWN));
        let stop = Arc::new(AtomicBool::new(false));
        let worker = std::thread::spawn({
            let state = state.clone();
            let stop = stop.clone();
            move || run_portal_monitor(client, state, stop, Duration::from_millis(100))
        });

        let request = loop {
            let message = server
                .channel()
                .blocking_pop_message(Duration::from_secs(2))
                .unwrap()
                .unwrap();
            if message.msg_type() == MessageType::MethodCall {
                break message;
            }
        };
        assert_eq!(
            request.interface().as_deref(),
            Some("org.freedesktop.portal.Inhibit")
        );
        assert_eq!(request.member().as_deref(), Some("CreateMonitor"));
        let (_window, opts): (String, PropMap) = request.read2().unwrap();
        let token = prop_cast::<String>(&opts, "session_handle_token")
            .unwrap()
            .clone();
        let expected_session = portal_session_path(&client_name, &token);
        let req_path = dbus::Path::new("/org/freedesktop/portal/desktop/request/1/req").unwrap();
        server
            .send(request.method_return().append1(req_path))
            .unwrap();
        server.channel().flush();

        let emit_state = |session: &str, screensaver: Option<bool>, session_state: Option<u32>| {
            let mut props: PropMap = HashMap::new();
            if let Some(active) = screensaver {
                props.insert(
                    "screensaver-active".to_owned(),
                    Variant(Box::new(active) as Box<dyn RefArg>),
                );
            }
            if let Some(st) = session_state {
                props.insert(
                    "session-state".to_owned(),
                    Variant(Box::new(st) as Box<dyn RefArg>),
                );
            }
            let session_path = dbus::Path::new(session).unwrap();
            let signal = dbus::Message::new_signal(
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.portal.Inhibit",
                "StateChanged",
            )
            .unwrap()
            .append2(session_path, props);
            server.send(signal).unwrap();
            server.channel().flush();
        };

        emit_state(&expected_session, Some(false), Some(1));
        wait_for_portal_state(&state, PORTAL_UNLOCKED);

        // Unrelated session handle must be ignored.
        emit_state(
            "/org/freedesktop/portal/desktop/session/other/x",
            Some(true),
            Some(1),
        );
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(state.load(Ordering::Acquire), PORTAL_UNLOCKED);

        emit_state(&expected_session, Some(true), Some(1));
        wait_for_portal_state(&state, PORTAL_LOCKED);

        // Partial update with Query End (2) must keep screensaver locked and send QueryEndResponse.
        emit_state(&expected_session, None, Some(2));
        let query_end_reply = loop {
            let message = server
                .channel()
                .blocking_pop_message(Duration::from_secs(2))
                .unwrap()
                .unwrap();
            if message.msg_type() == MessageType::MethodCall {
                break message;
            }
        };
        assert_eq!(
            query_end_reply.member().as_deref(),
            Some("QueryEndResponse")
        );
        server.send(query_end_reply.method_return()).unwrap();
        server.channel().flush();
        assert_eq!(state.load(Ordering::Acquire), PORTAL_LOCKED);

        emit_state(&expected_session, Some(false), Some(1));
        wait_for_portal_state(&state, PORTAL_UNLOCKED);

        emit_state(&expected_session, Some(false), Some(3));
        wait_for_portal_state(&state, PORTAL_LOCKED);

        stop.store(true, Ordering::Release);
        worker.join().unwrap().unwrap();
    }

    #[test]
    fn portal_monitor_errors_when_portal_service_is_absent() {
        let bus = TestBus::start();
        let client = bus.connect();
        let state = Arc::new(AtomicU8::new(PORTAL_UNKNOWN));
        let stop = Arc::new(AtomicBool::new(false));
        assert!(run_portal_monitor(client, state, stop, Duration::from_millis(100)).is_err());
    }
}
