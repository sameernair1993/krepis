/**
 * Plan evidence shared by the data layer's `.explain()` and the kit's `observe(client, { explain: true })`: the winning
 * plan reduced to stage and index names, and the index that would serve a command, in equality, sort, range order.
 */

/** An index key pattern: field → 1 or -1, in index order. */
export type IndexKeys = Record<string, 1 | -1>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as { _bsontype?: unknown })._bsontype === undefined && !(value instanceof Date) && !(value instanceof RegExp);
}

/** The filter and sort a command's plan serves. */
function filterAndSort(commandName: string, command: Record<string, unknown>): { filter: unknown; sort: unknown } {
  switch (commandName) {
    case 'find':
      return { filter: command.filter, sort: command.sort };
    case 'count':
    case 'distinct':
      return { filter: command.query, sort: undefined };
    case 'findAndModify':
      return { filter: command.query, sort: command.sort };
    case 'update':
    case 'delete': {
      const statements = (command.updates ?? command.deletes) as Array<{ q?: unknown }>;
      return { filter: statements[0]?.q, sort: undefined };
    }
    case 'aggregate': {
      const pipeline = Array.isArray(command.pipeline) ? (command.pipeline as unknown[]) : [];
      const first = pipeline[0] as { $match?: unknown } | undefined;
      const second = pipeline[1] as { $sort?: unknown } | undefined;
      if (!isPlainObject(first) || !('$match' in first)) return { filter: undefined, sort: undefined };
      return { filter: first.$match, sort: isPlainObject(second) ? second.$sort : undefined };
    }
    default:
      return { filter: undefined, sort: undefined };
  }
}

const RANGE_OPERATORS = new Set(['$gt', '$gte', '$lt', '$lte']);

/** `in` is a `$in` of several values: equality without a sort, but after the sort fields with one (ESR). */
type Role = 'equality' | 'in' | 'range';
const RANK: Record<Role, number> = { equality: 3, in: 2, range: 1 };

/** How a filter condition can use an index: equality (`v`, `$eq`, `$in`), range (`$gt`..., an anchored regex), or not. */
function roleOf(value: unknown): Role | undefined {
  if (value instanceof RegExp) return value.source.startsWith('^') ? 'range' : undefined;
  if ((value as { _bsontype?: unknown } | null)?._bsontype === 'BSONRegExp') {
    return String((value as { pattern?: unknown }).pattern).startsWith('^') ? 'range' : undefined;
  }
  if (!isPlainObject(value)) return 'equality';
  const ops = Object.keys(value);
  if (ops.length === 0 || !ops.every((k) => k.startsWith('$'))) return 'equality'; // an embedded document compared whole
  if (ops.includes('$eq')) return 'equality';
  if (ops.includes('$in')) return Array.isArray(value.$in) && value.$in.length > 1 ? 'in' : 'equality';
  if (ops.some((k) => RANGE_OPERATORS.has(k))) return 'range';
  if (ops.includes('$regex')) {
    const pattern = value.$regex instanceof RegExp ? value.$regex.source : String(value.$regex);
    return pattern.startsWith('^') ? 'range' : undefined;
  }
  return undefined;
}

function set(out: Map<string, Role>, field: string, role: Role | undefined): void {
  const current = out.get(field);
  if (role && (!current || RANK[role] > RANK[current])) out.set(field, role);
}

/**
 * Field → role for the top-level conjuncts of a filter (including those inside a top-level `$and`). `$elemMatch` on a
 * field contributes its sub-fields (`f.a`), or the field itself when it compares array elements directly.
 */
function conditions(filter: unknown, out = new Map<string, Role>(), prefix = ''): Map<string, Role> {
  if (!isPlainObject(filter)) return out;
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$and' && Array.isArray(value)) {
      for (const part of value) conditions(part, out, prefix);
      continue;
    }
    if (key.startsWith('$')) continue;
    const path = prefix + key;
    const inner = isPlainObject(value) ? value.$elemMatch : undefined;
    if (isPlainObject(inner)) {
      if (Object.keys(inner).every((k) => k.startsWith('$'))) set(out, path, roleOf(inner));
      else conditions(inner, out, `${path}.`);
      continue;
    }
    set(out, path, roleOf(value));
  }
  return out;
}

function sortEntries(sort: unknown): Array<[string, unknown]> {
  // The driver (5+) sends a find's sort as a Map; an aggregate's $sort and an explain reply's command are plain objects.
  return sort instanceof Map ? [...(sort as Map<string, unknown>)] : isPlainObject(sort) ? Object.entries(sort) : [];
}

/**
 * The index that would serve a command, in equality, sort, range order (a several-value `$in` after the sort
 * fields when there is a sort); undefined when the filter has no field an index can serve and there is no sort.
 */
