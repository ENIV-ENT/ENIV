const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { installFakeDb } = require('./helpers/fakeDb');

process.env.NODE_ENV = 'test';
const { JWT_SECRET } = require('../backend/config/jwt');

const USERS = {
  1: { id: 1, username: 'lea', role: 'eleve', classe_id: 4 },
  2: { id: 2, username: 'prof', role: 'admin', classe_id: 4 },
  3: { id: 3, username: 'adminsansclasse', role: 'admin', classe_id: null },
};
const fake = installFakeDb((method, sql, params) => {
  if (method === 'get' && sql.startsWith('SELECT * FROM users WHERE id')) return USERS[params[0]];
  if (method === 'all' && sql.includes('COUNT(*)')) return [{ total: 123 }];
  if (method === 'all' && sql.includes('FROM devoir_logs') && sql.includes('LIMIT ? OFFSET ?')) return [{ id: 9, action: 'create' }];
  if (method === 'all' && sql.includes('SELECT DISTINCT')) return [{ user_id: 2, username: 'prof' }];
  return undefined;
});

const emailFile = path.join(__dirname, '../backend/services/email.js');
require.cache[emailFile] = { id: emailFile, filename: emailFile, loaded: true, exports: {} };

const router = require('../backend/routes/admin');
let server;
let base;

before(() => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/admin/logs/devoirs`;
});
after(() => server.close());

beforeEach(() => {
  fake.calls.length = 0;
});

const get = (userId, query = '') => fetch(`${base}${query}`, {
  headers: { authorization: `Bearer ${jwt.sign({ userId }, JWT_SECRET)}` },
});

const logQueries = () => fake.calls.filter((c) => c.method === 'all' && c.sql.includes('FROM devoir_logs'));

test('an unauthenticated request is rejected', async () => {
  const res = await fetch(base);
  assert.equal(res.status, 401);
});

test('a student cannot read the logs', async () => {
  const res = await get(1);
  assert.equal(res.status, 403);
  assert.equal(logQueries().length, 0);
});

test('an admin without class gets an empty page', async () => {
  const res = await get(3);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { logs: [], total: 0, authors: [] });
});

test('default page: limit 50, offset 0, response shape { logs, total, authors }', async () => {
  const res = await get(2);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.total, 123);
  assert.equal(body.logs.length, 1);
  assert.equal(body.authors.length, 1);

  const page = logQueries().find((c) => c.sql.includes('LIMIT ? OFFSET ?'));
  assert.deepEqual(page.params.slice(-2), [50, 0]);
});

test('limit and offset are passed through, with clamping and validation', async () => {
  await get(2, '?limit=10&offset=20');
  let page = logQueries().find((c) => c.sql.includes('LIMIT ? OFFSET ?'));
  assert.deepEqual(page.params.slice(-2), [10, 20]);

  fake.calls.length = 0;
  await get(2, '?limit=99999&offset=-5');
  page = logQueries().find((c) => c.sql.includes('LIMIT ? OFFSET ?'));
  assert.deepEqual(page.params.slice(-2), [200, 0]);

  fake.calls.length = 0;
  await get(2, '?limit=abc&offset=1.5');
  page = logQueries().find((c) => c.sql.includes('LIMIT ? OFFSET ?'));
  assert.deepEqual(page.params.slice(-2), [50, 0]);
});

test('the action filter keeps only known actions and parameterizes the IN clause', async () => {
  await get(2, '?actions=create,delete,bogus');
  const count = logQueries().find((c) => c.sql.includes('COUNT(*)'));
  assert.ok(count.sql.includes('l.action IN (?, ?)'));
  assert.deepEqual(count.params, [4, 'create', 'delete']);
});

test('the user filter keeps only positive integers', async () => {
  await get(2, '?userIds=2,abc,-3,7');
  const count = logQueries().find((c) => c.sql.includes('COUNT(*)'));
  assert.ok(count.sql.includes('l.user_id IN (?, ?)'));
  assert.deepEqual(count.params, [4, 2, 7]);
});

test('the text search is parameterized and its LIKE wildcards escaped', async () => {
  await get(2, `?q=${encodeURIComponent('100%_')}`);
  const count = logQueries().find((c) => c.sql.includes('COUNT(*)'));
  assert.ok(count.sql.includes("LIKE ? ESCAPE '!'"));
  assert.deepEqual(count.params, [4, '%100!%!_%', '%100!%!_%', '%100!%!_%', '%100!%!_%', '%100!%!_%']);
});

test('every query is scoped to the class of the admin', async () => {
  await get(2, '?q=x&actions=create&userIds=2&limit=5&offset=5');
  for (const call of logQueries()) {
    assert.equal(call.params[0], 4);
    assert.ok(call.sql.includes('l.classe_id = ?'));
  }
});
