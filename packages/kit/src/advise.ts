/**
 * `krepis advise` (ADR-066): rules from a database's indexes and a sample of its documents. Read-only: it lists
 * indexes, counts, reads `$indexStats` and `$sample`s documents, and never writes. Sampled values are read in memory for
 * their types, array lengths and key presence; the report holds field paths, type names and counts, never a value.
 */
import type { Db } from 'mongodb';
import type { LoadedCaptures, Shape } from './analyze.ts';

export interface AdviseOptions {
  /** Documents sampled per collection (default 1,000). */
  sample?: number;
  /** KR-M004: the array length reported (default 1,000). */
  arrayThreshold?: number;
  /** Captures: the "used by" counts, and KR-M004's update shapes. */
  captures?: LoadedCaptures;
}

export type ModelRule = 'KR-M001' | 'KR-M002' | 'KR-M003' | 'KR-M004';

export interface ModelFinding {
  rule: ModelRule;
  severity: 'info' | 'warn';
  namespace: string;
  /** The index (KR-M001 to KR-M003) or the array path (KR-M004). */
  subject: string;
  message: string;
  fix: string;
  evidence: Record<string, unknown>;
}

export interface IndexUsage {
  namespace: string;
  index: string;
  key: Record<string, unknown>;
  /** Accesses `$indexStats` counted since `since` (server start or index build), on the node read. */
  ops: number;
  since: Date | undefined;
  /** Captured shapes whose plan used the index. */
  usedBy: number;
}

export interface ModelReport {
  database: string;
  collections: number;
  documents: number;
  indexes: number;
  mostIndexes: { collection: string; count: number } | undefined;
  sample: number;
  findings: ModelFinding[];
  /** Non-`_id` indexes, least used first. Collections whose `$indexStats` was refused are absent (see `skipped`). */
  usage: IndexUsage[];
  skipped: Array<{ namespace: string; what: string; reason: string }>;
}

interface IndexDoc {
  name: string;
  key: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  hidden?: boolean;
  partialFilterExpression?: unknown;
  expireAfterSeconds?: number;
  collation?: unknown;
}

export const MODEL_RULES: Record<ModelRule, { name: string; severity: 'info' | 'warn' }> = {
  'KR-M001': { name: 'Redundant index', severity: 'info' },
  'KR-M002': { name: 'TTL index on a non-date field', severity: 'warn' },
  'KR-M003': { name: 'Unique index with a missing key', severity: 'warn' },
  'KR-M004': { name: 'Large array', severity: 'info' },
};

const isLeaf = (v: unknown): boolean => v === null || typeof v !== 'object' || v instanceof Date || '_bsontype' in v;

const typeName = (v: unknown): string => v === null ? 'null' : Array.isArray(v) ? 'array' : v instanceof Date ? 'date'
  : isLeaf(v) && typeof v === 'object' ? String((v as { _bsontype: unknown })._bsontype).toLowerCase() : typeof v;

/** The values at a dotted path, through arrays as the server's indexes see them. A final array is one value. */
function valuesAt(value: unknown, parts: string[], i = 0): unknown[] {
  if (i === parts.length) return value === undefined ? [] : [value];
  if (Array.isArray(value)) return value.flatMap((v) => valuesAt(v, parts, i));
  if (isLeaf(value)) return [];
  return valuesAt((value as Record<string, unknown>)[parts[i]!], parts, i + 1);
}

/** Per array path in one document (dot notation, no positions), its longest array. Walks 1,000 elements of each. */
function arrayLengths(value: unknown, path: string, depth: number, out: Map<string, number>): void {
  if (depth > 20) return;
  if (Array.isArray(value)) {
    out.set(path, Math.max(out.get(path) ?? 0, value.length));
    for (const v of value.slice(0, 1000)) arrayLengths(v, path, depth + 1, out);
    return;
  }
  if (isLeaf(value)) return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) arrayLengths(v, path ? `${path}.${k}` : k, depth + 1, out);
}

