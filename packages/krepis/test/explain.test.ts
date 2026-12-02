import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { createDal, schema, t } from '../src/dal/index.ts';
import { URI } from './helpers.ts';

// `.explain()` on DAL reads (ADR-061, U3).
const DB = 'krepis_explain_test';
const client = new MongoClient(URI);
const dal = createDal(client, { dbName: DB });
const Orders = dal.collection('orders', schema({ status: t.string(), n: t.number() }));

before(async () => {
  await client.connect();
  await client.db(DB).dropDatabase();
  await Orders.insertMany(Array.from({ length: 20 }, (_, i) => ({ status: i % 2 ? 'paid' : 'open', n: i })));
});

after(async () => {
  await client.db(DB).dropDatabase();
  await client.close();
});

test('E1 a query without an index: a collection scan, the index to add, in a sentence; with it, the index name', async () => {
  const q = () => Orders.find({ status: 'paid' }).sort({ n: -1 }).limit(5);
  const before = await q().explain();
  assert.equal(before.collectionScan, true);
  assert.equal(before.inMemorySort, true);
  assert.deepEqual(Object.entries(before.suggestedIndex ?? {}), [['status', 1], ['n', -1]]);
  assert.match(before.text, /^Scans the whole collection; an index \{ status: 1, n: -1 \} would serve this filter\. Sorts in memory; the same index/);
  assert.equal((await q().toArray()).length, 5, 'explaining did not consume or change the query');

  await client.db(DB).collection('orders').createIndex({ status: 1, n: -1 });
  const after = await q().explain();
  assert.equal(after.collectionScan, false);
  assert.equal(after.inMemorySort, false);
  assert.equal(after.suggestedIndex, undefined);
  assert.deepEqual(after.indexes, ['status_1_n_-1']);
  assert.match(after.text, /^Uses the index status_1_n_-1\.$/);
  await client.db(DB).collection('orders').dropIndex('status_1_n_-1');
});

test('E2 an aggregation: its leading $match and $sort are explained', async () => {
  const plan = await Orders.aggregate().match({ status: 'open' }).sort({ n: 1 }).explain();
  assert.equal(plan.collectionScan, true);
  assert.deepEqual(Object.entries(plan.suggestedIndex ?? {}), [['status', 1], ['n', 1]]);
});

test('E3 inside a transaction, explain runs outside it and the transaction commits', async () => {
  const plan = await dal.transaction(async () => {
    await Orders.insertOne({ status: 'tx', n: 100 });
    return Orders.find({ status: 'tx' }).limit(1).explain();
  });
  assert.equal(plan.collectionScan, true);
  assert.equal(await Orders.count({ status: 'tx' }), 1);
});
