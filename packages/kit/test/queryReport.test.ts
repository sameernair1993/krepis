import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MongoClient, type Db } from 'mongodb';
import { captureFiles, loadCaptures, observe, type ObserveOptions, type PlanFinding } from '../src/index.ts';
import { buildQueryReport, formatQueryReportHtml, formatQueryReportMarkdown } from '../src/queryReport.ts';
import { URI } from './helpers.ts';

let client: MongoClient;
let db: Db;
const dirs: string[] = [];

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'krepis-report-'));
  dirs.push(d);
  return d;
}

before(async () => {
  client = new MongoClient(URI, { maxPoolSize: 10 });
  await client.connect();
  db = client.db('krepis_report');
  await db.dropDatabase();
  const docs = Array.from({ length: 5000 }, (_, i) => ({ _id: i as never, plan: i % 2 ? 'pro' : 'free', age: i % 60, at: new Date(1e12 + i) }));
  await db.collection('u').insertMany(docs);
  await db.collection('u').createIndex({ plan: 1, at: -1 });
  await db.collection('v').insertMany(docs);
  await db.collection('v').createIndex({ plan: 1, at: -1 });
  await db.collection('v').createIndex({ plan: 1, age: 1 });
});

after(async () => {
  await client.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const line = (o: unknown) => JSON.stringify(o);

/** A capture written by hand: two shapes, one with getMore time, findings with and without a saving. */
function handCapture(): string {
  const dir = tempDir();
  const nPlusOne = {
    t: 'finding', at: 1, rule: 'KR-P002', severity: 'warn', confidence: 'strong', context: 'GET /orders', namespace: 'app.users',
    fingerprint: 'fpB', shape: '{"filter":{"_id":"oid"}}', queries: 10, distinctKeys: 10, lookupFields: ['_id'], execution: 'serial',
    peakConcurrency: 1, localWallMs: 5, localServerMs: 4, callSites: ['src/orders.ts:12'], autoBatched: undefined,
    parent: { namespace: 'app.orders', fingerprint: 'fpA', shape: '{}', returned: 10, field: 'userId', callSite: 'src/orders.ts:10' },
  };
  const scan = {
    t: 'finding', at: 1, rule: 'KR-P001', severity: 'warn', context: 'GET /orders', namespace: 'app.orders', fingerprint: 'fpA',
    command: 'find', shape: '{"filter":{"status":"string"}}', callSites: [], plan: { stages: ['COLLSCAN'], indexes: [] }, suggestedIndex: { status: 1 },
  };
  const waterfall = {
    t: 'finding', at: 1, rule: 'KR-P009', severity: 'info', context: 'GET /orders', namespace: 'app.orders', command: 'find', fingerprint: 'fpA',
    shape: '{"filter":{"status":"string"}}', callSites: [], commands: 3, ms: 9, savingMs: 4, execution: 'serial', others: [],
  };
  writeFileSync(join(dir, 'krepis-hand-1-0.ndjson'), [
    line({ krepis_capture: 1, krepis: 'test', node: 'v0', pid: 1, startedAt: '2026-01-01T00:00:00.000Z' }),
    line({ t: 'shape', fp: 'fpA', ns: 'app.orders', op: 'find', shape: '{"filter":{"status":"string"}}' }),
    line({ t: 'shape', fp: 'fpB', ns: 'app.users', op: 'find', shape: '{"filter":{"_id":"oid"}}' }),
    line({ t: 'shape', fp: 'fpC', ns: 'app.logs', op: 'insert', shape: '{"n":1}' }),
    // fpA: 2 commands, 6 ms, plus 30 ms of getMores: ranks above fpB despite fewer commands.
    line({ t: 'ctx', at: 1, label: 'GET /orders', ms: 50, cmds: [['fpA', 1, 0, 0, 3, 3, 120, 20], ['fpB', 10, 0, 0, 5, 1, 10, 0]] }),
    line({ t: 'ctx', at: 2, label: '<script>alert(1)</script>', ms: 20, cmds: [['fpA', 1, 0, 0, 3, 3, 80, 10], ['fpC', 1, 0, 0, 1, 1, 0, 0]] }),
    line({ t: 'site', fp: 'fpA', site: 'src/orders.ts:10' }),
    line({ t: 'plan', at: 1, fp: 'fpA', plan: { stages: ['COLLSCAN'], indexes: [] }, qsh: 'ABC123' }),
    line(nPlusOne),
    line(scan),
    line(waterfall),
  ].join('\n') + '\n');
  return dir;
}

test('R1 report: ranks by command plus getMore time, with routes, plan, sites and savings', () => {
  const loaded = loadCaptures(captureFiles([handCapture()]));
  const r = buildQueryReport(loaded);
  assert.deepEqual(r.top.map((s) => s.fingerprint), ['fpA', 'fpB', 'fpC']);
  const [a, b, c] = r.top;
  assert.equal(a!.totalMs, 36);
  assert.equal(a!.moreMs, 30);
  assert.equal(a!.count, 2);
  assert.equal(a!.meanMs, 18);
  assert.equal(a!.returned, 200);
  assert.deepEqual(a!.routes.map((x) => [x.label, x.count, x.ms]), [['GET /orders', 1, 23], ['<script>alert(1)</script>', 1, 13]]);
  assert.equal(a!.plan?.qsh, 'ABC123');
  assert.deepEqual(a!.callSites, ['src/orders.ts:10']);
  assert.equal(r.totalMs, 42);
  assert.ok(Math.abs(a!.share - 36 / 42) < 1e-9);

  // KR-P009 carries its own saving; KR-P001 has none to estimate; KR-P002 is the lookups' time less one lookup.
  assert.deepEqual(a!.improvements.map((i) => [i.rule, i.savingMs]), [['KR-P009', 4], ['KR-P001', undefined]]);
  assert.deepEqual(b!.improvements.map((i) => [i.rule, i.savingMs]), [['KR-P002', 4.5]]);
  assert.deepEqual(b!.callSites, ['src/orders.ts:12']);
  assert.equal(c!.improvements.length, 0);

  const top1 = buildQueryReport(loaded, { top: 1 });
  assert.equal(top1.top.length, 1);
  assert.equal(top1.findingsElsewhere, 1);

  const md = formatQueryReportMarkdown(r);
  assert.match(md, /^# Krepis query report/);
  assert.match(md, /\| 1 \| `find app\.orders \{"status":"string"\}` \| 2 \| 36\.0 ms \| 85\.7% \|/);
  assert.match(md, /Saving: about 4\.0 ms over the captured traffic \(estimate\)/);
  assert.match(md, /Saving: not estimated/);
  assert.match(md, /queryShapeHash `ABC123`/);

  const html = formatQueryReportHtml(r);
  assert.ok(!html.includes('<script>'), 'a captured label is never emitted as markup');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!/<script|src=|href="http/i.test(html), 'no scripts or external assets');
});

test('R1 report: a capture written before moreMs, plan and site lines still loads', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'krepis-old-1-0.ndjson'), [
    line({ krepis_capture: 1, krepis: 'old', node: 'v0', pid: 1, startedAt: '2026-01-01T00:00:00.000Z' }),
    line({ t: 'shape', fp: 'fpA', ns: 'app.orders', op: 'find', shape: '{"filter":{}}' }),
    line({ t: 'ctx', at: 1, label: 'job', ms: 5, cmds: [['fpA', 2, 0, 0, 4, 3, 7]] }),
  ].join('\n') + '\n');
  const r = buildQueryReport(loadCaptures(captureFiles([dir])));
  assert.equal(r.top.length, 1);
  assert.equal(r.top[0]!.totalMs, 4);
  assert.equal(r.top[0]!.moreMs, 0);
  assert.equal(r.top[0]!.plan, undefined);
  assert.deepEqual(r.top[0]!.callSites, []);
  assert.match(formatQueryReportMarkdown(r), /Plan:\*\* not explained/);
});