const isTtl = (ix: IndexDoc) => ix.expireAfterSeconds !== undefined;
const directional = (ix: IndexDoc) => Object.values(ix.key).every((d) => d === 1 || d === -1);
const fmtKey = (key: Record<string, unknown>) => `{ ${Object.entries(key).map(([f, d]) => `${f}: ${JSON.stringify(d)}`).join(', ')} }`;
const shell = (coll: string) => `db.getCollection(${JSON.stringify(coll)})`;

/** `a`'s key is a prefix of `b`'s, in the same directions or all reversed. */
function prefixOf(a: IndexDoc, b: IndexDoc): boolean {
  const ak = Object.entries(a.key);
  const bk = Object.entries(b.key);
  if (bk.length < ak.length) return false;
  return ak.every(([f, d], i) => bk[i]![0] === f && bk[i]![1] === d) || ak.every(([f, d], i) => bk[i]![0] === f && bk[i]![1] === -(d as number));
}

/** Array paths a captured update shape `$push`es or `$addToSet`s to, and whether a `$push` has `$slice`. */
function pushedPaths(shape: Shape): Array<{ path: string; sliced: boolean }> {
  let updates: unknown[] = [];
  try {
    const parsed = JSON.parse(shape.shape) as { statements?: string[]; update?: unknown };
    if (shape.op === 'update') updates = (parsed.statements ?? []).map((s) => (JSON.parse(s) as { u?: unknown }).u);
    else if (shape.op === 'findAndModify') updates = [parsed.update];
  } catch {
    return [];
  }
  const out: Array<{ path: string; sliced: boolean }> = [];
  for (const u of updates) {
    if (isLeaf(u) || Array.isArray(u)) continue;
    for (const op of ['$push', '$addToSet']) {
      const fields = (u as Record<string, unknown>)[op];
      if (isLeaf(fields)) continue;
      for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
        const path = k.split('.').filter((s) => !/^(\$(\[[^\]]*\])?|\d+)$/.test(s)).join('.');
        out.push({ path, sliced: op === '$push' && !isLeaf(v) && '$slice' in (v as object) });
      }
    }
  }
  return out;
}

const reason = (e: unknown) => String((e as { codeName?: string }).codeName ?? (e as Error).message ?? e);

