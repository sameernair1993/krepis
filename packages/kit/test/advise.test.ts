import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Binary, MongoClient, type Db } from 'mongodb';
import { adviseDatabase, captureFiles, formatModelReports, loadCaptures, observe, type ModelFinding, type ModelReport } from '../src/index.ts';
import { URI } from './helpers.ts';

// ADR-066: `krepis advise` rules from the database's indexes and a sample of its documents.
const DB = 'krepis_advise';
const VALUES_DB = 'krepis_advise_values';
const PKG = new URL('..', import.meta.url).pathname;
const AUTH_URI = process.env.KREPIS_AUTH_URI ?? 'mongodb://root:rootpw@127.0.0.1:27019/?authSource=admin';
const MARKER = 'MARKER-7f3a91';

let client: MongoClient;
let db: Db;
const tmp = mkdtempSync(join(tmpdir(), 'krepis-advise-'));

const day = 86_400_000;
const docs = (n: number, f: (i: number) => Record<string, unknown>) => Array.from({ length: n }, (_, i) => f(i));

/** Builds every plant and control in `target`. Each sits in its own collection, so a finding names its case. */
async function build(target: Db): Promise<void> {
  await target.dropDatabase();
  const make = async (name: string, rows: Record<string, unknown>[], indexes: Array<[Record<string, unknown>, Record<string, unknown>?]>) => {
    const c = target.collection(name);
    if (rows.length > 0) await c.insertMany(rows);
    else await target.createCollection(name);
    for (const [key, opts] of indexes) await c.createIndex(key as never, opts ?? {});
  };
  const ab = docs(5, (i) => ({ a: i, b: i, body: `t${i}` }));
  // KR-M001 plants.
  await make('m001_plain', ab, [[{ a: 1 }], [{ a: 1, b: 1 }]]);
  await make('m001_reversed', ab, [[{ a: 1 }], [{ a: -1, b: 1 }]]);
  // KR-M001 controls.
  await make('c_unique_prefix', ab, [[{ a: 1 }, { unique: true }], [{ a: 1, b: 1 }]]);
  await make('c_unique_cover', ab, [[{ a: 1 }], [{ a: 1, b: 1 }, { unique: true }]]);
  await make('c_partial_prefix', ab, [[{ a: 1 }, { partialFilterExpression: { a: { $gt: 1 } } }], [{ a: 1, b: 1 }]]);
  await make('c_sparse_cover', ab, [[{ a: 1 }], [{ a: 1, b: 1 }, { sparse: true }]]);
  await make('c_collation', ab, [[{ a: 1 }, { collation: { locale: 'en', strength: 2 } }], [{ a: 1, b: 1 }]]);
  await make('c_text_cover', ab, [[{ a: 1 }], [{ a: 1, body: 'text' }]]);
  await make('c_other_order', ab, [[{ a: 1 }], [{ b: 1, a: 1 }]]);
  await make('c_hidden_cover', ab, [[{ a: 1 }], [{ a: 1, b: 1 }, { hidden: true }]]);
  await make('c_mixed_directions', ab, [[{ a: 1, b: 1 }], [{ a: 1, b: -1, c: 1 }]]);
  await make('c_ttl_prefix', docs(3, () => ({ at: new Date(Date.now() + day) })), [[{ at: 1 }, { expireAfterSeconds: 3600 }], [{ at: 1, b: 1 }]]);
  // KR-M002: a plant on strings; controls on dates, arrays of dates and a missing field.
  await make('m002_string', docs(3, (i) => ({ at: `2026-12-0${i + 1}` })), [[{ at: 1 }, { expireAfterSeconds: 3600 }]]);
  await make('c_ttl_date', docs(3, () => ({ at: new Date(Date.now() + day) })), [[{ at: 1 }, { expireAfterSeconds: 3600 }]]);
  await make('c_ttl_dates', docs(3, () => ({ at: [new Date(Date.now() + day), new Date(Date.now() + 2 * day)] })), [[{ at: 1 }, { expireAfterSeconds: 3600 }]]);
  await make('c_ttl_missing', docs(3, (i) => ({ n: i })), [[{ at: 1 }, { expireAfterSeconds: 3600 }]]);
  // KR-M003: a plant with one document lacking the key; controls partial, sparse, and compound with one field present.
  const people = [{ email: 'a@x' }, { email: 'b@x' }, { name: 'no email' }];
  await make('m003_missing', people, [[{ email: 1 }, { unique: true }]]);
  await make('c_unique_partial', people, [[{ email: 1 }, { unique: true, partialFilterExpression: { email: { $exists: true } } }]]);
  await make('c_unique_sparse', people, [[{ email: 1 }, { unique: true, sparse: true }]]);
  await make('c_unique_compound', [{ email: 'a@x' }, { email: 'b@x', org: 1 }], [[{ email: 1, org: 1 }, { unique: true }]]);
  // KR-M004: 1,000 elements is reported; 999 is not.
  await make('m004_big', [{ _id: 1, items: docs(1000, (i) => ({ i })) }], []);
  await make('c_arr_999', [{ _id: 1, items: docs(999, (i) => ({ i })) }], []);
}

