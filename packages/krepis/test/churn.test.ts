import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { MongoClient } from 'mongodb';
import { watchConnections } from '../src/connections/index.ts';
import { URI } from './helpers.ts';

// KR-C004 fixtures (ADR-060, Q4–Q5): growth is not churn, replacement is.
const DB = 'krepis_c004';
const M10 = { tier: 'M10' as const };
let admin: MongoClient;

before(async () => {
  admin = new MongoClient(URI);
  await admin.connect();
  await admin.db(DB).dropDatabase();
  await admin.db(DB).collection('c').insertOne({ _id: 1 } as never);
});

after(async () => {
  await admin.db(DB).dropDatabase();
  await admin.close();
});

test('G1 a pool growing to 24 connections, 100 instances against 15/s: no KR-C004', async () => {
  const c = new MongoClient(URI);
  const w = watchConnections(c, { deployment: M10, instances: 100 });
  try {
    await c.connect();
    await Promise.all(Array.from({ length: 24 }, () => c.db(DB).collection('c').findOne({ $where: 'sleep(300) || true' } as never)));
    assert.ok(Object.values(w.stats()).some((t) => t.created >= 20), JSON.stringify(w.stats()));
    assert.deepEqual(w.findings.filter((f) => f.rule === 'KR-C004'), []);
  } finally {
    w.stop();
    await c.close();
  }
});

test('G2 idle replacement, 100 instances against 15/s: KR-C004 with a replacement rate', async () => {
  const c = new MongoClient(URI, { minPoolSize: 1, maxIdleTimeMS: 300 });
  const w = watchConnections(c, { deployment: M10, instances: 100 });
  try {
    await c.connect();
    const end = Date.now() + 4_000;
    while (Date.now() < end && !w.findings.some((f) => f.rule === 'KR-C004')) await sleep(50);
    const f = w.findings.find((x) => x.rule === 'KR-C004');
    assert.ok(f, JSON.stringify(w.stats()));
    assert.ok((f.evidence.replacementsPerSec as number) > 0, JSON.stringify(f.evidence));
    assert.equal(f.evidence.instances, 100);
  } finally {
    w.stop();
    await c.close();
  }
});
