---
"better-auth-streampay": patch
---

Accept only the current period's recurring invoice as renewal evidence, so a proration or an older invoice no longer triggers `onSubscriptionRenewed`. Recover missed cycles when StreamPay's invoice and subscription period boundaries differ by seconds and after a lifecycle event advanced the local cycle number, and announce a paid checkout once when its creation event linked the subscription but the activation event was lost.