before(async () => {
  client = new MongoClient(URI);
  await client.connect();
  db = client.db(DB);
  await build(db);
});

after(async () => {
  await client.db(DB).dropDatabase();
  await client.db(VALUES_DB).dropDatabase();
  await client.close();
  rmSync(tmp, { recursive: true, force: true });
});

const byCollection = (fs: ModelFinding[]) => fs.map((f) => `${f.rule} ${f.namespace.slice(DB.length + 1)} ${f.subject}`).sort();

test('A1 each plant fires once and no control fires', async () => {
  const r = await adviseDatabase(db);
  assert.deepEqual(byCollection(r.findings), [
    'KR-M001 m001_plain a_1',
    'KR-M001 m001_reversed a_1',
    'KR-M002 m002_string at_1',
    'KR-M003 m003_missing email_1',
    'KR-M004 m004_big items',
  ]);
  const m001 = r.findings.find((f) => f.namespace.endsWith('m001_plain'))!;
  assert.equal(m001.evidence.coveredBy, 'a_1_b_1');
  assert.match(m001.fix, /hideIndex\("a_1"\).*dropIndex\("a_1"\)/);
  assert.equal(r.findings.find((f) => f.rule === 'KR-M002')!.evidence.documents, 3);
  assert.deepEqual(r.findings.find((f) => f.rule === 'KR-M002')!.evidence.types, ['string']);
  assert.equal(r.findings.find((f) => f.rule === 'KR-M003')!.evidence.documents, 1);
  assert.equal(r.findings.find((f) => f.rule === 'KR-M004')!.evidence.maxLength, 1000);
  assert.equal(r.collections, 22);
  assert.deepEqual(r.skipped, []);
  // Usage: every non-_id index, least used first, none read yet.
  assert.ok(r.usage.length > 30);
  assert.ok(r.usage.every((u) => u.index !== '_id_' && u.usedBy === 0));
});

test('A1 KR-M004 counts a smaller threshold and the sample size', async () => {
  const r = await adviseDatabase(db, { arrayThreshold: 999, sample: 1 });
  assert.deepEqual(byCollection(r.findings.filter((f) => f.rule === 'KR-M004')), ['KR-M004 c_arr_999 items', 'KR-M004 m004_big items']);
  assert.equal(r.sample, 1);
});

test('A1 captures: the shapes that used an index, and the updates that grow an array without $slice', async () => {
  const dir = join(tmp, 'captures');
  const obs = observe(client, { capture: { dir }, explain: true, hazards: false });
  try {
    await obs.run('advise', async () => {
      await db.collection('m001_plain').find({ a: 3 }).hint('a_1').toArray();
      // No document matches, so the data stays as built; the shapes are captured all the same.
      await db.collection('m004_big').updateOne({ _id: 0 as never }, { $push: { items: { i: 1 } } as never });
      await db.collection('m004_big').updateOne({ _id: 0 as never }, { $push: { items: { $each: [{ i: 1 }], $slice: -1000 } } as never });
      await db.collection('m004_big').updateOne({ _id: 0 as never }, { $addToSet: { 'items.$[].tags': 'x' } as never });
    });
    await obs.settled();
  } finally {
    obs.detach();
  }
  const r = await adviseDatabase(db, { captures: loadCaptures(captureFiles([dir])) });
  const m001 = r.findings.find((f) => f.namespace.endsWith('m001_plain'))!;
  assert.equal(m001.evidence.usedBy, 1);
  assert.match(m001.message, /is a prefix of a_1_b_1 .* 1 captured shape used it\./);
  assert.equal(r.usage.find((u) => u.namespace.endsWith('m001_plain') && u.index === 'a_1')!.usedBy, 1);
  assert.ok(r.usage.find((u) => u.namespace.endsWith('m001_plain') && u.index === 'a_1')!.ops >= 1, '$indexStats counted the hinted find');
  assert.equal(r.findings.find((f) => f.rule === 'KR-M004')!.evidence.unboundedUpdates, 1);
});

