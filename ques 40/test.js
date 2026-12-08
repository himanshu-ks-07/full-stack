const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { WebSocket } = require('ws');
const { createAuctionServer } = require('./server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTests() {
  const testDataFile = path.join(__dirname, 'data', 'test-auctions.json');
  if (fs.existsSync(testDataFile)) fs.unlinkSync(testDataFile);

  let srv = createAuctionServer({ dataFile: testDataFile, port: 0 });
  let port = await srv.start();
  const baseUrl = `http://localhost:${port}`;

  const events = [];
  const ws = new WebSocket(`ws://localhost:${port}`);
  await new Promise((resolve) => {
    ws.on('open', resolve);
  });
  ws.on('message', (raw) => events.push(JSON.parse(raw.toString())));

  try {
    // 1. Create auction (3 seconds duration)
    const createRes = await fetch(`${baseUrl}/api/auctions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test Laptop', startingPrice: 100, minIncrement: 10, durationSeconds: 3 }),
    });
    const { auction } = await createRes.json();
    assert.strictEqual(createRes.status, 201);
    console.log('1. Created auction:', auction.id);

    // 2. Automatic bid validation (reject too-low bid)
    const lowRes = await fetch(`${baseUrl}/api/auctions/${auction.id}/bid`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bidder: 'Alice', amount: 50 }),
    });
    assert.strictEqual(lowRes.status, 400);
    console.log('2. Rejected too-low bid automatically');

    // 3. Part B: Two users bid at the EXACT same instant (150 vs 160)
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/auctions/${auction.id}/bid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bidder: 'Alice', amount: 150 }),
      }),
      fetch(`${baseUrl}/api/auctions/${auction.id}/bid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bidder: 'Bob', amount: 160 }),
      }),
    ]);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r2.status, 200);

    // Also test simultaneous EQUAL bids (both bid 170 at the same instant -> only ONE can win!)
    const [eq1, eq2] = await Promise.all([
      fetch(`${baseUrl}/api/auctions/${auction.id}/bid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bidder: 'Charlie', amount: 170 }),
      }),
      fetch(`${baseUrl}/api/auctions/${auction.id}/bid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bidder: 'Dave', amount: 170 }),
      }),
    ]);
    const statuses = [eq1.status, eq2.status].sort();
    assert.deepStrictEqual(statuses, [200, 400]);
    console.log('3. Concurrent same-instant bids serialized: only one valid higher bid won');

    // 4. Wait for auto-close at endTime + verify WebSocket live updates
    await sleep(3300);
    const listRes = await fetch(`${baseUrl}/api/auctions`);
    const listData = await listRes.json();
    const closedAuc = listData.auctions.find((a) => a.id === auction.id);
    assert.strictEqual(closedAuc.status, 'CLOSED');
    assert.strictEqual(closedAuc.highestBid, 170);
    assert(events.some((e) => e.event === 'BID_PLACED'), 'Should broadcast BID_PLACED');
    assert(events.some((e) => e.event === 'AUCTION_CLOSED'), 'Should broadcast AUCTION_CLOSED');
    console.log('4. Auction auto-closed at end time and broadcasted to viewers');

    // 5. Part B: Reliable close across SERVER RESTART
    const shortRes = await fetch(`${baseUrl}/api/auctions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Restart Test Item', startingPrice: 200, minIncrement: 10, durationSeconds: 1.5 }),
    });
    const { auction: shortAuc } = await shortRes.json();

    // Shut down server BEFORE endTime
    ws.close();
    await srv.stop();
    console.log('5a. Server stopped while auction is still OPEN...');

    // Wait while server is DOWN so endTime passes offline
    await sleep(1800);

    // Restart server
    srv = createAuctionServer({ dataFile: testDataFile, port: 0 });
    port = await srv.start();
    const afterRestartRes = await fetch(`http://localhost:${port}/api/auctions`);
    const afterRestartData = await afterRestartRes.json();
    const recoveredAuc = afterRestartData.auctions.find((a) => a.id === shortAuc.id);
    assert.strictEqual(recoveredAuc.status, 'CLOSED');
    console.log('5b. Server restarted -> expired auction automatically closed on recovery!');

    console.log('\nALL Q40 TESTS PASSED!');
  } finally {
    await srv.stop();
    if (fs.existsSync(testDataFile)) fs.unlinkSync(testDataFile);
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
