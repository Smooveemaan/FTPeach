use super::*;
use crate::test_inputs::linux::TestBus;
use dbus::{
    Message, MessageType,
    arg::{RefArg, Variant},
    blocking::Connection as DbusConnection,
    channel::Sender,
};
use std::ffi::CStr;
use std::sync::mpsc;
use std::time::{Duration, Instant};

type NotifyArguments = (
    String,
    u32,
    String,
    String,
    String,
    Vec<String>,
    HashMap<String, Variant<Box<dyn RefArg>>>,
    i32,
);

fn start_notification_bus() -> (TestBus, DbusConnection, zbus::blocking::Connection) {
    let bus = TestBus::start();
    let server = bus.connect();
    server
        .request_name(DESTINATION, false, false, false)
        .unwrap();
    let connection = zbus::blocking::connection::Builder::address(bus.address())
        .unwrap()
        .build()
        .unwrap();
    (bus, server, connection)
}

fn next_call(connection: &DbusConnection) -> Message {
    loop {
        let message = connection
            .channel()
            .blocking_pop_message(Duration::from_secs(2))
            .unwrap()
            .unwrap();
        if message.msg_type() == MessageType::MethodCall {
            return message;
        }
    }
}

fn reply_capabilities(server: &DbusConnection, caps: &[&str]) {
    let request = next_call(server);
    assert_eq!(request.member().unwrap(), "GetCapabilities");
    let list: Vec<&str> = caps.to_vec();
    server.send(request.method_return().append1(list)).unwrap();
}

/// Shows two notifications, fails the first `CloseNotification` with the given
/// D-Bus error, succeeds on the second, and returns the client and clear result.
fn clear_two_with_first_error(
    error_name: &'static str,
    error_message: &'static CStr,
) -> (TestBus, Arc<Client>, Result<()>) {
    let (bus, server, connection) = start_notification_bus();
    let worker = std::thread::spawn(move || {
        reply_capabilities(&server, &["actions"]);
        for id in [41u32, 42] {
            let request = next_call(&server);
            assert_eq!(request.member().unwrap(), "Notify");
            server.send(request.method_return().append1(id)).unwrap();
        }
        let first_close = next_call(&server);
        assert_eq!(first_close.member().unwrap(), "CloseNotification");
        let first_id = first_close.read1::<u32>().unwrap();
        server
            .send(first_close.error(&error_name.into(), error_message))
            .unwrap();
        let second_close = next_call(&server);
        assert_eq!(second_close.member().unwrap(), "CloseNotification");
        let second_id = second_close.read1::<u32>().unwrap();
        assert_ne!(first_id, second_id);
        assert!([41, 42].contains(&second_id));
        server.send(second_close.method_return()).unwrap();
    });
    let client = Client::new(connection, |_| panic!("clearing must not activate the app")).unwrap();
    client.show("Done", "One file", "/icon.png").unwrap();
    client.show("Done", "Another file", "/icon.png").unwrap();
    let outcome = client.clear();
    worker.join().unwrap();
    (bus, client, outcome)
}

#[test]
fn notification_identity_click_token_clearing_and_delivery_errors_cross_dbus() {
    let (_bus, server, client_connection) = start_notification_bus();
    let (clicked, received) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        reply_capabilities(&server, &["actions", "body", "body-markup"]);
        let request = next_call(&server);
        assert_eq!(request.member().unwrap(), "Notify");
        let (name, replace, icon, title, body, actions, hints, timeout): NotifyArguments =
            request.read_all().unwrap();
        assert_eq!((name.as_str(), replace), ("FTPeach", 0));
        assert_eq!(
            (icon.as_str(), title.as_str(), body.as_str()),
            ("/icon.png", "Done", "One file")
        );
        assert_eq!(actions, ["default", ""]);
        assert_eq!(hints["desktop-entry"].0.as_str(), Some("FTPeach"));
        assert_eq!(timeout, -1);
        server.send(request.method_return().append1(41u32)).unwrap();
        for message in [
            Message::new_signal(PATH, DESTINATION, "ActionInvoked")
                .unwrap()
                .append2(99u32, "default"),
            Message::new_signal(PATH, DESTINATION, "ActivationToken")
                .unwrap()
                .append2(41u32, "wayland-test-token"),
            Message::new_signal(PATH, DESTINATION, "ActionInvoked")
                .unwrap()
                .append2(41u32, "default"),
        ] {
            server.send(message).unwrap();
        }
        server.channel().flush();
        let close = next_call(&server);
        assert_eq!(close.member().unwrap(), "CloseNotification");
        assert_eq!(close.read1::<u32>().unwrap(), 41);
        server.send(close.method_return()).unwrap();
        server
            .send(
                Message::new_signal(PATH, DESTINATION, "NotificationClosed")
                    .unwrap()
                    .append2(41u32, 3u32),
            )
            .unwrap();
        server.channel().flush();
    });
    let client = Client::new(client_connection, move |token| {
        clicked.send(token).unwrap();
    })
    .unwrap();
    client.show("Done", "One file", "/icon.png").unwrap();
    assert_eq!(
        received
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .as_deref(),
        Some("wayland-test-token")
    );
    assert!(
        received.try_recv().is_err(),
        "foreign notifications must not activate FTPeach"
    );
    client.clear().unwrap();
    worker.join().unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while !lock(&client.shown).is_empty() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(lock(&client.shown).is_empty());
    assert!(client.show("Done", "One file", "/icon.png").is_err());
    assert!(
        !client.is_alive(),
        "service loss must mark the cached client dead for reconnection"
    );
}