export async function adviseDatabase(db: Db, options: AdviseOptions = {}): Promise<ModelReport> {
  const sample = options.sample ?? 1000;
  const threshold = options.arrayThreshold ?? 1000;
  const report: ModelReport = {
    database: db.databaseName, collections: 0, documents: 0, indexes: 0, mostIndexes: undefined, sample, findings: [], usage: [], skipped: [],
  };
  // Captured shapes per namespace, and the shapes whose plan used each index.
  const shapes = [...(options.captures?.shapes ?? new Map<string, Shape>())];
  const usedBy = new Map<string, number>();
  for (const [fp, p] of options.captures?.planLines ?? []) {
    const ns = options.captures!.shapes.get(fp)?.ns;
    if (ns) for (const ix of new Set(p.plan.indexes)) usedBy.set(`${ns} ${ix}`, (usedBy.get(`${ns} ${ix}`) ?? 0) + 1);
  }

  const step = async <T>(namespace: string, what: string, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run();
    } catch (e) {
      report.skipped.push({ namespace, what, reason: reason(e) });
    }
  };
  const infos = await step(db.databaseName, 'listCollections', () => db.listCollections({}, { nameOnly: false }).toArray());
  for (const info of (infos ?? []).sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    const name = String(info.name);
    if (name.startsWith('system.')) continue;
    const ns = `${db.databaseName}.${name}`;
    if (info.type !== 'collection') {
      report.skipped.push({ namespace: ns, what: 'collection', reason: info.type === 'timeseries' ? 'time-series' : String(info.type) });
      continue;
    }
    const coll = db.collection(name);
    report.collections++;
    report.documents += (await step(ns, 'count', () => coll.estimatedDocumentCount())) ?? 0;
    const indexes = ((await step(ns, 'listIndexes', () => coll.listIndexes().toArray())) ?? []) as IndexDoc[];
    report.indexes += indexes.length;
    if (indexes.length > (report.mostIndexes?.count ?? 0)) report.mostIndexes = { collection: name, count: indexes.length };
    const stats = await step(ns, '$indexStats', () => coll.aggregate([{ $indexStats: {} }]).toArray());
    for (const s of stats ?? []) {
      if (s.name === '_id_') continue;
      report.usage.push({ namespace: ns, index: s.name, key: s.key, ops: Number(s.accesses?.ops ?? 0), since: s.accesses?.since, usedBy: usedBy.get(`${ns} ${s.name}`) ?? 0 });
    }
    const docs = (await step(ns, '$sample', () => coll.aggregate([{ $sample: { size: sample } }]).toArray())) ?? [];
    const add = (rule: ModelRule, subject: string, message: string, fix: string, evidence: Record<string, unknown>) =>
      report.findings.push({ rule, severity: MODEL_RULES[rule].severity, namespace: ns, subject, message, fix, evidence });

    // KR-M001: a plain index whose key is a prefix of another plain index's, which serves every query it serves.
    // Neither side may be unique, sparse, partial, hidden or `_id_`; the redundant side may not be TTL either.
    const plain = (ix: IndexDoc) => ix.name !== '_id_' && directional(ix) && !ix.unique && !ix.sparse && !ix.hidden && !ix.partialFilterExpression;
    for (const a of indexes) {
      if (!plain(a) || isTtl(a)) continue;
      const b = indexes.find((b) => b !== a && plain(b) && JSON.stringify(b.collation) === JSON.stringify(a.collation) && prefixOf(a, b)
        // Identical keys: report the later name only.
        && !(Object.keys(b.key).length === Object.keys(a.key).length && !isTtl(b) && a.name < b.name));
      if (!b) continue;
      const used = usedBy.get(`${ns} ${a.name}`) ?? 0;
      add('KR-M001', a.name,
        `${a.name} ${fmtKey(a.key)} is a prefix of ${b.name} ${fmtKey(b.key)}, which serves every query it serves.`
          + (options.captures ? ` ${used} captured shape${used === 1 ? '' : 's'} used it.` : ''),
        `Remove it from the schema. To check first: ${shell(name)}.hideIndex(${JSON.stringify(a.name)}), watch, then ${shell(name)}.dropIndex(${JSON.stringify(a.name)}).`,
        { index: a.name, key: a.key, coveredBy: b.name, coveredByKey: b.key, ...(options.captures ? { usedBy: used } : {}) });
    }
    if (docs.length === 0) continue;

    // KR-M002: a TTL index whose field holds something other than a date (or an array with one): never expires.
    for (const ix of indexes) {
      if (!isTtl(ix)) continue;
      const field = Object.keys(ix.key)[0]!;
      const types = new Set<string>();
      let n = 0;
      for (const d of docs) {
        const values = valuesAt(d, field.split('.')).filter((v) => v !== null);
        if (values.length === 0 || values.some((v) => v instanceof Date || (Array.isArray(v) && v.some((x) => x instanceof Date)))) continue;
        n++;
        for (const v of values) types.add(typeName(v));
      }
      if (n > 0) {
        add('KR-M002', ix.name,
          `TTL index ${ix.name} on ${field}: ${n} of ${docs.length} sampled documents hold ${[...types].join(', ')} there, not a date, and never expire.`,
          `Store a date in ${field}.`, { index: ix.name, field, documents: n, sampled: docs.length, types: [...types] });
      }
    }

    // KR-M003: a unique index, not partial or sparse, where a document has none of its key's fields.
    for (const ix of indexes) {
      if (!ix.unique || ix.sparse || ix.partialFilterExpression || ix.name === '_id_') continue;
      const fields = Object.keys(ix.key);
      const n = docs.filter((d) => fields.every((f) => valuesAt(d, f.split('.')).length === 0)).length;
      if (n > 0) {
        add('KR-M003', ix.name,
          `Unique index ${ix.name} ${fmtKey(ix.key)}: ${n} of ${docs.length} sampled documents have none of its fields; the next such insert fails with a duplicate key error.`,
          `Make the index partial ({ partialFilterExpression: { ${fields[0]}: { $exists: true } } }), or make the field required.`,
          { index: ix.name, key: ix.key, documents: n, sampled: docs.length });
      }
    }

    // KR-M004: an array of at least `threshold` elements, with the captured updates that grow it without `$slice`.
    const large = new Map<string, { max: number; documents: number }>();
    for (const d of docs) {
      const lengths = new Map<string, number>();
      arrayLengths(d, '', 0, lengths);
      for (const [path, len] of lengths) {
        if (len < threshold) continue;
        const e = large.get(path) ?? { max: 0, documents: 0 };
        large.set(path, { max: Math.max(e.max, len), documents: e.documents + 1 });
      }
    }
    for (const [path, { max, documents }] of large) {
      const unbounded = shapes.filter(([, s]) => s.ns === ns && pushedPaths(s).some((p) => p.path === path && !p.sliced)).length;
      add('KR-M004', path,
        `${path}: arrays of up to ${max} elements in ${documents} of ${docs.length} sampled documents.`
          + (options.captures ? ` ${unbounded} captured update shape${unbounded === 1 ? '' : 's'} $push or $addToSet to it without $slice.` : ''),
        'Bound it with $push: { $each, $slice }, or move its elements to their own collection.',
        { path, maxLength: max, documents, sampled: docs.length, ...(options.captures ? { unboundedUpdates: unbounded } : {}) });
    }
  }
  report.usage.sort((a, b) => a.ops - b.ops || a.usedBy - b.usedBy || a.namespace.localeCompare(b.namespace) || a.index.localeCompare(b.index));
  return report;
}