test('R1 capture: getMore time, plan lines and site lines from a real observer', async () => {
  const dir = tempDir();
  const obs = observe(client, { capture: { dir }, explain: true, hazards: false });
  try {
    await obs.run('pages', async () => {
      await db.collection('u').find({ plan: 'pro' }, { batchSize: 10 }).limit(60).toArray();
      await db.collection('u').findOne({ _id: 3 as never });
    });
    await obs.settled();
    assert.equal(obs.internalErrors, 0);
  } finally {
    obs.detach();
  }
  const loaded = loadCaptures(captureFiles([dir]));
  const pages = [...loaded.shapes].find(([, s]) => s.op === 'find' && s.shape.includes('"plan"'))![0];
  const byId = [...loaded.shapes].find(([, s]) => s.op === 'find' && s.shape.includes('"_id"'))![0];
  const u = loaded.usage.get(pages)!;
  assert.equal(u.count, 1);
  assert.equal(u.returned, 60);
  assert.ok(u.moreMs > 0, 'the getMores are timed into the find that opened the cursor');
  // explain returns a queryShapeHash from MongoDB 8.0; before that the plan line has none.
  const { version } = await db.admin().command({ buildInfo: 1 });
  if (Number(String(version).split('.')[0]) >= 8) assert.match(loaded.planLines.get(pages)?.qsh ?? '', /^[0-9A-F]{64}$/);
  else assert.equal(loaded.planLines.get(pages)?.qsh, undefined);
  assert.deepEqual(loaded.planLines.get(pages)?.plan.indexes, ['plan_1_at_-1']);
  assert.equal(loaded.planLines.get(pages)?.exec, undefined);
  assert.ok(loaded.planLines.has(byId));
  assert.match(loaded.sites.get(pages)?.[0] ?? '', /^test\/queryReport\.test\.ts:\d+$/);
});