#[test]
fn clearing_removes_invalid_id_without_error_and_does_not_retry() {
    let (_bus, client, outcome) = clear_two_with_first_error(
        "org.freedesktop.Notifications.Error.InvalidId",
        c"Notification already dismissed",
    );
    outcome.unwrap();
    assert!(lock(&client.shown).is_empty());
    // Second clear must be a no-op with zero D-Bus calls (server is already gone).
    client.clear().unwrap();
}

#[test]
fn clearing_continues_and_reports_non_invalid_id_errors() {
    let (_bus, client, outcome) = clear_two_with_first_error(
        "org.freedesktop.Notifications.Error.Failed",
        c"Temporary daemon error",
    );
    assert!(
        outcome.is_err(),
        "non-InvalidId delivery errors must remain observable"
    );
    assert_eq!(lock(&client.shown).len(), 1);
}

#[test]
fn capabilities_gate_actions_and_pango_body_markup_escaping() {
    for (caps, expected_actions, expected_body) in [
        (&["body"][..], Vec::<&str>::new(), "a < b & c > d"),
        (
            &["actions", "body-markup"][..],
            vec!["default", ""],
            "a &lt; b &amp; c &gt; d",
        ),
    ] {
        let (_bus, server, connection) = start_notification_bus();
        let expected_actions: Vec<String> =
            expected_actions.into_iter().map(String::from).collect();
        let expected_body = expected_body.to_string();
        let worker = std::thread::spawn(move || {
            reply_capabilities(&server, caps);
            let request = next_call(&server);
            assert_eq!(request.member().unwrap(), "Notify");
            let (_, _, _, _, body, actions, _, _): NotifyArguments = request.read_all().unwrap();
            assert_eq!(actions, expected_actions);
            assert_eq!(body, expected_body);
            server.send(request.method_return().append1(7u32)).unwrap();
        });
        let client = Client::new(connection, |_| {}).unwrap();
        client.show("Done", "a < b & c > d", "/icon.png").unwrap();
        worker.join().unwrap();
    }
}

#[test]
fn client_new_fails_fast_when_daemon_is_unavailable_during_capability_query() {
    let bus = TestBus::start();
    let connection = zbus::blocking::connection::Builder::address(bus.address())
        .unwrap()
        .build()
        .unwrap();
    assert!(
        Client::new(connection, |_| {}).is_err(),
        "missing notification daemon must not cache empty capabilities"
    );
}

#[test]
fn notifications_reconnects_after_client_becomes_dead() {
    let store = Notifications::default();

    let (bus1, server1, conn1) = start_notification_bus();
    let worker1 = std::thread::spawn(move || {
        reply_capabilities(&server1, &["actions"]);
        let request = next_call(&server1);
        assert_eq!(request.member().unwrap(), "Notify");
        server1.send(request.method_return().append1(1u32)).unwrap();
    });
    let first = store.get_or_connect(|| Client::new(conn1, |_| {})).unwrap();
    first.show("Done", "First", "/icon.png").unwrap();
    worker1.join().unwrap();
    // Server1 dropped -> next call sees ServiceUnknown/NameHasNoOwner, marks
    // the client dead, and closes its D-Bus connection so the listener exits.
    assert!(first.show("Done", "After restart", "/icon.png").is_err());
    assert!(!first.is_alive());
    assert!(first.connection.is_closed());
    drop(bus1);

    let (_bus2, server2, conn2) = start_notification_bus();
    let worker2 = std::thread::spawn(move || {
        reply_capabilities(&server2, &["actions"]);
        let request = next_call(&server2);
        assert_eq!(request.member().unwrap(), "Notify");
        server2.send(request.method_return().append1(2u32)).unwrap();
    });
    let second = store.get_or_connect(|| Client::new(conn2, |_| {})).unwrap();
    assert!(!Arc::ptr_eq(&first, &second));
    second.show("Done", "Recovered", "/icon.png").unwrap();
    worker2.join().unwrap();
}

#[test]
fn notification_identity_uses_flatpak_id_for_entry_and_icon() {
    assert_eq!(
        notification_identity(None, "/usr/share/ftpeach/app-icon.png"),
        ("FTPeach", "/usr/share/ftpeach/app-icon.png")
    );
    assert_eq!(
        notification_identity(Some("com.ftpeach.FTPeach"), "/app/lib/ftpeach/app-icon.png"),
        ("com.ftpeach.FTPeach", "com.ftpeach.FTPeach")
    );
}
