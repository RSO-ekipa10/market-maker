# Contracts of the market maker

The bot has no public API (the gateway does not route to it) and publishes no event. Its contracts are what it calls,
and the copies of the files it depends on. The code follows them, and the contract tests in `tests/contracts` check the
code and the copies.

| File | What it is |
|---|---|
| `outgoing/trading-bot.openapi.yaml` | What the bot expects of trading's internal API: list open markets, read its book, replace its offers. A subset of trading's `contracts/internal.openapi.yaml` |
| `external/trading-internal.openapi.yaml` | Copy of trading's `contracts/internal.openapi.yaml` |
| `asyncapi.yaml` | The events the bot reads from markets and trading, and what it takes from each |
| `external/markets-asyncapi.yaml` | Copy of markets' `contracts/asyncapi.yaml` |
| `external/trading-asyncapi.yaml` | Copy of trading's `contracts/asyncapi.yaml` |

## The copies

Every service has its own repository, so the files of other services are copied here without changes, and the tests
read the copies, never the network. The hash test always runs: it compares each copy with the hash below. A second test
compares each copy with the file in the sibling repository and runs only where that repository sits next to this one;
built alone (as the pipeline does) it is skipped, so a change in the other repository is not noticed here until somebody copies it.
When markets or trading changes a contract, copy the new file over the old one, update its hash below and run the tests. A failing
contract test is what the copy is for.

| Copy | Origin | SHA-256 |
|---|---|---|
| `external/markets-asyncapi.yaml` | markets `contracts/asyncapi.yaml` | `07753f97026950180d1d550356678ab8c8070851bebe0cf7fb42706ac8473a72` |
| `external/trading-asyncapi.yaml` | trading `contracts/asyncapi.yaml` | `7ec28920953746b3042ad50fd20368a22c6cebd05698c499aff267e7f2f2f650` |
| `external/trading-internal.openapi.yaml` | trading `contracts/internal.openapi.yaml` | `2273cf60d275449cd8ddd5ddb9a669e3f222eada827bfbecdcff496cb287d8bb` |

## What the contract tests check

- Every path, method, status and schema of `outgoing/trading-bot.openapi.yaml` is in the copy of trading's file, and
  every schema the bot reads is compatible with it: same types and bounds, and what the bot requires is required there.
- The trading client reads every body the copy's schemas allow, and every request it sends is valid against them (the PUT
  body allows no other field).
- Every offer list the pricing returns is valid against the `Offer` schema.
- Each event in `asyncapi.yaml` has the subject its publisher writes to and an example that is valid against the
  publisher's schema; `readMarketNotice` reads it, and skips it without any attribute the file requires.
