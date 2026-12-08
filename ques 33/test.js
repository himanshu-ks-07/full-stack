const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createCacheServer } = require('./server');

async function runTests() {
  const testDataFile = path.join(__dirname, 'data', 'test-products.json');
  if (fs.existsSync(testDataFile)) fs.unlinkSync(testDataFile);

  const srv = await createCacheServer({
    dataFile: testDataFile,
    port: 0,
    baseTtlSeconds: 20,
    dbDelayMs: 250,
  });
  const port = await srv.start();
  const baseUrl = `http://localhost:${port}`;

  try {
    // 1. First GET -> Cache MISS (hits slow DB)
    const missRes = await fetch(`${baseUrl}/api/products`);
    const missJson = await missRes.json();
    assert.strictEqual(missJson.source, 'database');
    assert(missJson.latencyMs >= 200, 'Expected DB delay on cache miss');
    assert.strictEqual(srv.getDbQueryCount(), 1);
    console.log(`1. Cache MISS verified (${missJson.latencyMs}ms, source=${missJson.source})`);

    // 2. Second GET -> Cache HIT (fast from Redis)
    const hitRes = await fetch(`${baseUrl}/api/products`);
    const hitJson = await hitRes.json();
    assert.strictEqual(hitJson.source, 'redis-cache');
    assert(hitJson.latencyMs < 100, 'Expected fast response on cache hit');
    assert.strictEqual(srv.getDbQueryCount(), 1); // DB NOT queried again!
    console.log(`2. Cache HIT verified (${hitJson.latencyMs}ms, source=${hitJson.source})`);

    // 3. Stampede Protection: clear cache and fire 10 concurrent GETs simultaneously
    await fetch(`${baseUrl}/api/cache/clear`, { method: 'POST' });
    const stampedeResults = await Promise.all(
      Array.from({ length: 10 }, () => fetch(`${baseUrl}/api/products`).then((r) => r.json()))
    );
    assert.strictEqual(stampedeResults.length, 10);
    assert.strictEqual(srv.getDbQueryCount(), 2, 'Stampede protection should hit DB only ONCE for 10 concurrent misses');
    console.log('3. Cache stampede prevented: 10 concurrent misses caused only 1 DB query');

    // 4. POST creates item and INVALIDATES collection cache
    const postRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Webcam', price: 90, stock: 5 }),
    });
    assert.strictEqual(postRes.status, 201);

    const afterPost = await (await fetch(`${baseUrl}/api/products`)).json();
    assert.strictEqual(afterPost.source, 'database');
    assert(afterPost.data.products.some((p) => p.name === 'Webcam'));
    console.log('4. POST invalidated products:all cache -> next GET fetched fresh DB data');

    // 5. PUT updates item cache directly AND invalidates list cache
    const putRes = await fetch(`${baseUrl}/api/products/1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ price: 199 }),
    });
    assert.strictEqual(putRes.status, 200);

    const singleItem = await (await fetch(`${baseUrl}/api/products/1`)).json();
    assert.strictEqual(singleItem.source, 'redis-cache');
    assert.strictEqual(singleItem.data.price, 199);
    console.log('5. PUT updated product:1 directly in cache (served from redis-cache with new price)');

    // 6. DELETE invalidates both item & list caches
    const delRes = await fetch(`${baseUrl}/api/products/1`, { method: 'DELETE' });
    assert.strictEqual(delRes.status, 200);
    const getDeleted = await fetch(`${baseUrl}/api/products/1`);
    assert.strictEqual(getDeleted.status, 404);
    console.log('6. DELETE invalidated product:1 & products:all caches');

    console.log('\nALL Q33 TESTS PASSED!');
  } finally {
    await srv.stop();
    if (fs.existsSync(testDataFile)) fs.unlinkSync(testDataFile);
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