async function snapshot(target: Db) {
  const out: Record<string, unknown> = {};
  for (const c of await target.listCollections().toArray()) {
    const coll = target.collection(c.name);
    out[c.name] = { info: c, indexes: await coll.listIndexes().toArray(), docs: await coll.find().sort({ _id: 1 }).toArray() };
  }
  return JSON.stringify(out);
}

test('A1 read-only: collections, indexes and documents are unchanged', async () => {
  const before = await snapshot(db);
  await adviseDatabase(db);
  assert.equal(await snapshot(db), before);
});

test('A1 no values: a marker in every kind of field appears in neither the text nor the JSON', async () => {
  const v = client.db(VALUES_DB);
  await v.dropDatabase();
  const c = v.collection('secrets');
  await c.insertOne({
    at: MARKER, s: MARKER, nested: { deep: MARKER }, list: [MARKER], bin: new Binary(Buffer.from(MARKER)), re: new RegExp(MARKER),
    big: Array.from({ length: 1000 }, () => MARKER),
  });
  await c.createIndex({ at: 1 }, { expireAfterSeconds: 60 });
  await c.createIndex({ email: 1 }, { unique: true });
  await c.createIndex({ s: 1 });
  await c.createIndex({ s: 1, nested: 1 });
  const r = await adviseDatabase(v);
  assert.deepEqual(r.findings.map((f) => f.rule).sort(), ['KR-M001', 'KR-M002', 'KR-M003', 'KR-M004']);
  assert.ok(!formatModelReports([r]).includes(MARKER));
  assert.ok(!JSON.stringify(r).includes(MARKER));
});

const cli = (env: Record<string, string | undefined>, ...args: string[]) =>
  spawnSync(process.execPath, ['--conditions=krepis-source', join(PKG, 'src/cli.ts'), 'advise', ...args], { encoding: 'utf8', cwd: tmp, env: { ...process.env, KREPIS_URI: undefined, ...env } });

test('A1 CLI: --db, --json, text output, and usage errors', () => {
  const json = cli({ KREPIS_URI: URI }, '--db', DB, '--json');
  assert.equal(json.status, 0, json.stderr);
  const reports = JSON.parse(json.stdout) as ModelReport[];
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.database, DB);
  assert.equal(reports[0]!.findings.length, 5);
  const text = cli({}, '--uri', URI, `--db=${DB}`);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /KR-M001 Redundant index \(2, info\)/);
  assert.match(text.stdout, /never creates or drops an index/);
  assert.equal(cli({}, '--db', DB).status, 2);
  assert.equal(cli({ KREPIS_URI: URI }, '--sample', '0').status, 2);
  assert.equal(cli({ KREPIS_URI: URI }, '--nope').status, 2);
});

test('A6 a read-only user gets the same findings', async (t) => {
  const admin = new MongoClient(AUTH_URI, { serverSelectionTimeoutMS: 2000 });
  try {
    await admin.connect();
  } catch {
    await admin.close();
    return t.skip('no auth-enabled server at KREPIS_AUTH_URI');
  }
  const user = { user: 'krepis_advise_reader', pwd: 'reader-pw-1' };
  try {
    const target = admin.db(DB);
    await build(target);
    await target.command({ dropUser: user.user }).catch(() => undefined);
    await target.command({ createUser: user.user, pwd: user.pwd, roles: [{ role: 'read', db: DB }] });
    const asRoot = await adviseDatabase(target);
    const host = AUTH_URI.replace(/^mongodb:\/\/[^@]*@/, '').replace(/\/.*$/, '');
    const reader = new MongoClient(`mongodb://${user.user}:${user.pwd}@${host}/${DB}?authSource=${DB}`);
    try {
      const asReader = await adviseDatabase(reader.db(DB));
      assert.deepEqual(byCollection(asReader.findings), byCollection(asRoot.findings));
      // Whatever `read` does not grant is skipped with the server's reason, not a failure.
      for (const s of asReader.skipped) assert.ok(s.reason.length > 0);
      const denied = spawnSync(process.execPath, ['--conditions=krepis-source', join(PKG, 'src/cli.ts'), 'advise', '--json'], {
        encoding: 'utf8', cwd: tmp, env: { ...process.env, KREPIS_URI: `mongodb://${user.user}:${user.pwd}@${host}/${DB}?authSource=${DB}` },
      });
      assert.equal(denied.status, 0, denied.stderr);
      assert.ok(!denied.stdout.includes(user.pwd) && !denied.stderr.includes(user.pwd));
    } finally {
      await reader.close();
    }
  } finally {
    await admin.db(DB).command({ dropUser: user.user }).catch(() => undefined);
    await admin.db(DB).dropDatabase();
    await admin.close();
  }
});