async function planFindings(fn: () => Promise<unknown>, options: ObserveOptions = { explain: { executionStats: true }, hazards: false }): Promise<PlanFinding[]> {
  const obs = observe(client, options);
  try {
    await obs.run('test', fn);
    await obs.settled();
    assert.equal(obs.internalErrors, 0);
    return obs.planFindings;
  } finally {
    obs.detach();
  }
}

test('R1 KR-P015: an index scan that examines far more than it returns', async () => {
  const plant = () => db.collection('u').find({ plan: 'pro', age: 31 }).toArray();
  const found = await planFindings(plant);
  assert.deepEqual(found.map((f) => f.rule), ['KR-P015']);
  const f = found[0]!;
  assert.equal(f.severity, 'info');
  assert.deepEqual(f.suggestedIndex, { plan: 1, age: 1 });
  assert.equal(f.selectivity?.examined, 2500);
  assert.equal(f.selectivity?.returned, 83);
  assert.deepEqual(f.plan.indexes, ['plan_1_at_-1']);

  // Controls: the index that narrows it exists; a sort with a limit its index serves; a collection scan (KR-P001's);
  // a write; and the plant without executionStats.
  assert.deepEqual(await planFindings(() => db.collection('v').find({ plan: 'pro', age: 31 }).toArray()), []);
  assert.deepEqual(await planFindings(() => db.collection('u').find({ plan: 'pro' }).sort({ at: -1 }).limit(20).toArray()), []);
  assert.deepEqual((await planFindings(() => db.collection('u').find({ age: 31 }).toArray())).map((x) => x.rule), ['KR-P001']);
  assert.deepEqual(await planFindings(() => db.collection('u').updateMany({ plan: 'pro', age: 31 }, { $set: { seen: true } })), []);
  assert.deepEqual(await planFindings(plant, { explain: true, hazards: false }), []);
});
