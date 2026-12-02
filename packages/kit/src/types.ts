import type { CallSite } from './callsite.ts';

export interface CommandRecord {
  requestId: number;
  commandName: string;
  database: string;
  collection: string | undefined;
  /** Normalised shape with values replaced by type tokens. Safe to persist. */
  shape: string;
  fingerprint: string;
  /**
   * Lookup keys: the equality conjuncts of the filter, field -> value key. Values are kept in
   * memory for the lifetime of the context only, never persisted or reported.
   */
  point: Map<string, string> | undefined;
  /** The filter also had non-equality conjuncts (`_rperm: { $in }`, `$or`), ignored as lookup keys. */
  pointResidual?: boolean;
  /** Captured stack; formatted only if the command ends up in a finding (`resolveCallSite`). */
  callSite: CallSite | undefined;
  startedAt: number;
  endedAt: number | undefined;
  durationMs: number | undefined;
  /** Summed duration of the `getMore`s that continued this command's cursor. */
  moreMs?: number;
  returned: number | undefined;
  failed: boolean;
  /** Documents returned, held by reference until the context ends, for parent correlation. Read through `docsOf`. */
  docs: unknown[] | undefined;
  /** Retained documents not decoded yet, with how many each batch holds. */
  lazyDocs?: Array<{ count: number; read: () => unknown[] }>;
  cursorId: string | undefined;
  /** An `$in` prefetch sent by auto-batching, not by the application. */
  prefetch?: boolean;
  /** A lookup auto-batching answered locally, without a round trip. */
  served?: boolean;
  /** A `find` without a limit, or an `aggregate` without `$limit`, `$count` or `$sample` (KR-P006). */
  unbounded?: boolean;
  /** `skip` of a `find`, or the largest `$skip` of an `aggregate`, when advice is on (KR-P011). */
  skip?: number;
  /** Bytes of the replies, summed over `getMore`s, when the raw reply was read and advice is on (KR-P014). */
  bytes?: number;
  /**
   * Value keys of every scalar a read selects on, when advice is on (KR-P009). Kept in memory for the lifetime of the
   * context only, like `point`.
   */
  values?: string[];
}

/**
 * How the lookups were tied to the parent result. Repetition alone is never reported as N+1.
 * - strong: every looked-up value is a value of one field of the parent's documents.
 * - derived: every looked-up value is a key built from such a value (`user:3` from 3, `abc` from `_User$abc`).
 */
export type Confidence = 'strong' | 'derived';

/** What both repeat findings measure about one query shape in one unit of work. */
export interface RepeatEvidence {
  context: string;
  namespace: string;
  fingerprint: string;
  shape: string;
  queries: number;
  distinctKeys: number;
  lookupFields: string[];
  execution: 'serial' | 'parallel';
  peakConcurrency: number;
  localWallMs: number;
  localServerMs: number;
  /** Distinct call chains among the sampled repeats (up to three samples per shape per unit). */
  callSites: string[];
  /** Present when auto-batching handled this pattern in this context. */
  autoBatched: { served: number; roundTrips: number } | undefined;
}

/** KR-P002: a lookup per document of an earlier result, with the data link that proves it. */
export interface NPlusOneFinding extends RepeatEvidence {
  rule: 'KR-P002';
  severity: 'warn';
  confidence: Confidence;
  parent: {
    namespace: string;
    fingerprint: string;
    shape: string;
    returned: number | undefined;
    field: string;
    callSite: string | undefined;
  };
}

/**
 * KR-P012: the same point lookup repeated in one unit of work with no earlier result that drives it.
 * Informational, not an N+1 claim: often several code paths reading the same thing.
 */
export interface RepeatedLookupFinding extends RepeatEvidence {
  rule: 'KR-P012';
  severity: 'info';
  /** Absent: there is no parent, which is what makes this a repeated lookup and not an N+1. */
  confidence?: undefined;
  parent?: undefined;
}

export type Finding = NPlusOneFinding | RepeatedLookupFinding;

/** An index key pattern: field → 1 or -1, in index order. */
export type IndexKeys = Record<string, 1 | -1>;

/**
 * KR-P001 collection scan, KR-P010 in-memory sort, KR-P003 `$lookup` without an index: what the server's query planner
 * chose for a query shape (`observe(client, { explain: true })`). Reported once per shape per observer.
 * KR-P015 index that narrows little (info, `explain: { executionStats: true }`): an index scan that examined at least
 * 10 times what it returned.
 */
