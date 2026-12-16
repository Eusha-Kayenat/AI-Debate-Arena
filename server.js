import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

// ─── Middleware ─────────────────────────────────────
app.use(express.json({ limit: '512kb' }));         // Cap payload size
app.use(express.static(__dirname, {
  etag: false,
  maxAge: 0,
  setHeaders: (res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  }
}));

// ─── Simple rate limiter ────────────────────────────
const rateMap = new Map();
const RATE_WINDOW = 10_000;  // 10 seconds
const RATE_LIMIT  = 15;      // max requests per window

function checkRate(ip) {
  const now = Date.now();
  let entry = rateMap.get(ip);
  if (!entry || now - entry.start > RATE_WINDOW) {
    entry = { start: now, count: 0 };
    rateMap.set(ip, entry);
  }
  entry.count++;
  return entry.count <= RATE_LIMIT;
}

// Clean up stale entries every 60s
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateMap) {
    if (now - entry.start > RATE_WINDOW) rateMap.delete(ip);
  }
}, 60_000);

// ─── Health / key check ─────────────────────────────
app.get('/api/key-status', (_req, res) => {
  const raw = (process.env.OPENAI_API_KEY || '').trim();
  const hasKey = !!(raw && raw !== 'your-api-key-here');
  res.json({ configured: hasKey });
});

// ─── Streaming proxy to OpenAI ─────────────────────
app.post('/api/chat', async (req, res) => {
  const apiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'your-api-key-here') {
    return res.status(401).json({ error: { message: 'OPENAI_API_KEY not set in .env file' } });
  }

  // Rate limit
  if (!checkRate(req.ip)) {
    return res.status(429).json({ error: { message: 'Too many requests. Please slow down.' } });
  }

  // Basic body validation
  const { model, messages } = req.body || {};
  if (!model || typeof model !== 'string') {
    return res.status(400).json({ error: { message: 'Missing or invalid "model" field.' } });
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: { message: 'Missing or empty "messages" array.' } });
  }
  // Reject messages array that is unreasonably large
  if (messages.length > 50) {
    return res.status(400).json({ error: { message: 'Too many messages in request (max 50).' } });
  }

  // Enforce max_tokens ceiling to prevent runaway cost
  const maxTokens = Math.min(Number(req.body.max_tokens) || 600, 2000);
  const sanitizedBody = {
    model,
    messages,
    stream: !!req.body.stream,
    max_tokens: maxTokens,
  };

  // Upstream timeout via AbortController (90 seconds)
  const upstreamAbort = new AbortController();
  const timeout = setTimeout(() => upstreamAbort.abort(), 90_000);

  try {
    const upstream = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(sanitizedBody),
      signal: upstreamAbort.signal,
    });

    clearTimeout(timeout);

    // Forward status and content-type
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });

    // Pipe the readable stream straight through
    const reader = upstream.body.getReader();
    const pump = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) { res.end(); return; }
        if (!res.writableEnded) res.write(value);
      }
    };

    // If client disconnects, cancel the upstream reader
    req.on('close', () => { clearTimeout(timeout); reader.cancel(); });

    await pump();
  } catch (err) {
    clearTimeout(timeout);
    console.error('Proxy error:', err.message);
    if (!res.headersSent) {
      const status = err.name === 'AbortError' ? 504 : 502;
      const msg = err.name === 'AbortError'
        ? 'Upstream request timed out (90s).'
        : `Proxy error: ${err.message}`;
      res.status(status).json({ error: { message: msg } });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

// ─── Catch-all: serve index.html for SPA ────────────
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ─── Start ──────────────────────────────────────────
const server = app.listen(PORT, () => {
  const keyStatus = (process.env.OPENAI_API_KEY || '').trim() && process.env.OPENAI_API_KEY.trim() !== 'your-api-key-here'
    ? 'API key loaded from .env'
    : 'WARNING: Set OPENAI_API_KEY in .env';
  console.log('');
  console.log('  AI Debate Arena');
  console.log(`  http://localhost:${PORT}`);
  console.log(`  ${keyStatus}`);
  console.log('');
}).on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ERROR: Port ${PORT} is already in use.`);
    console.error(`  Try: PORT=3001 npm start\n`);
    process.exit(1);
  }
  throw err;
});

// Graceful shutdown
process.on('SIGINT', () => { server.close(); process.exit(0); });
process.on('SIGTERM', () => { server.close(); process.exit(0); });
