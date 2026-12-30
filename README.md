# Betting Wallet API

A small practice wallet for an online betting site, built to be tested. It holds a player's balance, takes bets, pays wins and lets a player stop gambling.

**Practice only.** There is no real money, no real games and no real players. It was built with AI assistance, as part of [Nokulunga Hlongwa's QA portfolio](https://nokulungah.github.io/qa-engineer-portfolio/).

## The rules

| # | Rule |
|---|---|
| 1 | Amounts are whole cents. R10.00 is `1000`. |
| 2 | A balance never goes below zero, even when many bets arrive at once. |
| 3 | Sending the same request again never moves money twice. |
| 4 | A bet is paid, lost or cancelled once. A different result later is refused. |
| 5 | Players can only see and use their own account. Only the operator can pay or cancel a bet. |
| 6 | Players who exclude themselves cannot deposit or bet, but open bets are still paid and they can withdraw. |
| 7 | Every change to a balance is in the transaction list, and the list adds up to the balance. |

## Requests

| Request | Who | What it does |
|---|---|---|
| `POST /players` | Operator | Creates a player and returns their token once |
| `GET /players/:id` | Player | Name, balance and whether they are excluded |
| `GET /players/:id/transactions` | Player | Every change to the balance |
| `POST /players/:id/deposits` 🔑 | Player | `{ "amount": 10000 }`, R10 to R50 000 |
| `POST /players/:id/withdrawals` 🔑 | Player | `{ "amount": 10000 }`, R10 to R50 000 |
| `POST /players/:id/bets` 🔑 | Player | `{ "stake": 2000, "game": "roulette" }`, R1 to R5 000 |
| `GET /players/:id/bets/:betId` | Player | One bet |
| `PUT /players/:id/exclusion` | Player | Stops deposits and bets |
| `POST /bets/:id/settlement` | Operator | `{ "result": "won", "payout": 5000 }` or `{ "result": "lost" }` |
| `POST /bets/:id/cancellation` | Operator | Returns the stake |

Send the token as `Authorization: Bearer <token>`. Requests marked 🔑 also need an `Idempotency-Key` header: a new value for each new request, and the same value when retrying.

## Run it

You need [Node.js](https://nodejs.org) 24 or newer. The API itself needs nothing else.

```bash
npm start                 # http://127.0.0.1:4100
```

To run the tests:

```bash
npm install
npm test                  # all API tests
npm run test:races        # the race tests, 10 times each
npm run test:faults       # plants bugs and checks that the tests catch them
```

To run the speed tests you also need [k6](https://k6.io), on Linux:

```bash
bash performance/run.sh normal 2 memory   # 100 visits a second, two servers
bash performance/run.sh spike 2 memory    # a sudden rush: 20 to 300 visits a second
bash performance/run.sh limit 2 memory    # climbs from 50 to 800 visits a second
bash performance/run.sh normal 2 disk     # also includes your disk
```

To use Postman, start the wallet, import `postman/betting-wallet.postman_collection.json` and run the whole collection in order.

## How it is tested

- **Two servers, one database.** The tests run two copies of the wallet, as a real site would, so requests can truly overlap.
- **The exact moment, every time.** For the race tests, the test holds the database lock while one request waits at each server, then lets both go. With the wallet's own lock removed, these tests failed in 20 of 20 runs. Simply sending many requests at once caught it in only 0 to 15 of 20.
- **The books are checked after every test.** Each player's transactions must add up to their balance and never drop below zero.
- **Planted bugs.** Twelve bugs are added one at a time to a copy of the code. The tests must catch every one.

## Speed

A visit is one bet, its result and a balance check. The goal, set before the first run, is 100 visits a second with 95% of each type of request within 100 ms and 99% within 250 ms.

- **The wallet's own code** meets it easily. With the database in memory it handled 800 visits a second, the highest step tried.
- **With the database on disk** it depends on the machine. Some of GitHub's test machines met the goal and some missed it, because every accepted bet waits until it is safely saved. Check the disk before relying on any figure.
- **A faster setting was turned down.** It does not wait for the disk, so a power cut could lose bets that were already accepted.
- After every speed test, all 200 players' balances are checked against their transactions.

## Not covered

Bonuses, currencies other than rand, deposit limits set by the player, real payment providers, player verification and licensing rules.