export interface PlanFinding {
  rule: 'KR-P001' | 'KR-P010' | 'KR-P003' | 'KR-P015';
  severity: 'warn' | 'info';
  /** Unit of work in which the shape was first seen. */
  context: string;
  namespace: string;
  fingerprint: string;
  command: string;
  shape: string;
  callSites: string[];
  /** Stage and index names of the winning plan. */
  plan: { stages: string[]; indexes: string[] };
  /** The index that would serve this query, in equality, sort, range order; for KR-P003, on `lookup.from`. */
  suggestedIndex: IndexKeys;
  /** KR-P003 only: the joined collection and field. */
  lookup?: { from: string; foreignField: string };
  /** KR-P015 only: documents returned, and the larger of documents and index keys examined, in the explain's run. */
  selectivity?: { returned: number; examined: number };
}

/**
 * Hazards seen in observe mode, reported once per query shape (KR-S001 once per call site and field) per observer.
 * Field names and operator names only; never values.
 * - KR-S001 operator injection: a filter field received an operator object that came from request input, or one call
 *   site sent a scalar and an operator object for the same field in otherwise identical queries.
 * - KR-S002 server-side JavaScript: `$where`, `$function`, `$accumulator` or `mapReduce`.
 * - KR-S003 regular expression from input: a pattern contains, unescaped, a string from the request input.
 * - KR-S004 sensitive field returned by a read (info): a string, binary or container under a matching name.
 * - KR-P006 unbounded read: a `find` without a limit, or an `aggregate` without `$limit`, `$count` or `$sample`, that
 *   returned more than the threshold.
 */
export interface HazardFinding {
  rule: 'KR-S001' | 'KR-S002' | 'KR-S003' | 'KR-S004' | 'KR-P006';
  severity: 'warn' | 'info';
  context: string;
  namespace: string;
  command: string;
  fingerprint: string;
  shape: string;
  callSites: string[];
  /** Field paths involved. */
  fields: string[];
  /** Operators involved (`$where`, `$ne`, ...). */
  operators: string[];
  /** KR-P006: documents the read returned. */
  returned?: number;
  /**
   * KR-S001, KR-S003: the request input the operator object or pattern came from (`body`, `query`, `params`,
   * `variables`, or a name given to `observer.input`). Absent when a KR-S001 finding comes from one call site sending
   * both forms.
   */
  input?: string;
}

/** A query shape named in an advice finding besides its own (KR-P008's write, KR-P009's later reads). */
export interface AdviceShape {
  namespace: string;
  command: string;
  fingerprint: string;
  shape: string;
  callSite: string | undefined;
  /** Duration of that command in the unit of work. */
  ms: number;
}

/**
 * Query advice (`observe(client, { advice: true })`), from one unit of work: what could cost fewer round trips,
 * documents or bytes. Counts, sizes and names only; values are compared in memory and never kept.
 * - KR-P007 writes in a loop: single-statement writes of one shape, at least `minWrites` in a unit.
 * - KR-P008 read, then write the same document: a one-document read, then a write to that `_id`.
 * - KR-P009 waterfall: at least 3 serial reads of distinct shapes, none using a value of an earlier one's documents.
 * - KR-P011 deep skip: a `skip` or `$skip` of at least `skipThreshold`.
 * - KR-P013 count of a whole collection: `countDocuments({})`, where `estimatedDocumentCount()` reads metadata.
 * - KR-P014 large documents without a projection: at least `largeDocumentBytes` per document on average.
 */
export interface AdviceFinding {
  rule: 'KR-P007' | 'KR-P008' | 'KR-P009' | 'KR-P011' | 'KR-P013' | 'KR-P014';
  severity: 'info';
  context: string;
  namespace: string;
  command: string;
  fingerprint: string;
  shape: string;
  callSites: string[];
  /** Commands of this shape the finding covers (KR-P007: the writes; otherwise 1). */
  commands: number;
  /** Their total duration. */
  ms: number;
  /** Estimated time saved per unit of work, where it can be estimated from durations (KR-P007, KR-P008, KR-P009). */
  savingMs?: number;
  /** KR-P007, KR-P009: whether the commands overlapped. */
  execution?: 'serial' | 'parallel';
  /** KR-P008: the write; KR-P009: the reads after the first. */
  others?: AdviceShape[];
  /** KR-P011: the skip. */
  skip?: number;
  /** KR-P014: documents returned and average bytes per document. */
  returned?: number;
  bytesPerDocument?: number;
}
