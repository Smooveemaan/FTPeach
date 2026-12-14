use dbus::blocking::{Connection, stdintf::org_freedesktop_dbus::Properties};
use std::sync::Mutex;
use std::time::Duration;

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

pub(super) fn session_locked() -> Option<bool> {
    let mut bus = SYSTEM_BUS.lock().ok()?;
    bus.query(|| Connection::new_system().ok(), locked_hint)
}

pub(super) async fn session_locked_async() -> Option<bool> {
    tokio::task::spawn_blocking(session_locked)
        .await
        .ok()
        .flatten()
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
}
