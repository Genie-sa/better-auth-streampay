---
"better-auth-streampay": patch
---

StreamPayAmount.toHalalat now parses exactly via amountToSmallestUnit. It throws RangeError
for excess precision (e.g. 1.005, 0.1 + 0.2), non-decimal strings (empty, whitespace,
0x/0b/0o, 1e2, .5, 5.) and unsafe amounts, instead of rounding.
