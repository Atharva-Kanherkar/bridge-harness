use bridge_core::events::{CoreEvent, EventReceiver, ReceiveError};
use bridge_core::BridgeCore;
use bridge_protocol::{NotificationName, Params, RpcNotification};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, OnceLock};

const SINK_CAPACITY: usize = 1024;

pub(crate) struct Delivery {
    notification: RpcNotification,
    wire: OnceLock<Option<Vec<u8>>>,
}

impl Delivery {
    fn new(notification: RpcNotification) -> Arc<Self> {
        Arc::new(Self { notification, wire: OnceLock::new() })
    }

    pub(crate) fn wire(&self) -> Option<&[u8]> {
        self.wire.get_or_init(|| serde_json::to_vec(&self.notification).ok()).as_deref()
    }
}

impl std::ops::Deref for Delivery {
    type Target = RpcNotification;

    fn deref(&self) -> &RpcNotification {
        &self.notification
    }
}

struct Sink {
    sender: SyncSender<Arc<Delivery>>,
    lagged: bool,
    missed: u64,
}

#[derive(Clone)]
pub struct EventHub {
    sinks: Arc<Mutex<Vec<Sink>>>,
}

impl EventHub {
    pub fn start(core: &Arc<BridgeCore>) -> EventHub {
        let hub = EventHub { sinks: Arc::new(Mutex::new(Vec::new())) };
        let receiver = core.events.subscribe();
        let sinks = hub.sinks.clone();
        std::thread::Builder::new()
            .name("bridged-event-hub".into())
            .spawn(move || distribute(receiver, sinks))
            .expect("event hub thread spawns");
        hub
    }

    pub fn register(&self) -> Receiver<Arc<Delivery>> {
        let (sender, receiver) = std::sync::mpsc::sync_channel(SINK_CAPACITY);
        self.sinks.lock().unwrap().push(Sink { sender, lagged: false, missed: 0 });
        receiver
    }
}

fn distribute(mut receiver: EventReceiver, sinks: Arc<Mutex<Vec<Sink>>>) {
    loop {
        match receiver.blocking_recv() {
            Ok(event) => {
                let notification = Delivery::new(notification_for(&event));
                fan_out(&sinks, &receiver, Some(&notification));
            }
            Err(ReceiveError::Lagged(missed)) => {
                let mut registered = sinks.lock().unwrap();
                for sink in registered.iter_mut() {
                    sink.lagged = true;
                    sink.missed = sink.missed.saturating_add(missed);
                }
                drop(registered);
                fan_out(&sinks, &receiver, None);
            }
            Err(ReceiveError::Closed) => break,
        }
    }
}

fn fan_out(
    sinks: &Arc<Mutex<Vec<Sink>>>,
    receiver: &EventReceiver,
    event: Option<&Arc<Delivery>>,
) {
    let mut recovery: Option<Vec<Arc<Delivery>>> = None;
    let mut registered = sinks.lock().unwrap();
    registered.retain_mut(|sink| {
        if sink.lagged {
            let frames = recovery.get_or_insert_with(|| {
                receiver
                    .reconciliation_events()
                    .iter()
                    .map(|event| Delivery::new(notification_for(event)))
                    .collect()
            });
            match sink.sender.try_send(lag_marker(sink.missed)) {
                Ok(()) => {}
                Err(TrySendError::Full(_)) => {
                    sink.missed = sink.missed.saturating_add(u64::from(event.is_some()));
                    return true;
                }
                Err(TrySendError::Disconnected(_)) => return false,
            }
            for frame in frames.iter() {
                match sink.sender.try_send(frame.clone()) {
                    Ok(()) => {}
                    Err(TrySendError::Full(_)) => break,
                    Err(TrySendError::Disconnected(_)) => return false,
                }
            }
            sink.lagged = false;
            sink.missed = 0;
        }
        let Some(event) = event else { return true };
        match sink.sender.try_send(event.clone()) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                sink.lagged = true;
                sink.missed = sink.missed.saturating_add(1);
                true
            }
            Err(TrySendError::Disconnected(_)) => false,
        }
    });
}

pub(crate) fn notification_for(event: &CoreEvent) -> RpcNotification {
    RpcNotification::new(event.kind().as_str(), Params::new(event.payload()).ok())
}

