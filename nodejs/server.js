import express from 'express';
import { createClient } from 'redis';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const redis = createClient({
  url: process.env.REDIS_URL || 'redis://127.0.0.1:6380',
  disableOfflineQueue: true,
});
redis.on('error', (error) => console.error('Redis:', error.message));
await redis.connect();

const app = express();
const script = readFileSync(new URL('./limiter.lua', import.meta.url), 'utf8');
const prefix = process.env.REDIS_PREFIX || 'node-limiter';
const windowMs = 60_000;
const tiers = new Map([
  ['free_demo_key', { name: 'free', limit: 10 }],
  ['premium_demo_key', { name: 'premium', limit: 100 }],
]);

// Every instance uses the same Redis state. Lua makes each decision atomic.
async function rateLimit(req, res, next) {
  const apiKey = req.get('x-api-key');
  const tier = tiers.get(apiKey);
  if (!tier) return res.status(401).json({ error: 'A valid x-api-key is required' });

  const subject = createHash('sha256').update(apiKey).digest('hex');
  const [allowed, remaining, retryMs, algorithm] = await redis.eval(script, {
    keys: [
      `${prefix}:algorithms`,
      `${prefix}:token:${subject}`,
      `${prefix}:sliding:${subject}`,
      `${prefix}:metrics`,
    ],
    arguments: [tier.name, String(tier.limit), String(windowMs)],
  });

  res.set({
    'X-RateLimit-Limit': String(tier.limit),
    'X-RateLimit-Remaining': String(remaining),
    'X-RateLimit-Tier': tier.name,
    'X-RateLimit-Algorithm': algorithm,
  });
  if (!allowed) {
    res.set('Retry-After', String(Math.max(1, Math.ceil(retryMs / 1000))));
    return res.status(429).json({ error: 'Rate limit exceeded' });
  }
  next();
}

app.get('/api/data', rateLimit, (req, res) => {
  res.json({ message: 'Request accepted' });
});

app.get('/metrics', async (req, res) => {
  const counts = await redis.hGetAll(`${prefix}:metrics`);
  const accepted = Number(counts.accepted || 0);
  const blocked = Number(counts.blocked || 0);
  res.json({ accepted, blocked, total: accepted + blocked });
});

// Express 5 forwards rejected async handlers here; Redis errors deny access.
app.use((error, req, res, next) => {
  console.error(error.message);
  res.status(503).json({ error: 'Rate limiter unavailable' });
});

const server = app.listen(Number(process.env.PORT || 3000), '127.0.0.1', () => {
  console.log(`Rate limiter running at http://127.0.0.1:${server.address().port}`);
});
