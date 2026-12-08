# Question 33 — Solution Notes

## Part A: Redis Cache-Aside Pattern & Cache Invalidation/Update
- **Cache-Aside (Lazy Loading) on Heavy Endpoint (`GET /api/products` & `GET /api/products/:id`)**:
  1. Application checks Redis (`redis.get(key)`).
  2. **Cache Hit**: Returns cached JSON immediately (~1ms) without touching the database.
  3. **Cache Miss**: Queries the slow database (`400ms` simulated heavy aggregation), stores the result in Redis with a TTL (`redis.set(key, data, 'EX', ttl)`), and returns the response.
- **Invalidating / Updating Cache When Data Changes**:
  - `POST /api/products`: Writes to DB and **invalidates** (`redis.del('products:all')`) so stale list data isn't served.
  - `PUT /api/products/:id`: Writes to DB, **updates** `product:<id>` directly in Redis (`redis.set`), and **invalidates** `products:all`.
  - `DELETE /api/products/:id`: Deletes from DB and **invalidates** both `product:<id>` and `products:all`.
- Note: Uses `ioredis` to connect to `REDIS_URL` / `127.0.0.1:6379`, with an automatic Redis-compatible in-memory fallback (`redisClient.js`) if no local Redis server is running.

---

## Part B: Theoretical & Design Questions

### 1. What is a Cache Stampede (Thundering Herd) and how can it be prevented?
A **cache stampede** happens when a popular cached key expires (or is cold) and many concurrent requests miss the cache at the exact same moment. All of them simultaneously query the slow database, causing CPU spikes, connection pool exhaustion, or DB downtime.

**How to prevent it:**
1. **Distributed Mutex / Lock (`SET lockKey 1 NX EX 5`)**: Only the first request acquires the lock and recomputes the value from DB; other concurrent requests wait briefly and read the newly cached value. *(Implemented in `server.js`)*
2. **Request Coalescing (Single-Flight)**: Deduplicate concurrent in-flight promises for the same key inside the server so the DB query runs only once. *(Implemented via `inFlight` Map in `server.js`)*
3. **TTL Jitter**: Add a small random offset to TTL (`baseTTL + random(0, 5)`) so keys created together don't all expire at the exact same second. *(Implemented via `ttlWithJitter()` in `server.js`)*
4. **Probabilistic Early Expiration / Stale-While-Revalidate**: Refresh hot keys in the background slightly before the TTL expires so users never hit an expired key.

---

### 2. How do you choose a TTL, and what stale data risk does it create?
**How to choose a TTL:**
Balance **data freshness requirements** against **database load / cache hit rate**:
- **Rarely changing data** (product catalog, settings): Longer TTL (e.g. 5–60 minutes) + explicit invalidation on write.
- **Moderately changing data** (feeds, dashboards, reports): Short TTL (e.g. 10–60 seconds).
- **Highly critical / real-time data** (bank balances, live stock/seat counts): Very short TTL or skip caching / use strict write-through invalidation.

**Stale data risk:**
- Between the moment data changes in the DB and the moment the TTL expires, **readers receive outdated (stale) data** if invalidation was missed, failed, or done by another external service.
- **Impact**: Users might see an old price, deleted item, or wrong availability.
- **Mitigation**: Always pair TTL with **explicit cache invalidation/update on writes** — treat TTL as a safety net rather than the sole freshness mechanism.

---

## How to Run
```bash
npm start   # starts server at http://localhost:3333
npm test    # tests cache miss/hit, stampede prevention, POST/PUT/DELETE invalidation & update
```
