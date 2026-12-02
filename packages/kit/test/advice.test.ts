import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MongoClient, type Db } from 'mongodb';
import { analysisJson, captureFiles, formatAnalysis, groupFindings, loadCaptures, observe, type AdviceFinding, type ObserveOptions } from '../src/index.ts';
import { URI } from './helpers.ts';

let client: MongoClient;
let db: Db;

before(async () => {
  client = new MongoClient(URI, { maxPoolSize: 10 });
  await client.connect();
  db = client.db('krepis_advice');
  await db.dropDatabase();
  await db.collection('items').insertMany(Array.from({ length: 2000 }, (_, i) => ({ _id: i as never, n: i, cat: `c${i % 10}` })));
  await db.collection('big').insertMany(Array.from({ length: 20 }, (_, i) => ({ name: `big ${i}`, blob: 'x'.repeat(32 * 1024) })));
  await db.collection('a').insertOne({ k: 'x', ref: 'r1' });
  await db.collection('b').insertMany([{ k: 'y' }, { k: 'r1', ref: 'r2' }]);
  await db.collection('c').insertMany([{ k: 'z' }, { k: 'r2' }]);
});

after(async () => {
  await client.close();
});

/** Advice findings of one unit of work. */
async function advice(fn: () => Promise<unknown>, options: ObserveOptions = { advice: true }, on: MongoClient = client): Promise<AdviceFinding[]> {
  const obs = observe(on, options);
  try {
    await obs.run('test', fn);
    assert.equal(obs.internalErrors, 0);
    return obs.adviceFindings;
  } finally {
    obs.detach();
  }
}

const rules = (fs: AdviceFinding[]) => fs.map((f) => f.rule).sort();

test('A1 KR-P007: single-document writes of one shape in a loop', async () => {
  const found = await advice(async () => {
    for (let i = 0; i < 5; i++) await db.collection('scratch').insertOne({ i });
  });
  assert.deepEqual(rules(found), ['KR-P007']);
  assert.equal(found[0]!.command, 'insert');
  assert.equal(found[0]!.commands, 5);
  assert.equal(found[0]!.execution, 'serial');
  assert.ok((found[0]!.savingMs ?? -1) >= 0);
  assert.match(found[0]!.callSites[0] ?? '', /^test\/advice\.test\.ts:\d+$/);

  const updates = await advice(async () => {
    for (let i = 0; i < 3; i++) await db.collection('items').updateOne({ _id: i as never }, { $set: { seen: true } });
  });
  assert.deepEqual(rules(updates), ['KR-P007']);

  assert.deepEqual(await advice(() => db.collection('scratch').insertMany([{ i: 1 }, { i: 2 }, { i: 3 }, { i: 4 }, { i: 5 }])), []);
  // Two are under minWrites.
  assert.deepEqual(await advice(async () => {
    await db.collection('scratch').insertOne({ i: 1 });
    await db.collection('scratch').insertOne({ i: 2 });
  }), []);
});

test('A1 KR-P008: a one-document read, then a write to that document', async () => {
  const found = await advice(async () => {
    const doc = await db.collection('items').findOne({ cat: 'c5', n: 5 });
    await db.collection('items').updateOne({ _id: doc!._id }, { $set: { n: 5 } });
  });
  assert.deepEqual(rules(found), ['KR-P008']);
  assert.equal(found[0]!.command, 'find');
  assert.equal(found[0]!.others?.[0]?.command, 'update');

  // An update operator alone; a write to another document; a read of several documents.
  assert.deepEqual(await advice(() => db.collection('items').updateOne({ _id: 5 as never }, { $inc: { n: 0 } })), []);
  assert.deepEqual(await advice(async () => {
    await db.collection('items').findOne({ _id: 5 as never });
    await db.collection('items').updateOne({ _id: 6 as never }, { $set: { n: 6 } });
  }), []);
  assert.deepEqual(await advice(async () => {
    await db.collection('items').find({ _id: { $in: [5, 6] as never[] } }).toArray();
    await db.collection('items').updateOne({ _id: 5 as never }, { $set: { n: 5 } });
  }), []);
});

test('A1 KR-P009: independent reads run one after another', async () => {
  const found = await advice(async () => {
    await db.collection('a').findOne({ k: 'x' });
    await db.collection('b').findOne({ k: 'y' });
    await db.collection('c').find({ k: 'z' }).toArray();
  });
  assert.deepEqual(rules(found), ['KR-P009']);
  assert.equal(found[0]!.commands, 3);
  assert.deepEqual(found[0]!.others?.map((o) => o.namespace), ['krepis_advice.b', 'krepis_advice.c']);

  // Together; each selecting on a value the previous one returned; two reads only.
  assert.deepEqual(await advice(() => Promise.all([
    db.collection('a').findOne({ k: 'x' }),
    db.collection('b').findOne({ k: 'y' }),
    db.collection('c').find({ k: 'z' }).toArray(),
  ])), []);
  assert.deepEqual(await advice(async () => {
    const a = await db.collection('a').findOne({ k: 'x' });
    const b = await db.collection('b').findOne({ k: a!.ref });
    await db.collection('c').findOne({ k: b!.ref });
  }), []);
  assert.deepEqual(await advice(async () => {
    await db.collection('a').findOne({ k: 'x' });
    await db.collection('b').findOne({ k: 'y' });
  }), []);
  // A write between reads ends the run.
  assert.deepEqual(await advice(async () => {
    await db.collection('a').findOne({ k: 'x' });
    await db.collection('scratch').insertOne({ i: 0 });
    await db.collection('b').findOne({ k: 'y' });
    await db.collection('c').findOne({ k: 'z' });
  }), []);
});

