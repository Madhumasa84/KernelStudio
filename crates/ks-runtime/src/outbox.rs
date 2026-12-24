//! Outbound message queue. Every frame the runtime writes goes through one
//! bounded channel drained by a single writer task, so frames never
//! interleave and a slow reader applies backpressure instead of growing
//! memory without limit.

use ks_protocol::{Message, Packet};
use serde_json::Value;
use tokio::sync::mpsc;

pub const OUTBOX_CAPACITY: usize = 256;

#[derive(Clone)]
pub struct Outbox {
    tx: mpsc::Sender<Packet>,
}

impl Outbox {
    pub fn new() -> (Outbox, mpsc::Receiver<Packet>) {
        let (tx, rx) = mpsc::channel(OUTBOX_CAPACITY);
        (Outbox { tx }, rx)
    }

    pub async fn send(&self, p: Packet) {
        // A closed channel means we are shutting down; dropping is correct.
        let _ = self.tx.send(p).await;
    }

    /// For OS threads (PTY readers, watchers). Must not be called from inside
    /// the async runtime.
    pub fn send_blocking(&self, p: Packet) {
        let _ = self.tx.blocking_send(p);
    }

    pub async fn event(&self, name: &str, payload: Value) {
        self.send(Packet::new(Message::event(name, payload))).await;
    }

    pub async fn event_with(&self, name: &str, payload: Value, attachment: Vec<u8>) {
        self.send(Packet::with_attachment(
            Message::event(name, payload),
            attachment,
        ))
        .await;
    }

    pub fn event_blocking(&self, name: &str, payload: Value) {
        self.send_blocking(Packet::new(Message::event(name, payload)));
    }

    /// Best effort, for notifications that may be dropped under pressure.
    pub fn try_event(&self, name: &str, payload: Value) {
        let _ = self.tx.try_send(Packet::new(Message::event(name, payload)));
    }
}
