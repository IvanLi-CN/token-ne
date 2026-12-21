use crate::{
    proxy::commit::ForwardingObserver,
    proxy::usage::{Rejection, UsageEvent},
    spool::Spool,
    state::CoreState,
};
use serde_json::json;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

/// Attaches the usage observer for the whole process lifetime. It records every
/// terminal request into the spool regardless of whether a configuration
/// snapshot has been applied yet.
pub fn observer(instance: String, spool: Arc<Spool>) -> ForwardingObserver {
    Arc::new(move |facts| {
        let event = crate::proxy::usage::assemble(facts, &instance);
        if let Err(error) = spool.append(event) {
            spool.record_drop(1);
            tracing::warn!(%error, "usage spool append failed");
        }
    })
}

/// Waits for the first applied configuration, converges the spool limits and
/// runs the sender. The spool is already open and recording before this task
/// starts, so the data plane never serves without accounting.
pub async fn run_supervisor(
    state: Arc<CoreState>,
    spool: Arc<Spool>,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) {
    let snapshot = loop {
        if let Some(snapshot) = state.snapshot() {
            break snapshot;
        }
        if *shutdown.borrow() {
            return;
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(200)) => {}
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    return;
                }
            }
        }
    };
    let usage = &snapshot.config.usage;
    if let Err(error) = spool.set_limits(
        usage.spool.max_bytes,
        usage.spool.segment_bytes,
        usage.spool.max_age_hours,
        usage.spool.min_free_bytes,
    ) {
        tracing::warn!(%error, "usage spool limits not applied");
    }
    let client = match UsageClient::new(
        &usage.endpoint,
        usage.token.clone(),
        state.instance_id.clone(),
        spool,
        state.rejections.clone(),
    ) {
        Ok(client) => Arc::new(client),
        Err(error) => {
            tracing::warn!(%error, "usage sender disabled");
            return;
        }
    };
    client.run(shutdown).await;
}

pub(crate) fn acknowledge_sent(queue: &mut Vec<Rejection>, sent: &[Rejection]) {
    let mut matched = 0;
    while matched < sent.len() {
        let Some(current) = queue.first() else {
            break;
        };
        if current != &sent[matched] {
            // A row aggregated while the batch was in flight must stay queued
            // so its increased count reaches the server (the insert upserts).
            break;
        }
        queue.remove(0);
        matched += 1;
    }
}