test('A1 KR-P011: deep skip in a find and in a pipeline', async () => {
  const found = await advice(() => db.collection('items').find({}).sort({ n: 1 }).skip(1500).limit(5).toArray());
  assert.deepEqual(rules(found), ['KR-P011']);
  assert.equal(found[0]!.skip, 1500);
  assert.deepEqual(rules(await advice(() => db.collection('items').aggregate([{ $sort: { n: 1 } }, { $skip: 1500 }, { $limit: 5 }]).toArray())), ['KR-P011']);
  assert.deepEqual(await advice(() => db.collection('items').find({ n: { $gte: 1500 } }).sort({ n: 1 }).limit(5).toArray()), []);
  assert.deepEqual(await advice(() => db.collection('items').find({}).sort({ n: 1 }).skip(10).limit(5).toArray()), []);
});

test('A1 KR-P013: countDocuments({}) of a whole collection', async () => {
  const found = await advice(() => db.collection('items').countDocuments({}));
  assert.deepEqual(rules(found), ['KR-P013']);
  assert.deepEqual(rules(await advice(() => db.collection('items').aggregate([{ $count: 'n' }]).toArray())), ['KR-P013']);
  assert.deepEqual(await advice(() => db.collection('items').estimatedDocumentCount()), []);
  assert.deepEqual(await advice(() => db.collection('items').countDocuments({ cat: 'c1' })), []);
  assert.deepEqual(await advice(() => db.collection('items').countDocuments({}, { limit: 10 })), []);
});

test('A1 KR-P014: large documents read without a projection', async () => {
  const found = await advice(() => db.collection('big').find({}).toArray());
  assert.deepEqual(rules(found), ['KR-P014']);
  assert.equal(found[0]!.returned, 20);
  assert.ok((found[0]!.bytesPerDocument ?? 0) >= 32 * 1024, String(found[0]!.bytesPerDocument));
  // Counted over getMores too.
  const batched = await advice(() => db.collection('big').find({}, { batchSize: 5 }).toArray());
  assert.deepEqual(rules(batched), ['KR-P014']);
  assert.equal(batched[0]!.returned, 20);
  assert.deepEqual(await advice(() => db.collection('big').find({}, { projection: { name: 1 } }).toArray()), []);
  assert.deepEqual(await advice(() => db.collection('items').find({}).limit(50).toArray()), []);

  // Client-wide monitoring has no raw reply to measure.
  const wide = new MongoClient(URI, { maxPoolSize: 2 });
  const obs = observe(wide, { advice: true, gateMonitoring: false });
  try {
    await wide.connect();
    await obs.run('test', () => wide.db('krepis_advice').collection('big').find({}).toArray());
    assert.deepEqual(obs.adviceFindings, []);
  } finally {
    obs.detach();
    await wide.close();
  }
});

test('A1 off by default, on with KREPIS_ADVICE=1', async () => {
  const loop = async () => {
    for (let i = 0; i < 3; i++) await db.collection('scratch').insertOne({ i });
  };
  assert.deepEqual(await advice(loop, {}), []);
  process.env.KREPIS_ADVICE = '1';
  try {
    assert.deepEqual(rules(await advice(loop, {})), ['KR-P007']);
  } finally {
    delete process.env.KREPIS_ADVICE;
  }
});

test('A1 captured advice is grouped and shown by krepis analyze', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krepis-advice-'));
  try {
    const obs = observe(client, { advice: true, capture: { dir } });
    for (let r = 0; r < 2; r++) {
      await obs.run(`job ${r}`, async () => {
        for (let i = 0; i < 4; i++) await db.collection('scratch').insertOne({ i });
      });
    }
    obs.detach();
    const loaded = loadCaptures(captureFiles([dir]));
    assert.equal(loaded.advice.length, 2);
    const text = formatAnalysis(loaded, groupFindings(loaded.findings));
    assert.match(text, /1 piece\(s\) of query advice/);
    assert.match(text, /\[A1\] seen in 2 unit\(s\) of work/);
    assert.match(text, /KR-P007 writes in a loop/);
    assert.match(text, /insertMany/);
    const json = analysisJson(loaded, groupFindings(loaded.findings)) as { summary: { advice: number }; advice: unknown[] };
    assert.equal(json.summary.advice, 1);
    assert.equal(json.advice.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
