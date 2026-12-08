const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { createRedisClient } = require('./redisClient');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function createCacheServer({ dataFile, port = 3333, baseTtlSeconds = 30, dbDelayMs = 400 } = {}) {
  const DATA_FILE = dataFile || path.join(__dirname, 'data', 'products.json');
  const redis = await createRedisClient();

  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(__dirname, 'public')));

  const server = http.createServer(app);
  const inFlight = new Map(); // Single-flight map for stampede protection
  let dbQueryCount = 0;

  // --- Simulated Database Helpers ---
  function ensureDataFile() {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    if (!fs.existsSync(DATA_FILE)) {
      const seed = [
        { id: 1, name: 'Mechanical Keyboard', price: 120, stock: 15 },
        { id: 2, name: 'Wireless Mouse', price: 60, stock: 30 },
        { id: 3, name: '27-inch Monitor', price: 320, stock: 8 },
        { id: 4, name: 'USB-C Hub', price: 45, stock: 25 },
      ];
      fs.writeFileSync(DATA_FILE, JSON.stringify(seed, null, 2));
    }
  }

  function readDB() {
    ensureDataFile();
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  }

  function writeDB(products) {
    ensureDataFile();
    fs.writeFileSync(DATA_FILE, JSON.stringify(products, null, 2));
  }

  // Heavy computation / slow DB query simulation
  async function fetchHeavyProductsFromDB() {
    dbQueryCount += 1;
    await sleep(dbDelayMs);
    const products = readDB();
    const totalInventoryValue = products.reduce((sum, p) => sum + p.price * p.stock, 0);
    return {
      count: products.length,
      totalInventoryValue,
      products,
      computedAt: new Date().toISOString(),
    };
  }

  async function fetchSingleProductFromDB(id) {
    dbQueryCount += 1;
    await sleep(dbDelayMs);
    const products = readDB();
    return products.find((p) => p.id === id) || null;
  }

  // Add slight random jitter to TTL so keys don't all expire simultaneously
  function ttlWithJitter(base = baseTtlSeconds) {
    return base + Math.floor(Math.random() * 5);
  }

  // --- Cache-Aside Helper with Stampede Protection (Lock + Single-Flight) ---
  async function getWithCacheAside(cacheKey, dbFetcher) {
    const start = Date.now();

    // 1. Try cache first
    const cached = await redis.get(cacheKey);
    if (cached !== null) {
      return {
        data: JSON.parse(cached),
        source: 'redis-cache',
        ttlRemaining: await redis.ttl(cacheKey),
        latencyMs: Date.now() - start,
      };
    }

    // 2. Coalesce concurrent requests on the same server instance (Single-Flight)
    if (inFlight.has(cacheKey)) {
      const data = await inFlight.get(cacheKey);
      return {
        data,
        source: 'coalesced-cache',
        ttlRemaining: await redis.ttl(cacheKey),
        latencyMs: Date.now() - start,
      };
    }

    const work = (async () => {
      const lockKey = `lock:${cacheKey}`;
      // Distributed Redis mutex (`NX` + `EX`) so multiple instances don't stampede DB
      const acquired = await redis.set(lockKey, '1', 'EX', 5, 'NX');
      if (!acquired) {
        await sleep(100);
        const retry = await redis.get(cacheKey);
        if (retry !== null) return JSON.parse(retry);
      }

      try {
        const freshData = await dbFetcher();
        if (freshData !== null) {
          await redis.set(cacheKey, JSON.stringify(freshData), 'EX', ttlWithJitter());
        }
        return freshData;
      } finally {
        if (acquired) await redis.del(lockKey);
      }
    })();

    inFlight.set(cacheKey, work);
    try {
      const data = await work;
      return {
        data,
        source: 'database',
        ttlRemaining: await redis.ttl(cacheKey),
        latencyMs: Date.now() - start,
      };
    } finally {
      inFlight.delete(cacheKey);
    }
  }

  // --- Routes ---

  // Heavy endpoint using Cache-Aside
  app.get('/api/products', async (req, res) => {
    const result = await getWithCacheAside('products:all', fetchHeavyProductsFromDB);
    res.json({ ...result, redisMode: redis.mode, dbQueryCount });
  });

  // Single product endpoint using Cache-Aside
  app.get('/api/products/:id', async (req, res) => {
    const id = Number(req.params.id);
    const result = await getWithCacheAside(`product:${id}`, () => fetchSingleProductFromDB(id));
    if (!result.data) return res.status(404).json({ error: 'Product not found' });
    res.json({ ...result, redisMode: redis.mode, dbQueryCount });
  });

  // Create product -> INVALIDATE list cache
  app.post('/api/products', async (req, res) => {
    const { name, price, stock = 10 } = req.body;
    if (!name || Number(price) <= 0) {
      return res.status(400).json({ error: 'Valid name and positive price required' });
    }
    const products = readDB();
    const nextId = products.reduce((max, p) => Math.max(max, p.id), 0) + 1;
    const created = { id: nextId, name: String(name).trim(), price: Number(price), stock: Number(stock) };
    products.push(created);
    writeDB(products);

    // Invalidate collection cache so next read fetches updated list
    await redis.del('products:all');
    res.status(201).json({ product: created, cacheAction: 'invalidated products:all' });
  });

  // Update product -> UPDATE item cache + INVALIDATE list cache
  app.put('/api/products/:id', async (req, res) => {
    const id = Number(req.params.id);
    const products = readDB();
    const idx = products.findIndex((p) => p.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Product not found' });

    const updated = {
      ...products[idx],
      ...(req.body.name !== undefined ? { name: String(req.body.name).trim() } : {}),
      ...(req.body.price !== undefined ? { price: Number(req.body.price) } : {}),
      ...(req.body.stock !== undefined ? { stock: Number(req.body.stock) } : {}),
    };
    products[idx] = updated;
    writeDB(products);

    // Update item cache directly & invalidate list cache
    await redis.set(`product:${id}`, JSON.stringify(updated), 'EX', ttlWithJitter());
    await redis.del('products:all');
    res.json({ product: updated, cacheAction: `updated product:${id}, invalidated products:all` });
  });

  // Delete product -> INVALIDATE item & list caches
  app.delete('/api/products/:id', async (req, res) => {
    const id = Number(req.params.id);
    const products = readDB();
    const filtered = products.filter((p) => p.id !== id);
    if (filtered.length === products.length) return res.status(404).json({ error: 'Product not found' });

    writeDB(filtered);
    await redis.del(`product:${id}`, 'products:all');
    res.json({ deletedId: id, cacheAction: `invalidated product:${id} & products:all` });
  });

  app.post('/api/cache/clear', async (req, res) => {
    await redis.del('products:all');
    res.json({ cleared: true });
  });

  app.get('/api/cache/status', (req, res) => {
    res.json({ redisMode: redis.mode, dbQueryCount, baseTtlSeconds });
  });

  async function start() {
    return new Promise((resolve) => {
      server.listen(port, () => resolve(server.address().port));
    });
  }

  async function stop() {
    await redis.quit();
    await new Promise((resolve) => server.close(resolve));
  }

  return { app, server, redis, start, stop, getDbQueryCount: () => dbQueryCount };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3333;
  createCacheServer({ port: PORT }).then(({ start, redis }) => {
    start().then((actualPort) => {
      console.log(`Cache-Aside API running at http://localhost:${actualPort} (Redis mode: ${redis.mode})`);
    });
  });
}

module.exports = { createCacheServer };
