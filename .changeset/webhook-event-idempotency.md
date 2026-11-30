---
"better-auth-streampay": patch
---

Deduplicate webhook deliveries on StreamPay's `event_idempotency_id`, so retries and dashboard re-sends of one event run once and distinct events with the same timestamp are no longer merged. Existing inbox records keep their legacy key. Log the name and a bounded message for errors that do not come from StreamPay, such as database or callback failures, while StreamPay errors still log only status, code, and request ID.
