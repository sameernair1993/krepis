import { contextStorage } from './context.ts';
import { resolveCallSite, type CallSite } from './callsite.ts';
import { findShapedMatch } from './fingerprint.ts';
import { hasIndexableFilter, sortIsBounded, suggestIndex, summarizePlan, type PlanSummary } from '@sameernair/krepis';
import type { PlanLine } from './capture.ts';
import type { IndexKeys, PlanFinding } from './types.ts';

/**
 * Plan evidence (opt-in `observe(client, { explain: true })`, for tests and CI): the first time an observer sees a
 * query shape, it runs `explain` (queryPlanner verbosity, which never executes the command) on a copy of the same
 * command, off the request's path and outside any unit of work. The reply is reduced to stage names and index names;
 * the filter values are held only until the explain is sent.
 *
 * Rules:
 *   KR-P001 collection scan: the winning plan has a COLLSCAN and the filter has a field an index could serve.
 *   KR-P010 in-memory sort: the winning plan has a blocking SORT stage, and the filter does not bound it by `_id`.
 *   KR-P003 $lookup without an index: a localField/foreignField `$lookup` whose foreign collection has no index that
 *           starts with foreignField.
 *   KR-P015 index that narrows little (`executionStats` only): the plan used an index, examined (documents or keys,
 *           whichever is larger) at least MIN_EXAMINED and at least EXAMINED_RATIO times what it returned, and the
 *           index the query's own fields suggest is not one the plan used.
 */

const MIN_EXAMINED = 100;
const EXAMINED_RATIO = 10;

/** Commands `explain` accepts. A multi-statement update or delete is skipped: explain takes one statement. */
const EXPLAINABLE = new Set(['find', 'aggregate', 'count', 'distinct', 'findAndModify', 'update', 'delete']);

/** Fields that tie a command to a session, a transaction or the wire, and that `explain` refuses or ignores. */
const TRANSPORT_FIELDS = [
  'lsid', 'txnNumber', 'startTransaction', 'autocommit', '$clusterTime', '$db', '$readPreference', 'readConcern',
  'writeConcern', 'apiVersion', 'apiStrict', 'apiDeprecationErrors',
];

/** Shapes explained per observer, at most. */
const MAX_SHAPES = 1000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as { _bsontype?: unknown })._bsontype === undefined && !(value instanceof Date) && !(value instanceof RegExp);
}

/** A copy of `command` that can be sent as `{ explain: copy }`, or undefined if this command is not explained. */
export function explainable(commandName: string, command: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!EXPLAINABLE.has(commandName) || typeof command[commandName] !== 'string') return undefined;
  if (commandName === 'update' && (!Array.isArray(command.updates) || command.updates.length !== 1)) return undefined;
  if (commandName === 'delete' && (!Array.isArray(command.deletes) || command.deletes.length !== 1)) return undefined;
  const copy: Record<string, unknown> = { ...command };
  for (const f of TRANSPORT_FIELDS) delete copy[f];
  return copy;
}

/** `$lookup` stages joined on a field: `{ from, localField, foreignField }`. */
export function equalityLookups(commandName: string, command: Record<string, unknown>): Array<{ from: string; foreignField: string }> {
  if (commandName !== 'aggregate' || !Array.isArray(command.pipeline)) return [];
  const out: Array<{ from: string; foreignField: string }> = [];
  for (const stage of command.pipeline as unknown[]) {
    const body = isPlainObject(stage) ? stage.$lookup : undefined;
    if (!isPlainObject(body)) continue;
    if (typeof body.from === 'string' && typeof body.foreignField === 'string' && typeof body.localField === 'string') {
      out.push({ from: body.from, foreignField: body.foreignField });
    }
  }
  return out;
}

export interface ExplainStats {
  /** Shapes explained. */
  explained: number;
  /** Explains or index listings the server refused (counted, never thrown). */
  failed: number;
}

export interface PlanInspectorOptions {
  /** Explain reads that `executionStats` can measure with it (runs them again once) and apply KR-P015. */
  executionStats?: boolean;
  /** Called with each explained shape's summary, for the capture. */
  onPlan?: (line: PlanLine) => void;
}

type Explain = Record<string, unknown> & {
  queryShapeHash?: unknown;
  queryPlanner?: { winningPlan?: unknown };
  executionStats?: ExecutionStats;
  stages?: Array<{ $cursor?: { queryPlanner?: { winningPlan?: unknown }; executionStats?: ExecutionStats } }>;
};
type ExecutionStats = { nReturned?: unknown; totalDocsExamined?: unknown; totalKeysExamined?: unknown };

/** Commands whose `executionStats` count what the application gets back: a `find`, or an `aggregate` shaped like one. */
function measurable(commandName: string, command: Record<string, unknown>): boolean {
  return commandName === 'find' || (commandName === 'aggregate' && findShapedMatch(command.pipeline) !== undefined);
}

function execOf(reply: Explain): PlanLine['exec'] {
  const s = reply.executionStats ?? reply.stages?.[0]?.$cursor?.executionStats;
  if (!s) return undefined;
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  return { returned: n(s.nReturned), docsExamined: n(s.totalDocsExamined), keysExamined: n(s.totalKeysExamined) };
}

