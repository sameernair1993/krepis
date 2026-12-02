import { resolveCallSite } from '../callsite.ts';
import type { WorkContext } from '../context.ts';
import { bsonType, isPlainObject, valueKey } from '../fingerprint.ts';
import { docsOf } from '../reply.ts';
import type { AdviceFinding, AdviceShape, CommandRecord } from '../types.ts';

/**
 * Query advice (ADR-064): what in one unit of work could cost fewer round trips, documents or bytes. Evaluated when
 * the unit ends, from its command records. Values are compared in memory, within the unit, and never kept.
 */

export interface AdviceOptions {
  /** KR-P011: a `skip` or `$skip` of at least this many documents. Default 1,000. */
  skipThreshold: number;
  /** KR-P014: an average of at least this many bytes per document, without a projection. Default 16 KiB. */
  largeDocumentBytes: number;
  /** KR-P007: single-statement writes of one shape in a unit. Default 3. */
  minWrites: number;
}

export const ADVICE_DEFAULTS: AdviceOptions = { skipThreshold: 1000, largeDocumentBytes: 16 * 1024, minWrites: 3 };

const READS = new Set(['find', 'aggregate', 'count', 'distinct']);
const WRITES = new Set(['insert', 'update', 'delete']);
const DOCUMENT_WRITES = new Set(['update', 'delete', 'findAndModify']);
/** Stages of a pipeline that reads documents as a `find` would, without projecting them. */
const UNPROJECTED_STAGES = new Set(['$match', '$sort', '$limit', '$skip']);
/** Separators applications use to build keys from ids (as N+1's derived matching). */
const SEPARATORS = /[:$/|#]/;
/** Nesting read when collecting a document's values (KR-P009). */
const MAX_DEPTH = 6;

const stageName = (stage: unknown): string | undefined => (isPlainObject(stage) ? Object.keys(stage)[0] : undefined);

/** `skip` of a `find`, or the largest `$skip` of a pipeline's top level. */
function skipOf(commandName: string, command: Record<string, unknown>): number | undefined {
  if (commandName === 'find') {
    const n = Number(command.skip ?? 0);
    return n > 0 ? n : undefined;
  }
  if (commandName !== 'aggregate' || !Array.isArray(command.pipeline)) return undefined;
  let max = 0;
  for (const s of command.pipeline) if (stageName(s) === '$skip') max = Math.max(max, Number((s as { $skip: unknown }).$skip) || 0);
  return max > 0 ? max : undefined;
}

/** Value keys of every scalar in a value, booleans and null excepted (they carry no identity). */
function collectValues(value: unknown, out: Set<string>, depth: number): void {
  if (value === null || value === undefined || typeof value === 'boolean' || depth > MAX_DEPTH) return;
  if (Array.isArray(value)) {
    for (const v of value) collectValues(v, out, depth + 1);
    return;
  }
  if (value instanceof RegExp) return;
  if (isPlainObject(value)) {
    for (const v of Object.values(value)) collectValues(v, out, depth + 1);
    return;
  }
  if (typeof value === 'object' && bsonType(value) === 'BSONRegExp') return;
  out.add(valueKey(value));
}

/** What a read selects on: the filter of a `find`, `count` or `distinct`, every value of a pipeline. */
function readValues(commandName: string, command: Record<string, unknown>): string[] {
  const out = new Set<string>();
  if (commandName === 'find') collectValues(command.filter, out, 0);
  else if (commandName === 'aggregate') collectValues(command.pipeline, out, 0);
  else collectValues(command.query, out, 0);
  return [...out];
}

/** Facts advice needs from the command itself, taken when it starts. */
export function adviceAtOpen(record: CommandRecord, commandName: string, command: Record<string, unknown>): void {
  if (!READS.has(commandName)) return;
  record.skip = skipOf(commandName, command);
  record.values = readValues(commandName, command);
}

/** A value key as a plain string (ObjectId hex, number, string), for token matching; else undefined. */
function loose(key: string): string | undefined {
  for (const prefix of ['string:', 'oid:', 'number:']) if (key.startsWith(prefix)) return key.slice(prefix.length);
  return undefined;
}

/** Values of a read's documents, exact and loose (with the tokens of delimited strings). */
interface DocValues { exact: Set<string>; loose: Set<string> }

function docValues(record: CommandRecord): DocValues {
  const exact = new Set<string>();
  for (const doc of docsOf(record) ?? []) collectValues(doc, exact, 0);
  const looseSet = new Set<string>();
  for (const v of exact) {
    const l = loose(v);
    if (l === undefined || l === '') continue;
    looseSet.add(l);
    if (v.startsWith('string:') && SEPARATORS.test(l)) for (const t of l.split(SEPARATORS)) if (t !== '') looseSet.add(t);
  }
  return { exact, loose: looseSet };
}

/** True if any value the read selects on is, or contains as a token, a value of an earlier read's documents. */
function dependsOn(read: CommandRecord, earlier: DocValues[]): boolean {
  for (const v of read.values ?? []) {
    const l = loose(v);
    const tokens = l === undefined ? [] : v.startsWith('string:') && SEPARATORS.test(l) ? [l, ...l.split(SEPARATORS)] : [l];
    for (const d of earlier) {
      if (d.exact.has(v)) return true;
      for (const t of tokens) if (t !== '' && d.loose.has(t)) return true;
    }
  }
  return false;
}

function overlap(records: CommandRecord[]): boolean {
  const sorted = [...records].sort((a, b) => a.startedAt - b.startedAt);
  for (let i = 1; i < sorted.length; i++) if (sorted[i]!.startedAt < (sorted[i - 1]!.endedAt ?? sorted[i - 1]!.startedAt)) return true;
  return false;
}

const msOf = (r: CommandRecord) => r.durationMs ?? 0;
const sites = (rs: CommandRecord[]) => [...new Set(rs.map((r) => resolveCallSite(r.callSite)).filter((s): s is string => s !== undefined))];

function base(ctx: WorkContext, rule: AdviceFinding['rule'], r: CommandRecord, members: CommandRecord[]): AdviceFinding {
  return {
    rule,
    severity: 'info',
    context: ctx.label,
    namespace: `${r.database}.${r.collection ?? ''}`,
    command: r.commandName,
    fingerprint: r.fingerprint,
    shape: r.shape,
    callSites: sites(members),
    commands: members.length,
    ms: members.reduce((s, m) => s + msOf(m), 0),
  };
}

function other(r: CommandRecord): AdviceShape {
  return {
    namespace: `${r.database}.${r.collection ?? ''}`,
    command: r.commandName,
    fingerprint: r.fingerprint,
    shape: r.shape,
    callSite: resolveCallSite(r.callSite),
    ms: msOf(r),
  };
}

/** Facts of a shape, by fingerprint, kept across units (bounded). */
interface ShapeFacts { countsWhole: boolean; unprojected: boolean }
const SHAPE_FACTS = new Map<string, ShapeFacts>();
const MAX_SHAPE_FACTS = 2000;

function factsOf(r: CommandRecord): ShapeFacts {
  let facts = SHAPE_FACTS.get(r.fingerprint);
  if (facts) return facts;
  let shape: unknown;
  try {
    shape = JSON.parse(r.shape);
  } catch {
    shape = undefined;
  }
  facts = isPlainObject(shape)
    ? { countsWhole: r.commandName === 'aggregate' && countsWholeCollection(shape), unprojected: unprojected(r.commandName, shape) }
    : { countsWhole: false, unprojected: false };
  if (SHAPE_FACTS.size >= MAX_SHAPE_FACTS) SHAPE_FACTS.clear();
  SHAPE_FACTS.set(r.fingerprint, facts);
  return facts;
}

/** `countDocuments({})`: an optional empty `$match`, then `$count`, or `$group` on a constant with one `$sum` of a constant. */
function countsWholeCollection(shape: Record<string, unknown>): boolean {
  const stages = Array.isArray(shape.pipeline) ? [...shape.pipeline] : [];
  const first = stages[0] as Record<string, unknown> | undefined;
  if (first && stageName(first) === '$match' && isPlainObject(first.$match) && Object.keys(first.$match).length === 0) stages.shift();
  if (stages.length !== 1) return false;
  const stage = stages[0] as Record<string, unknown>;
  if (stageName(stage) === '$count') return true;
  if (stageName(stage) !== '$group' || !isPlainObject(stage.$group)) return false;
  const { _id: id, ...acc } = stage.$group;
  const constantId = typeof id === 'number' || id === 'null' || (typeof id === 'string' && !id.startsWith('$'));
  const sums = Object.values(acc);
  return constantId && sums.length === 1 && isPlainObject(sums[0]) && (sums[0] as Record<string, unknown>).$sum === 'number';
}

/** No projection: a `find` without one, or a pipeline of only `$match`, `$sort`, `$limit` and `$skip`. */
function unprojected(command: string, shape: Record<string, unknown>): boolean {
  if (command === 'find') return shape.projection === null || (isPlainObject(shape.projection) && Object.keys(shape.projection).length === 0);
  if (command !== 'aggregate' || !Array.isArray(shape.pipeline)) return false;
  return shape.pipeline.every((s) => UNPROJECTED_STAGES.has(stageName(s) ?? ''));
}

export function detectAdvice(ctx: WorkContext, options: Partial<AdviceOptions> = {}): AdviceFinding[] {
  const opts = { ...ADVICE_DEFAULTS, ...options };
  const commands = ctx.commands.filter((c) => !c.failed && !c.served && !c.prefetch).sort((a, b) => a.startedAt - b.startedAt);
  const findings: AdviceFinding[] = [];
  const byFingerprint = (rs: CommandRecord[]) => {
    const m = new Map<string, CommandRecord[]>();
    for (const r of rs) {
      const g = m.get(r.fingerprint);
      if (g) g.push(r);
      else m.set(r.fingerprint, [r]);
    }
    return m;
  };

  // KR-P007: single-statement writes of one shape. The shape's statement count is bucketed: `"n":1` is exactly one.
  const single = commands.filter((c) => WRITES.has(c.commandName) && c.shape.startsWith('{"n":1'));
  for (const group of byFingerprint(single).values()) {
    if (group.length < opts.minWrites) continue;
    const f = base(ctx, 'KR-P007', group[0]!, group);
    f.execution = overlap(group) ? 'parallel' : 'serial';
    f.savingMs = f.ms - Math.max(...group.map(msOf));
    findings.push(f);
  }

  // KR-P008: a one-document read, then a write to that document's _id.
  const writes = commands.filter((c) => DOCUMENT_WRITES.has(c.commandName) && c.point?.has('_id'));
  if (writes.length > 0) {
    const used = new Set<CommandRecord>();
    const ids = new Map<CommandRecord, string | undefined>();
    const idOf = (r: CommandRecord) => {
      if (!ids.has(r)) {
        const doc = docsOf(r)?.[0];
        ids.set(r, isPlainObject(doc) && '_id' in doc ? valueKey(doc._id) : undefined);
      }
      return ids.get(r);
    };
    for (const w of writes) {
      const id = w.point!.get('_id');
      const read = commands
        .filter((r) => (r.commandName === 'find' || r.commandName === 'aggregate') && r.returned === 1 && !used.has(r)
          && r.database === w.database && r.collection === w.collection && r.endedAt !== undefined && r.endedAt <= w.startedAt)
        .reverse()
        .find((r) => idOf(r) === id);
      if (!read) continue;
      used.add(read);
      const f = base(ctx, 'KR-P008', read, [read]);
      f.others = [other(w)];
      f.savingMs = msOf(read);
      findings.push(f);
    }
  }

  // KR-P009: serial reads of distinct shapes, none selecting on a value an earlier one returned. A write or an overlap
  // ends a segment; documents are decoded only in a segment that has 3 distinct shapes.
  const segments: CommandRecord[][] = [];
  let segment: CommandRecord[] = [];
  for (const c of commands) {
    if (!READS.has(c.commandName)) {
      if (c.commandName !== 'getMore' && segment.length > 0) {
        segments.push(segment);
        segment = [];
      }
      continue;
    }
    const last = segment[segment.length - 1];
    if (last && (last.endedAt === undefined || c.startedAt < last.endedAt)) {
      segments.push(segment);
      segment = [];
    }
    segment.push(c);
  }
  if (segment.length > 0) segments.push(segment);
  for (const reads of segments) {
    if (reads.length < 3 || new Set(reads.map((r) => r.fingerprint)).size < 3) continue;
    let run: CommandRecord[] = [];
    let seen: DocValues[] = [];
    const close = () => {
      if (new Set(run.map((r) => r.fingerprint)).size >= 3) {
        const f = base(ctx, 'KR-P009', run[0]!, run);
        f.callSites = sites([run[0]!]);
        f.execution = 'serial';
        f.others = run.slice(1).map(other);
        f.savingMs = f.ms - Math.max(...run.map(msOf));
        findings.push(f);
      }
      run = [];
      seen = [];
    };
    for (const c of reads) {
      if (run.length > 0) {
        while (seen.length < run.length) seen.push(docValues(run[seen.length]!));
        if (dependsOn(c, seen)) close();
      }
      run.push(c);
    }
    close();
  }

  for (const group of byFingerprint(commands.filter((c) => READS.has(c.commandName))).values()) {
    const r = group[0]!;
    // KR-P011
    const skip = Math.max(0, ...group.map((g) => g.skip ?? 0));
    if (skip >= opts.skipThreshold) {
      const f = base(ctx, 'KR-P011', r, group.filter((g) => (g.skip ?? 0) >= opts.skipThreshold));
      f.skip = skip;
      findings.push(f);
    }
    if (r.commandName !== 'find' && r.commandName !== 'aggregate') continue;
    const facts = factsOf(r);
    // KR-P013
    if (facts.countsWhole) findings.push(base(ctx, 'KR-P013', r, group));
    // KR-P014
    if (facts.unprojected) {
      const measured = group.filter((g) => g.bytes !== undefined && (g.returned ?? 0) > 0);
      const returned = measured.reduce((s, g) => s + g.returned!, 0);
      const bytes = measured.reduce((s, g) => s + g.bytes!, 0);
      if (returned > 0 && bytes / returned >= opts.largeDocumentBytes) {
        const f = base(ctx, 'KR-P014', r, measured);
        f.returned = returned;
        f.bytesPerDocument = Math.round(bytes / returned);
        findings.push(f);
      }
    }
  }
  return findings;
}
