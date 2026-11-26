import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { createClient } from 'redis';

// These are integration tests: real Redis and two independent Node processes.
const prefix = `node-limiter-test:${randomUUID()}`;
const redis = createClient({
  url: process.env.REDIS_URL || 'redis://127.0.0.1:6380',
  socket: { reconnectStrategy: false },
});
redis.on('error', () => {});
const processes = [];
let urls;

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: import.meta.dirname,
      env: { ...process.env, PORT: '0', REDIS_PREFIX: prefix },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    processes.push(child);
    const timer = setTimeout(() => reject(new Error('Server startup timed out')), 10_000);
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) { clearTimeout(timer); resolve(match[0]); }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited with code ${code}`));
    });
  });
}

async function clearTestKeys() {
  // Only this test run's unique namespace is removed. Never FLUSHDB.
  const keys = await redis.keys(`${prefix}:*`);
  if (keys.length) await redis.del(keys);
}

before(async () => {
  await redis.connect();
  urls = await Promise.all([startServer(), startServer()]);
});
beforeEach(clearTestKeys);
after(async () => {
  await Promise.all(processes.map((child) => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill();
  })));
  if (redis.isReady) { await clearTestKeys(); await redis.quit(); }
});

const request = (instance = 0, key = 'free_demo_key') => fetch(`${urls[instance]}/api/data`, {
  headers: { 'x-api-key': key },
});
const metrics = async (instance = 0) => (await fetch(`${urls[instance]}/metrics`)).json();
const switchAlgorithm = (tier, algorithm) => redis.hSet(`${prefix}:algorithms`, tier, algorithm);
const stateKey = (algorithm) => `${prefix}:${algorithm}:${createHash('sha256').update('free_demo_key').digest('hex')}`;

test('missing and unknown API keys are rejected without affecting metrics', async () => {
  assert.equal((await fetch(`${urls[0]}/api/data`)).status, 401);
  assert.equal((await request(0, 'unknown')).status, 401);
  assert.deepEqual(await metrics(), { accepted: 0, blocked: 0, total: 0 });
});

for (const algorithm of ['TOKEN_BUCKET', 'SLIDING_WINDOW_COUNTER']) {
  test(`${algorithm}: concurrent requests share one limit across two servers`, async () => {
    await switchAlgorithm('free', algorithm);
    await switchAlgorithm('premium', algorithm);
    const free = await Promise.all(Array.from({ length: 20 }, (_, i) => request(i % 2)));
    const premium = await Promise.all(Array.from({ length: 105 }, (_, i) => request(i % 2, 'premium_demo_key')));
    assert.equal(free.filter((response) => response.status === 200).length, 10);
    assert.equal(free.filter((response) => response.status === 429).length, 10);
    assert.equal(premium.filter((response) => response.status === 200).length, 100);
    assert.equal(premium.filter((response) => response.status === 429).length, 5);
    assert.equal(free[0].headers.get('x-ratelimit-algorithm'), algorithm);
    assert.equal(premium[0].headers.get('x-ratelimit-tier'), 'premium');
    const blocked = free.find((response) => response.status === 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    assert.deepEqual(await metrics(), { accepted: 110, blocked: 15, total: 125 });
    assert.deepEqual(await metrics(1), await metrics());
  });
}

test('algorithm changes take effect on both running servers and only the chosen tier', async () => {
  assert.equal((await request()).headers.get('x-ratelimit-algorithm'), 'TOKEN_BUCKET');
  await switchAlgorithm('free', 'SLIDING_WINDOW_COUNTER');
  for (let instance = 0; instance < 2; instance++) {
    assert.equal((await request(instance)).headers.get('x-ratelimit-algorithm'), 'SLIDING_WINDOW_COUNTER');
    assert.equal((await request(instance, 'premium_demo_key')).headers.get('x-ratelimit-algorithm'), 'TOKEN_BUCKET');
  }
  await switchAlgorithm('free', 'TOKEN_BUCKET');
  assert.equal((await request(1)).headers.get('x-ratelimit-algorithm'), 'TOKEN_BUCKET');
});

test('Token Bucket refills tokens as time passes', async () => {
  const [seconds, microseconds] = await redis.sendCommand(['TIME']);
  const now = Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
  await redis.hSet(stateKey('token'), { tokens: '0', updated: String(now - 6100) });
  assert.equal((await request()).status, 200);
  assert.equal((await request(1)).status, 429);
});

test('Sliding Window Counter weights previous traffic and discards expired windows', async () => {
  await switchAlgorithm('free', 'SLIDING_WINDOW_COUNTER');
  // Seed using Redis time atomically so this also works at minute boundaries.
  await redis.eval(`
    local now = tonumber(redis.call('TIME')[1]) * 1000
    local bucket = math.floor(now / 60000)
    redis.call('HSET', KEYS[1], 'bucket', bucket - 1, 'current', 1, 'previous', 999)
    return 1
  `, { keys: [stateKey('sliding')], arguments: [] });
  assert.equal((await request()).status, 200);
  const state = await redis.hGetAll(stateKey('sliding'));
  assert.equal(state.previous, '1');
  assert.equal(state.current, '1');

  await redis.hSet(stateKey('sliding'), { bucket: '0', current: '100', previous: '100' });
  assert.equal((await request(1)).status, 200);
  assert.equal(await redis.hGet(stateKey('sliding'), 'previous'), '0');
  assert.ok(await redis.pTTL(stateKey('sliding')) > 0);
});

test('invalid shared algorithm settings deny access instead of bypassing the limiter', async () => {
  await switchAlgorithm('free', 'INVALID');
  assert.equal((await request()).status, 503);
  assert.deepEqual(await metrics(), { accepted: 0, blocked: 0, total: 0 });
});