/** Key patterns of the index scans in the winning plan (an express `_id` lookup reports its pattern as text: skipped). */
function usedKeyPatterns(reply: Explain): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    if (!isPlainObject(node)) return;
    if (isPlainObject(node.keyPattern)) out.push(node.keyPattern);
    for (const v of Object.values(node)) if (typeof v === 'object') walk(v);
  };
  walk((reply.queryPlanner ?? reply.stages?.[0]?.$cursor?.queryPlanner)?.winningPlan);
  return out;
}

function sameKeys(a: Record<string, unknown>, b: IndexKeys): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && Number(a[k]) === b[k]);
}

interface Client {
  db(name: string): {
    command(cmd: Record<string, unknown>): Promise<unknown>;
    collection(name: string): { listIndexes(): { toArray(): Promise<Array<{ key?: Record<string, unknown> }>> } };
  };
}

/** Runs the explains for one observer, at most one at a time, and reports the findings they support. */
export class PlanInspector {
  readonly stats: ExplainStats = { explained: 0, failed: 0 };
  private readonly seen = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private readonly client: Client;
  private readonly report: (finding: PlanFinding) => void;
  private readonly options: PlanInspectorOptions;

  constructor(client: Client, report: (finding: PlanFinding) => void, options: PlanInspectorOptions = {}) {
    this.client = client;
    this.report = report;
    this.options = options;
  }

  /** Called when a command opens; explains its shape the first time this observer sees it. */
  consider(input: { context: string; database: string; collection: string | undefined; commandName: string; command: Record<string, unknown>; fingerprint: string; shape: string; callSite: CallSite | undefined }): void {
    if (this.seen.has(input.fingerprint) || this.seen.size >= MAX_SHAPES) return;
    const copy = explainable(input.commandName, input.command);
    if (!copy) return;
    this.seen.add(input.fingerprint);
    // Chained so explains run one at a time, after the command that prompted them has been sent.
    this.queue = this.queue
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(() => contextStorage.exit(() => this.inspect(input, copy)));
  }

  /** Resolves once every explain started so far has finished. */
  settled(): Promise<void> {
    return this.queue;
  }

  private async inspect(input: Parameters<PlanInspector['consider']>[0], copy: Record<string, unknown>): Promise<void> {
    const { commandName, command, database } = input;
    const measured = this.options.executionStats === true && measurable(commandName, command);
    let reply: Explain;
    let summary: PlanSummary;
    try {
      reply = await this.client.db(database).command({ explain: copy, verbosity: measured ? 'executionStats' : 'queryPlanner' }) as Explain;
      summary = summarizePlan(reply);
      this.stats.explained++;
    } catch {
      this.stats.failed++;
      return;
    }
    const exec = measured ? execOf(reply) : undefined;
    this.options.onPlan?.({
      fp: input.fingerprint,
      plan: summary,
      ...(typeof reply.queryShapeHash === 'string' ? { qsh: reply.queryShapeHash } : {}),
      ...(exec ? { exec } : {}),
    });
    const base = {
      severity: 'warn' as const,
      context: input.context,
      namespace: `${database}.${input.collection ?? ''}`,
      fingerprint: input.fingerprint,
      command: commandName,
      shape: input.shape,
      callSites: [resolveCallSite(input.callSite)].filter((s): s is string => s !== undefined),
      plan: summary,
    };
    const index = suggestIndex(commandName, command);
    if (summary.stages.includes('COLLSCAN') && hasIndexableFilter(commandName, command) && index) {
      this.report({ ...base, rule: 'KR-P001', suggestedIndex: index });
    }
    if (summary.stages.includes('SORT') && index && !sortIsBounded(commandName, command)) {
      this.report({ ...base, rule: 'KR-P010', suggestedIndex: index });
    }
    if (exec && index && !summary.stages.includes('COLLSCAN')) {
      const examined = Math.max(exec.docsExamined, exec.keysExamined);
      const used = usedKeyPatterns(reply);
      if (used.length > 0 && examined >= MIN_EXAMINED && examined >= EXAMINED_RATIO * Math.max(exec.returned, 1)
        && !used.some((k) => sameKeys(k, index))) {
        this.report({ ...base, rule: 'KR-P015', severity: 'info', suggestedIndex: index, selectivity: { returned: exec.returned, examined } });
      }
    }
    for (const lookup of equalityLookups(commandName, command)) {
      if (lookup.foreignField === '_id') continue;
      let keys: Array<{ key?: Record<string, unknown> }>;
      try {
        keys = await this.client.db(database).collection(lookup.from).listIndexes().toArray();
      } catch {
        this.stats.failed++;
        continue;
      }
      if (keys.some((ix) => Object.keys(ix.key ?? {})[0] === lookup.foreignField)) continue;
      this.report({ ...base, rule: 'KR-P003', suggestedIndex: { [lookup.foreignField]: 1 }, lookup });
    }
  }
}