export function formatModelReports(reports: readonly ModelReport[]): string {
  const lines: string[] = [];
  const n = (x: number) => x.toLocaleString('en-US');
  for (const r of reports) {
    lines.push(`${r.database}: ${n(r.collections)} collections, ${n(r.documents)} documents, ${n(r.indexes)} indexes`
      + (r.mostIndexes ? `; most on one collection: ${r.mostIndexes.collection} (${r.mostIndexes.count})` : '') + `. Sampled up to ${n(r.sample)} documents per collection.`);
    if (r.findings.length === 0) lines.push('  No findings.');
    for (const rule of Object.keys(MODEL_RULES) as ModelRule[]) {
      const fs = r.findings.filter((f) => f.rule === rule);
      if (fs.length === 0) continue;
      lines.push('', `  ${rule} ${MODEL_RULES[rule].name} (${fs.length}, ${MODEL_RULES[rule].severity})`);
      for (const f of fs) lines.push(`    ${f.namespace}  ${f.message}`, `      fix: ${f.fix}`);
    }
    if (r.usage.length > 0) {
      lines.push('', '  Index use, least used first ($indexStats: since the server started or the index was built, this node only).',
        '    accesses  since       used by  index');
      for (const u of r.usage) {
        lines.push(`    ${String(u.ops).padStart(8)}  ${(u.since ? new Date(u.since).toISOString().slice(0, 10) : '-').padEnd(10)}  ${String(u.usedBy).padStart(7)}  ${u.namespace} ${u.index}`);
      }
    }
    if (r.skipped.length > 0) {
      lines.push('', '  Skipped:');
      for (const s of r.skipped) lines.push(`    ${s.namespace} ${s.what}: ${s.reason}`);
      if (r.skipped.some((s) => s.what === '$indexStats')) lines.push('    Index use needs the indexStats action (the built-in read role lacks it; clusterMonitor has it).');
    }
    lines.push('');
  }
  lines.push('Read-only: krepis advise never creates or drops an index. "used by": captured shapes whose plan used the index.');
  return lines.join('\n');
}