pub struct UsageClient {
    client: reqwest::Client,
    url: String,
    token: String,
    instance: String,
    spool: Arc<Spool>,
    rejections: Arc<Mutex<Vec<Rejection>>>,
}
impl UsageClient {
    pub fn new(
        base: &str,
        token: String,
        instance: String,
        spool: Arc<Spool>,
        rejections: Arc<Mutex<Vec<Rejection>>>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        Ok(Self {
            client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(10))
                .build()?,
            url: endpoint_url(base),
            token,
            instance,
            spool,
            rejections,
        })
    }

    pub async fn run(self: Arc<Self>, mut shutdown: tokio::sync::watch::Receiver<bool>) {
        loop {
            if *shutdown.borrow() {
                break;
            }
            match self.send_pending().await {
                Ok(true) => continue,
                Ok(false) => {}
                Err(e) => tracing::warn!(%e,"usage send deferred"),
            }
            tokio::select! { _=tokio::time::sleep(std::time::Duration::from_millis(500))=>{}, _=shutdown.changed()=>{if *shutdown.borrow(){break;}} }
        }
        let _ = self.send_pending().await;
        let _ = self.spool.finalize_ack();
    }
    pub async fn send_pending(&self) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let rejections = self
            .rejections
            .lock()
            .map(|queue| queue.clone())
            .unwrap_or_default();
        let rejections_sent = if rejections.is_empty() {
            false
        } else {
            match self.post_rejections(&rejections).await {
                Ok(accepted) => {
                    if accepted && let Ok(mut queue) = self.rejections.lock() {
                        acknowledge_sent(&mut queue, &rejections);
                    }
                    accepted
                }
                Err(error) => {
                    // Rejection observability must never block terminal usage
                    // delivery; the queue is retried on the next pass.
                    tracing::warn!(%error, "rejection batch deferred");
                    false
                }
            }
        };
        let events = self.spool.pending(100)?;
        if events.is_empty() {
            return Ok(rejections_sent);
        }
        let seq = events.last().unwrap().0;
        self.spool.record_replay(events.len() as u64);
        let values = events;
        let outcome = self.post_batch(values).await?;
        match outcome {
            BatchResult::Accepted(dropped) => {
                self.spool.acknowledge_with_drops(seq, &dropped)?;
                Ok(true)
            }
            BatchResult::Retained => Ok(false),
        }
    }
    async fn post_rejections(
        &self,
        rejections: &[Rejection],
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let seed = rejections
            .iter()
            .map(|r| {
                format!(
                    "{}:{}:{}:{}:{}",
                    r.request_id, r.occurred_at, r.reason, r.count, r.sampled
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let batch_id = Uuid::new_v5(&Uuid::NAMESPACE_OID, seed.as_bytes()).to_string();
        let message_id = Uuid::now_v7().to_string();
        let body = json!({"protocol_version":1,"message_id":message_id,"sent_at":chrono::Utc::now().to_rfc3339(),"type":"usage_batch","payload":{"batch_id":batch_id,"core_instance_id":self.instance,"events":[],"rejections":rejections}});
        let response = self
            .client
            .post(&self.url)
            .bearer_auth(&self.token)
            .header("x-token-ne-protocol-version", "1")
            .header("x-token-ne-request-id", message_id)
            .header("x-token-ne-instance-id", &self.instance)
            .header("idempotency-key", batch_id)
            .json(&body)
            .send()
            .await?;
        let status = response.status().as_u16();
        match status {
            202 => {
                self.spool.record_send("accepted");
                Ok(true)
            }
            422 => {
                let detail: serde_json::Value = response.json().await.unwrap_or_default();
                let detail_text = detail.to_string();
                if let Some(index) =
                    rejected_rejection_index(&detail).filter(|i| *i < rejections.len())
                {
                    // The server rejected the whole batch. Drop only the row it
                    // identified as invalid; the remaining rows are retried on
                    // the next pass. Never acknowledge rows the server did not
                    // accept.
                    self.spool.record_send("rejected");
                    tracing::warn!(detail = %detail_text, index, "rejection row rejected; dropped");
                    if let Ok(mut queue) = self.rejections.lock()
                        && queue.get(index) == rejections.get(index)
                    {
                        queue.remove(index);
                    }
                    return Ok(false);
                }
                self.spool.record_send("rejected");
                tracing::warn!(detail = %detail_text, "rejection batch rejected without an isolatable row; retained");
                Ok(false)
            }
            400 | 401 | 404 => {
                self.spool.record_send("rejected");
                tracing::warn!(status, "rejection batch permanently rejected; retained");
                Ok(false)
            }
            _ => {
                self.spool.record_send("retry");
                Ok(false)
            }
        }
    }
    async fn post_batch(
        &self,
        values: Vec<(u64, UsageEvent)>,
    ) -> Result<BatchResult, Box<dyn std::error::Error + Send + Sync>> {
        let batch_seed = values
            .iter()
            .map(|(_, e)| e.event_id.as_str())
            .collect::<Vec<_>>()
            .join(",");
        let batch_id = Uuid::new_v5(&Uuid::NAMESPACE_OID, batch_seed.as_bytes()).to_string();
        let message_id = Uuid::now_v7().to_string();
        let payload_events: Vec<&UsageEvent> = values.iter().map(|(_, e)| e).collect();
        let body = json!({"protocol_version":1,"message_id":message_id,"sent_at":chrono::Utc::now().to_rfc3339(),"type":"usage_batch","payload":{"batch_id":batch_id,"core_instance_id":self.instance,"events":payload_events}});
        let response = self
            .client
            .post(&self.url)
            .bearer_auth(&self.token)
            .header("x-token-ne-protocol-version", "1")
            .header("x-token-ne-request-id", message_id)
            .header("x-token-ne-instance-id", &self.instance)
            .header("idempotency-key", batch_id)
            .json(&body)
            .send()
            .await?;
        let status = response.status().as_u16();
        match status {
            202 => {
                self.spool.record_send("accepted");
                Ok(BatchResult::Accepted(Vec::new()))
            }
            422 => {
                let detail: serde_json::Value = response.json().await.unwrap_or_default();
                let detail_text = detail.to_string();
                if let Some(i) = rejected_event_index(&detail).filter(|i| *i < values.len()) {
                    self.spool.record_send("rejected");
                    let mut rest = values;
                    let (dropped_seq, _) = rest.remove(i);
                    match Box::pin(self.post_batch(rest)).await? {
                        BatchResult::Accepted(mut dropped) => {
                            dropped.push(dropped_seq);
                            Ok(BatchResult::Accepted(dropped))
                        }
                        BatchResult::Retained => Ok(BatchResult::Retained),
                    }
                } else {
                    self.spool.record_send("retry");
                    tracing::warn!(detail = %detail_text, "usage batch 422 had no isolatable event path");
                    Ok(BatchResult::Retained)
                }
            }
            400 | 401 | 404 => {
                self.spool.record_send("rejected");
                tracing::warn!(status, "usage batch permanently rejected; retained");
                Ok(BatchResult::Retained)
            }
            _ => {
                let body = response.text().await.unwrap_or_default();
                self.spool.record_send("retry");
                tracing::warn!(status, body = %body, "usage batch retry response");
                Ok(BatchResult::Retained)
            }
        }
    }
}
enum BatchResult {
    Accepted(Vec<u64>),
    Retained,
}

/// Extracts the rejected event index from a 422 body. The API nests details
/// under `error.details`; top-level `details` remains accepted for older servers.
fn rejected_event_index(detail: &serde_json::Value) -> Option<usize> {
    let details = detail
        .get("error")
        .and_then(|error| error.get("details"))
        .and_then(serde_json::Value::as_array)
        .or_else(|| detail.get("details").and_then(serde_json::Value::as_array))?;
    details.iter().find_map(|detail| {
        detail
            .get("path")?
            .as_str()?
            .strip_prefix("events[")?
            .split(']')
            .next()?
            .parse::<usize>()
            .ok()
    })
}

/// Extracts the rejected rejection index from a 422 body. Mirrors
/// `rejected_event_index` for the `rejections[]` array.
fn rejected_rejection_index(detail: &serde_json::Value) -> Option<usize> {
    let details = detail
        .get("error")
        .and_then(|error| error.get("details"))
        .and_then(serde_json::Value::as_array)
        .or_else(|| detail.get("details").and_then(serde_json::Value::as_array))?;
    details.iter().find_map(|detail| {
        detail
            .get("path")?
            .as_str()?
            .strip_prefix("rejections[")?
            .split(']')
            .next()?
            .parse::<usize>()
            .ok()
    })
}

fn endpoint_url(base: &str) -> String {
    base.trim_end_matches('/').to_string()
}

#[cfg(test)]
mod tests {
    use super::{acknowledge_sent, endpoint_url, rejected_event_index, rejected_rejection_index};
    use crate::proxy::usage::Rejection;
    use serde_json::json;

    fn rejection(count: u32) -> Rejection {
        Rejection {
            occurred_at: "2026-12-09T12:00:00Z".into(),
            request_id: "0193f0c2-7b1a-7c3e-9f00-000000000005".into(),
            downstream_key_id: None,
            requested_model: Some("gpt-5".into()),
            endpoint: None,
            reason: "model_not_found".into(),
            detail: None,
            http_status: 404,
            count,
            sampled: false,
        }
    }

    #[test]
    fn usage_endpoint_is_used_verbatim() {
        assert_eq!(
            endpoint_url("http://api:8080/internal/v1/usage/batch/"),
            "http://api:8080/internal/v1/usage/batch"
        );
    }

    #[test]
    fn usage_rejection_reads_nested_error_details() {
        let body = json!({"error":{"code":"validation_failed","details":[{"path":"events[0].input_tokens","reason":"calculated cost exceeds storage range or token detail is inconsistent"}],"message":"invalid usage event"}});
        assert_eq!(rejected_event_index(&body), Some(0));
    }

    #[test]
    fn usage_rejection_reads_top_level_details() {
        let body = json!({"details":[{"path":"events[2].output_tokens"}]});
        assert_eq!(rejected_event_index(&body), Some(2));
    }

    #[test]
    fn ack_keeps_a_row_aggregated_while_in_flight() {
        let sent = vec![rejection(1), rejection(1)];
        let mut queue = sent.clone();
        queue[1].count = 3;
        queue[1].sampled = true;
        acknowledge_sent(&mut queue, &sent);
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].count, 3);
        assert!(queue[0].sampled);
    }

    #[test]
    fn ack_removes_only_unchanged_rows() {
        let sent = vec![rejection(1), rejection(1)];
        let mut queue = sent.clone();
        acknowledge_sent(&mut queue, &sent);
        assert!(queue.is_empty());
    }

    #[test]
    fn usage_rejection_skips_paths_without_an_event() {
        let body =
            json!({"error":{"details":[{"path":"batch_id"},{"path":"events[4].output_tokens"}]}});
        assert_eq!(rejected_event_index(&body), Some(4));
        assert_eq!(rejected_event_index(&json!({"error":{"details":[]}})), None);
        assert_eq!(rejected_event_index(&json!({"error":"boom"})), None);
    }

    #[test]
    fn rejection_batch_isolates_a_rejected_row() {
        let body = json!({"error":{"details":[{"path":"rejections[2].reason"}]}});
        assert_eq!(rejected_rejection_index(&body), Some(2));
        assert_eq!(
            rejected_rejection_index(&json!({"error":{"details":[]}})),
            None
        );
    }
}