fn lag_marker(missed: u64) -> Arc<Delivery> {
    Delivery::new(RpcNotification::new(
        NotificationName::StreamLagged.as_str(),
        Params::new(serde_json::json!({ "missed": missed })).ok(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_core::events::EventBus;
    use std::time::Duration;

    const EVENT_BUS_TEST_MARGIN: usize = 2048;

    fn hub_over(bus: &EventBus) -> EventHub {
        let hub = EventHub { sinks: Arc::new(Mutex::new(Vec::new())) };
        let receiver = bus.subscribe();
        let sinks = hub.sinks.clone();
        std::thread::spawn(move || distribute(receiver, sinks));
        hub
    }

    #[test]
    fn events_fan_out_to_every_registered_connection() {
        let bus = EventBus::new();
        let hub = hub_over(&bus);
        let first = hub.register();
        let second = hub.register();
        bus.publish(CoreEvent::StateChanged);
        for receiver in [&first, &second] {
            let frame = receiver.recv_timeout(Duration::from_secs(10)).unwrap();
            assert_eq!(frame.method, "state-changed");
        }
    }

    #[test]
    fn connections_share_one_payload_encoded_once() {
        let bus = EventBus::new();
        let hub = hub_over(&bus);
        let first = hub.register();
        let second = hub.register();
        bus.publish(CoreEvent::SessionOutput { session_id: "s".into(), terminal_id: "t1".into(), data: "hello".into() });
        let one = first.recv_timeout(Duration::from_secs(10)).unwrap();
        let two = second.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(Arc::ptr_eq(&one, &two), "every connection reads the same delivery, not a copy");
        let wire = one.wire().expect("the notification encodes");
        assert!(std::ptr::eq(wire, two.wire().unwrap()), "the second writer reuses the first encoding");
        let decoded: RpcNotification = serde_json::from_slice(wire).unwrap();
        assert_eq!(decoded.method, one.method);
        assert_eq!(serde_json::to_vec(&**one).unwrap(), wire, "the bytes are what serializing the notification gives");
    }

    #[test]
    fn a_lagged_connection_gets_the_marker_and_hints_when_it_drains() {
        let bus = EventBus::new();
        let hub = hub_over(&bus);
        let receiver = hub.register();
        bus.publish(CoreEvent::StateChanged);
        for index in 0..(SINK_CAPACITY + EVENT_BUS_TEST_MARGIN) {
            bus.publish(CoreEvent::SessionOutput {
                session_id: "s".into(),
                terminal_id: "t1".into(),
                data: index.to_string(),
            });
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        while !hub.sinks.lock().unwrap()[0].lagged {
            assert!(std::time::Instant::now() < deadline, "the sink never overflowed");
            std::thread::sleep(Duration::from_millis(10));
        }

        let mut saw_marker = false;
        'outer: loop {
            assert!(std::time::Instant::now() < deadline, "no lag marker arrived");
            while let Ok(frame) = receiver.recv_timeout(Duration::from_millis(200)) {
                if frame.method == "stream-lagged" {
                    let missed = frame.params.clone().unwrap().into_value()["missed"].as_u64().unwrap();
                    assert!(missed > 0, "the marker reports how much was dropped");
                    saw_marker = true;
                    continue;
                }
                if saw_marker && frame.method == "state-changed" {
                    break 'outer;
                }
            }
            bus.publish(CoreEvent::StateChanged);
        }
        assert!(saw_marker);
    }

    #[test]
    fn a_dropped_connection_unregisters_without_blocking_the_hub() {
        let bus = EventBus::new();
        let hub = hub_over(&bus);
        let kept = hub.register();
        drop(hub.register());
        bus.publish(CoreEvent::StateChanged);
        bus.publish(CoreEvent::AdaptersChanged);
        assert_eq!(
            kept.recv_timeout(Duration::from_secs(10)).unwrap().method,
            "state-changed"
        );
        assert_eq!(
            kept.recv_timeout(Duration::from_secs(10)).unwrap().method,
            "adapters-changed"
        );
        assert_eq!(hub.sinks.lock().unwrap().len(), 1, "the dropped sink is gone");
    }
}
