const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

function createAuctionServer({ dataFile, port = 4040 } = {}) {
  const DATA_FILE = dataFile || path.join(__dirname, 'data', 'auctions.json');
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(__dirname, 'public')));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server });

  // In-memory timers and per-auction mutex queues
  const timers = new Map();
  const locks = new Map();

  // --- Persistence Helpers (survives server restarts) ---
  function ensureDataFile() {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    if (!fs.existsSync(DATA_FILE)) {
      const now = Date.now();
      const seed = [
        {
          id: 'auc-1',
          title: 'Vintage Mechanical Keyboard',
          startingPrice: 100,
          minIncrement: 10,
          highestBid: 0,
          highestBidder: null,
          version: 1,
          status: 'OPEN',
          createdAt: now,
          endTime: now + 120 * 1000, // 2 minutes from first boot
          closedAt: null,
          bids: [],
        },
      ];
      fs.writeFileSync(DATA_FILE, JSON.stringify(seed, null, 2));
    }
  }

  function loadAuctions() {
    ensureDataFile();
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  }

  function saveAuctions(auctions) {
    // Write atomically via temp file so crashes never corrupt state
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(auctions, null, 2));
    fs.renameSync(tmpFile, DATA_FILE);
  }

  // --- Concurrency Lock (Part B: guarantees atomic bid ordering) ---
  function withAuctionLock(auctionId, task) {
    const prev = locks.get(auctionId) || Promise.resolve();
    const next = prev.then(task, task);
    locks.set(
      auctionId,
      next.finally(() => {
        if (locks.get(auctionId) === next) locks.delete(auctionId);
      })
    );
    return next;
  }

  // --- WebSocket Broadcast to all live viewers ---
  function broadcast(event, payload) {
    const msg = JSON.stringify({ event, payload, serverTime: Date.now() });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  }

  // --- Close Auction (idempotent) ---
  function closeAuction(auctionId) {
    return withAuctionLock(auctionId, async () => {
      if (timers.has(auctionId)) {
        clearTimeout(timers.get(auctionId));
        timers.delete(auctionId);
      }
      const auctions = loadAuctions();
      const auction = auctions.find((a) => a.id === auctionId);
      if (!auction || auction.status === 'CLOSED') return auction;

      auction.status = 'CLOSED';
      auction.closedAt = Date.now();
      auction.version += 1;
      saveAuctions(auctions);

      broadcast('AUCTION_CLOSED', {
        auction,
        winner: auction.highestBidder,
        finalBid: auction.highestBid,
      });
      return auction;
    });
  }

  // --- Schedule auto-close timer + startup recovery (Part B) ---
  function scheduleAuctionClose(auction) {
    if (auction.status !== 'OPEN') return;
    if (timers.has(auction.id)) {
      clearTimeout(timers.get(auction.id));
    }

    const remainingMs = auction.endTime - Date.now();
    if (remainingMs <= 0) {
      // End time already passed (e.g., while server was offline) -> close immediately
      closeAuction(auction.id);
      return;
    }

    const timer = setTimeout(() => {
      closeAuction(auction.id);
    }, remainingMs);
    if (timer.unref) timer.unref();
    timers.set(auction.id, timer);
  }

  async function recoverAuctionsOnStartup() {
    const auctions = loadAuctions();
    for (const auction of auctions) {
      if (auction.status === 'OPEN') {
        if (Date.now() >= auction.endTime) {
          await closeAuction(auction.id);
        } else {
          scheduleAuctionClose(auction);
        }
      }
    }
  }

  // Safety-net sweeper every 1s in case a timer drifts
  const sweepInterval = setInterval(() => {
    const auctions = loadAuctions();
    const now = Date.now();
    for (const a of auctions) {
      if (a.status === 'OPEN' && now >= a.endTime) {
        closeAuction(a.id);
      }
    }
  }, 1000);
  if (sweepInterval.unref) sweepInterval.unref();

  // --- Routes ---
  app.get('/api/auctions', (req, res) => {
    res.json({ auctions: loadAuctions(), serverTime: Date.now() });
  });

  app.post('/api/auctions', (req, res) => {
    const { title, startingPrice = 100, minIncrement = 10, durationSeconds = 60 } = req.body;
    if (!title || String(title).trim().length === 0) {
      return res.status(400).json({ error: 'Title is required' });
    }
    const start = Number(startingPrice);
    const inc = Number(minIncrement);
    const dur = Number(durationSeconds);
    if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(inc) || inc <= 0 || !Number.isFinite(dur) || dur <= 0) {
      return res.status(400).json({ error: 'startingPrice, minIncrement, and durationSeconds must be positive numbers' });
    }

    const auctions = loadAuctions();
    const now = Date.now();
    const auction = {
      id: `auc-${now}-${Math.random().toString(36).slice(2, 6)}`,
      title: String(title).trim(),
      startingPrice: start,
      minIncrement: inc,
      highestBid: 0,
      highestBidder: null,
      version: 1,
      status: 'OPEN',
      createdAt: now,
      endTime: now + dur * 1000,
      closedAt: null,
      bids: [],
    };
    auctions.push(auction);
    saveAuctions(auctions);
    scheduleAuctionClose(auction);
    broadcast('AUCTION_CREATED', { auction });
    res.status(201).json({ auction });
  });

  app.post('/api/auctions/:id/bid', async (req, res) => {
    const { id } = req.params;
    const { bidder, amount, expectedVersion } = req.body;

    const result = await withAuctionLock(id, async () => {
      const auctions = loadAuctions();
      const auction = auctions.find((a) => a.id === id);
      if (!auction) {
        return { status: 404, body: { error: 'Auction not found' } };
      }

      const now = Date.now();
      if (auction.status === 'CLOSED' || now >= auction.endTime) {
        if (auction.status === 'OPEN') {
          auction.status = 'CLOSED';
          auction.closedAt = now;
          auction.version += 1;
          saveAuctions(auctions);
          broadcast('AUCTION_CLOSED', {
            auction,
            winner: auction.highestBidder,
            finalBid: auction.highestBid,
          });
        }
        return { status: 400, body: { error: 'Auction is already closed' } };
      }

      // Optional optimistic concurrency version check
      if (expectedVersion !== undefined && Number(expectedVersion) !== auction.version) {
        return {
          status: 409,
          body: { error: 'Stale auction version: another bid just updated this auction', currentHighestBid: auction.highestBid, version: auction.version },
        };
      }

      const cleanBidder = typeof bidder === 'string' ? bidder.trim() : '';
      if (!cleanBidder) {
        return { status: 400, body: { error: 'Bidder name is required' } };
      }

      const bidAmount = Number(amount);
      if (!Number.isFinite(bidAmount) || bidAmount <= 0) {
        return { status: 400, body: { error: 'Bid amount must be a positive number' } };
      }

      const minRequired = auction.highestBidder
        ? auction.highestBid + auction.minIncrement
        : auction.startingPrice;

      if (bidAmount < minRequired) {
        return {
          status: 400,
          body: {
            error: `Bid too low. Minimum valid bid is ${minRequired}`,
            minRequired,
            currentHighestBid: auction.highestBid,
          },
        };
      }

      // Valid higher bid -> accept atomically
      auction.highestBid = bidAmount;
      auction.highestBidder = cleanBidder;
      auction.version += 1;
      const bidRecord = { bidder: cleanBidder, amount: bidAmount, timestamp: now };
      auction.bids.unshift(bidRecord);
      saveAuctions(auctions);

      broadcast('BID_PLACED', { auction, bid: bidRecord });
      return { status: 200, body: { message: 'Bid accepted', auction, bid: bidRecord } };
    });

    res.status(result.status).json(result.body);
  });

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ event: 'INIT', payload: { auctions: loadAuctions() }, serverTime: Date.now() }));
  });

  async function start() {
    await recoverAuctionsOnStartup();
    return new Promise((resolve) => {
      server.listen(port, () => {
        const addr = server.address();
        resolve(addr.port);
      });
    });
  }

  async function stop() {
    clearInterval(sweepInterval);
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }

  return { app, server, start, stop };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 4040;
  const appInstance = createAuctionServer({ port: PORT });
  appInstance.start().then((actualPort) => {
    console.log(`Realtime Auction running at http://localhost:${actualPort}`);
  });
}

module.exports = { createAuctionServer };
