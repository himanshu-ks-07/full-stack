# Question 40 — Solution Notes

## Part A: Realtime Auction Implementation
- **Live updates for all viewers**: Uses WebSockets (`ws` in `server.js`). Whenever an auction is created, a valid bid is placed, or an auction closes, the server broadcasts `AUCTION_CREATED`, `BID_PLACED`, or `AUCTION_CLOSED` to all connected clients.
- **Automatic bid validation**: Every bid sent to `POST /api/auctions/:id/bid` is validated on the server:
  1. Auction must exist and be `OPEN` with `Date.now() < endTime`.
  2. Bidder name must be non-empty.
  3. Bid amount must be a positive number `>= minRequired` (`startingPrice` for first bid, or `highestBid + minIncrement`).
- **Automatic closing at end time**: Each open auction schedules a `setTimeout` for `endTime - Date.now()` plus a 1-second background sweeper. When `endTime` is reached, status becomes `CLOSED`, the winner is locked, state is persisted to `data/auctions.json`, and `AUCTION_CLOSED` is broadcast live.

---

## Part B: Theoretical & Design Questions

### 1. Two users bid at the same instant — how do you guarantee only the valid higher bid wins?
If two requests arrive simultaneously, reading the current highest bid and updating it separately causes a **race condition** (both could read `highestBid = 100` and both think `120` is valid, or the lower one could overwrite the higher one).

**How to guarantee only one valid higher bid wins:**
1. **Serialize / Lock per Auction (used in `server.js` via `withAuctionLock`)**:
   - Each auction has a mutex queue (or in a DB, **Pessimistic Locking** with `SELECT ... FROM auctions WHERE id = ? FOR UPDATE` inside a transaction).
   - Requests execute strictly one after another, so the second bid always sees the updated `highestBid` from the first.
2. **Optimistic Concurrency Control (Version Check)**:
   - Store a `version` number on the auction (also supported via `expectedVersion` in `server.js`).
   - In SQL:
     ```sql
     UPDATE auctions
     SET highest_bid = :amount, highest_bidder = :user, version = version + 1
     WHERE id = :id AND status = 'OPEN' AND version = :expectedVersion AND :amount > highest_bid;
     ```
   - Only one concurrent transaction gets `affectedRows = 1`; the other gets `0` and is rejected/retried.
3. **Atomic Redis Lua Script** (for high-scale systems): Redis runs Lua scripts atomically on a single thread, checking `amount > currentBid` and updating in one uninterruptible step.

---

### 2. How do you close auctions reliably if the server restarts?
An in-memory `setTimeout` alone is lost whenever the server crashes or restarts.

**How to make closing restart-safe:**
1. **Persist `endTime` & `status` in durable storage** (`data/auctions.json` or a database), never rely only on RAM timers.
2. **Startup Recovery (`recoverAuctionsOnStartup` in `server.js`)**:
   - On every server boot, query all auctions with `status = 'OPEN'`.
   - If `now >= endTime` (it expired while the server was offline), **close it immediately**, record the winner, and notify clients.
   - If `now < endTime`, **re-schedule** the timer for the remaining time (`endTime - now`).
3. **Periodic Sweeper / Cron + Request-Time Guard**:
   - A periodic background job checks `WHERE status = 'OPEN' AND end_time <= NOW()`.
   - Even before the sweeper runs, the bid endpoint checks `now >= endTime` and rejects late bids + closes the auction immediately.
4. **Multi-server production**: Use a persistent delayed-job queue (e.g., BullMQ on Redis) or a single-leader DB cron job so multiple instances don't duplicate close work.

---

## How to Run
```bash
npm start   # starts server at http://localhost:4040
npm test    # runs automated tests (validation, concurrent bids, auto-close, restart recovery)
```
