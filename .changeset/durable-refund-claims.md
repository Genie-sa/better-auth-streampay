---
"better-auth-streampay": patch
---

Release a durable refund request that never reached StreamPay instead of holding the payment for review, and return `PAYMENT_REFUND_REJECTED` for a rejected request key. A new request key now refreshes the payment's earlier request and reports `PAYMENT_REFUND_REVIEW_REQUIRED` when that request needs review. Refund amounts are normalized the same way in both refund modes.
