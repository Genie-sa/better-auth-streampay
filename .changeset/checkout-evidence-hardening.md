---
"better-auth-streampay": patch
---

Tighten checkout payment evidence. One-time checkout verification now requires review for subscription, metered subscription, recurring, and proration invoices, applies the invoice's payment method when the payment detail omits it, and treats any collected amount on a link without a completed invoice as needing review. Subscription checkout links that report no billing interval are closed as a quote mismatch. Payment recovery accepts a paid checkout whose buyer chose a different seat count within the plan's editable bounds.