export function suggestIndex(commandName: string, command: Record<string, unknown>): IndexKeys | undefined {
  const { filter, sort } = filterAndSort(commandName, command);
  const roles = conditions(filter);
  const sorted = sortEntries(sort).filter((e): e is [string, 1 | -1] => e[1] === 1 || e[1] === -1);
  const keys: IndexKeys = {};
  const add = (role: Role) => {
    for (const [field, r] of roles) if (r === role && !(field in keys)) keys[field] = 1;
  };
  add('equality');
  if (sorted.length === 0) add('in');
  for (const [field, dir] of sorted) if (!(field in keys)) keys[field] = dir;
  add('in');
  add('range');
  return Object.keys(keys).length > 0 ? keys : undefined;
}

/** @internal Whether the filter has a field an index could serve (what makes a collection scan worth reporting). */
export function hasIndexableFilter(commandName: string, command: Record<string, unknown>): boolean {
  return conditions(filterAndSort(commandName, command).filter).size > 0;
}

/** An `_id` list longer than this is not treated as bounding a sort. */
const MAX_BOUNDED_IDS = 1000;

/**
 * @internal Whether the filter bounds the documents to sort by `_id` (equality, or `$in` of at most 1,000 values), so
 * an in-memory sort is harmless. Reads the list's length only.
 */
export function sortIsBounded(commandName: string, command: Record<string, unknown>): boolean {
  const bounded = (filter: unknown): boolean => {
    if (!isPlainObject(filter)) return false;
    if (Array.isArray(filter.$and) && filter.$and.some(bounded)) return true;
    if (!('_id' in filter)) return false;
    const id = filter._id;
    if (!isPlainObject(id) || !Object.keys(id).every((k) => k.startsWith('$')) || '$eq' in id) return true;
    return Array.isArray(id.$in) && id.$in.length <= MAX_BOUNDED_IDS;
  };
  return bounded(filterAndSort(commandName, command).filter);
}

export interface PlanSummary {
  /** Stage names of the winning plan(s), outermost first, deduplicated. */
  stages: string[];
  /** Index names the winning plan(s) use. */
  indexes: string[];
}

/** Stage and index names from every `winningPlan` in an explain reply (classic, SBE, sharded, aggregate `$cursor`). */
export function summarizePlan(explain: unknown): PlanSummary {
  const stages: string[] = [];
  const indexes: string[] = [];
  const walkPlan = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) walkPlan(n);
      return;
    }
    if (!isPlainObject(node)) return;
    if (typeof node.stage === 'string' && !stages.includes(node.stage)) stages.push(node.stage);
    if (typeof node.indexName === 'string' && !indexes.includes(node.indexName)) indexes.push(node.indexName);
    for (const [k, v] of Object.entries(node)) if (k !== 'slotBasedPlan' && k !== 'rejectedPlans') walkPlan(v);
  };
  const find = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) find(n);
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'winningPlan') walkPlan(v);
      else if (k !== 'rejectedPlans') find(v);
    }
  };
  find(explain);
  return { stages, indexes };
}

/** What `.explain()` on a query or an aggregation returns. */
export interface QueryPlan extends PlanSummary {
  /** The winning plan reads every document of the collection. */
  collectionScan: boolean;
  /** The winning plan sorts in memory. */
  inMemorySort: boolean;
  /** The index that would serve the query, when it scans the collection or sorts in memory. */
  suggestedIndex?: IndexKeys;
  /** The plan in one or two sentences. */
  text: string;
}

const keysText = (keys: IndexKeys) => `{ ${Object.entries(keys).map(([k, v]) => `${k}: ${v}`).join(', ')} }`;

/** @internal Describes an explain reply; the command explained is read from the reply. */
export function describePlan(explain: unknown): QueryPlan {
  const summary = summarizePlan(explain);
  const command = isPlainObject(explain) && isPlainObject(explain.command) ? explain.command : {};
  const name = Object.keys(command)[0] ?? '';
  const collectionScan = summary.stages.includes('COLLSCAN');
  const inMemorySort = summary.stages.includes('SORT');
  const bounded = inMemorySort && sortIsBounded(name, command);
  const index = suggestIndex(name, command);
  const scanAdvice = collectionScan && index && hasIndexableFilter(name, command);
  const sortAdvice = inMemorySort && !bounded && index;
  const parts: string[] = [];
  if (collectionScan) parts.push(scanAdvice ? `Scans the whole collection; an index ${keysText(index!)} would serve this filter.` : 'Scans the whole collection.');
  else if (summary.indexes.length > 0) parts.push(`Uses the index${summary.indexes.length > 1 ? 'es' : ''} ${summary.indexes.join(', ')}.`);
  if (inMemorySort) {
    if (bounded) parts.push('Sorts in memory, only the documents the _id filter selects.');
    else if (scanAdvice) parts.push('Sorts in memory; the same index would return them in order.');
    else parts.push(sortAdvice ? `Sorts in memory; an index ${keysText(index!)} would return them in order.` : 'Sorts in memory.');
  }
  const plan: QueryPlan = { ...summary, collectionScan, inMemorySort, text: parts.join(' ') || `Plan: ${summary.stages.join(' > ')}.` };
  if (scanAdvice || sortAdvice) plan.suggestedIndex = index;
  return plan;
}
