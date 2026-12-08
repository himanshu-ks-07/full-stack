const Redis = require('ioredis');

// Lightweight Redis-compatible in-memory fallback when no local Redis daemon is running
class InMemoryRedis {
  constructor() {
    this.store = new Map();
    this.mode = 'in-memory-fallback';
  }

  _isExpired(entry) {
    return entry.expiresAt !== null && Date.now() >= entry.expiresAt;
  }

  async get(key) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (this._isExpired(entry)) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  // Supports: set(key, value), set(key, value, 'EX', seconds), and optional 'NX'
  async set(key, value, ...args) {
    let ttlSeconds = null;
    let onlyIfNotExists = false;

    for (let i = 0; i < args.length; i++) {
      const token = String(args[i]).toUpperCase();
      if (token === 'EX' && args[i + 1] !== undefined) {
        ttlSeconds = Number(args[i + 1]);
        i++;
      } else if (token === 'NX') {
        onlyIfNotExists = true;
      }
    }

    if (onlyIfNotExists) {
      const existing = await this.get(key);
      if (existing !== null) return null;
    }

    const expiresAt = ttlSeconds !== null ? Date.now() + ttlSeconds * 1000 : null;
    this.store.set(key, { value: String(value), expiresAt });
    return 'OK';
  }

  async del(...keys) {
    let count = 0;
    for (const k of keys) {
      if (this.store.delete(k)) count++;
    }
    return count;
  }

  async ttl(key) {
    const entry = this.store.get(key);
    if (!entry) return -2;
    if (this._isExpired(entry)) {
      this.store.delete(key);
      return -2;
    }
    if (entry.expiresAt === null) return -1;
    return Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000));
  }

  async quit() {
    this.store.clear();
    return 'OK';
  }
}

async function createRedisClient() {
  if (process.env.USE_IN_MEMORY_REDIS === 'true') {
    return new InMemoryRedis();
  }

  const url = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
  const client = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 600,
    retryStrategy: () => null, // Fail fast to fallback if Redis server isn't running
  });

  // Prevent unhandled error logs during probe
  client.on('error', () => {});

  try {
    await client.connect();
    await client.ping();
    client.mode = 'redis-server';
    return client;
  } catch {
    client.disconnect();
    return new InMemoryRedis();
  }
}

module.exports = { createRedisClient, InMemoryRedis };
