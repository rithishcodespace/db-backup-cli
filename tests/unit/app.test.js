require('ts-node/register/transpile-only');

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { app, createApp } = require('../../src/app');

test('createApp returns an Express instance with routing capabilities', () => {
  const instance = createApp();
  assert.equal(typeof instance, 'function');
  assert.equal(typeof instance.use, 'function');
  assert.equal(typeof instance.get, 'function');
  assert.equal(typeof instance.post, 'function');
});

test('app export is a configured singleton Express instance', () => {
  assert.equal(typeof app, 'function');
  assert.equal(typeof app.listen, 'function');
});

test('mutating dashboard and metadata endpoints reject unauthenticated requests', async () => {
  const res1 = await request(app).post('/api/dashboard/trigger-backup').send({});
  assert.ok([400, 401].includes(res1.status));

  const res2 = await request(app).post('/api/schedules').send({ name: 'test', schedule: '0 2 * * *' });
  assert.ok([400, 401].includes(res2.status));
});

test('CORS allows 127.0.0.1:3000 loopback origin and blocks untrusted external origins', async () => {
  const allowedRes = await request(app)
    .get('/health?shallow=true')
    .set('Origin', 'http://127.0.0.1:3000');
  assert.equal(allowedRes.status, 200);
  assert.equal(allowedRes.headers['access-control-allow-origin'], 'http://127.0.0.1:3000');

  const blockedRes = await request(app)
    .get('/health?shallow=true')
    .set('Origin', 'https://evil.example.com');
  assert.equal(blockedRes.status, 500);
});
