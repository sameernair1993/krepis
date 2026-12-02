import { findingKey, groupAdviceFindings, groupFindings, groupHazardFindings, groupPlanFindings, type CapturedPlan, type LoadedCaptures } from './analyze.ts';
import { formatFinding, shortShape, type ReportOptions } from './report.ts';

/**
 * `krepis report`: every captured query shape ranked by the time the application waited on it (round trip, server and
 * driver, `getMore`s included), with its plan, call sites, routes, and what the findings on it say could be cheaper.
 * Built from captures only.
 */

export interface Improvement {
  rule: string;
  /** Units of work, or for plan findings and KR-P006 processes, that reported it. */
  occurrences: number;
  /** Estimated time saved over the captured traffic, where the rule measures one (KR-P002, P007, P008, P009). */
  savingMs: number | undefined;
  /** The finding as `krepis analyze` prints it. */
  text: string;
}

export interface ReportedShape {
  rank: number;
  fingerprint: string;
  namespace: string;
  command: string;
  shape: string;
  count: number;
  served: number;
  failed: number;
  /** Command plus `getMore` time. */
  totalMs: number;
  moreMs: number;
  meanMs: number;
  maxMs: number;
  returned: number;
  /** Fraction of all captured time. */
  share: number;
  routes: Array<{ label: string; count: number; ms: number }>;
  plan: CapturedPlan | undefined;
  callSites: string[];
  improvements: Improvement[];
}

export interface QueryReport {
  files: number;
  contexts: number;
  commands: number;
  totalMs: number;
  shapes: number;
  top: ReportedShape[];
  topShare: number;
  /** Finding groups on shapes outside `top`. */
  findingsElsewhere: number;
}

const SAVING_RULES = new Set(['KR-P002', 'KR-P007', 'KR-P008', 'KR-P009']);
/** Rules reported once per shape per observer, not per unit of work. */
const PER_OBSERVER = new Set(['KR-P001', 'KR-P003', 'KR-P010', 'KR-P015', 'KR-P006']);

export function buildQueryReport(loaded: LoadedCaptures, options: ReportOptions & { top?: number } = {}): QueryReport {
  const found = new Map<string, Improvement[]>();
  const add = (fp: string, rule: string, occurrences: number, savingMs: number | undefined, f: Parameters<typeof formatFinding>[0]) => {
    const list = found.get(fp) ?? [];
    list.push({ rule, occurrences, savingMs, text: formatFinding(f, options) });
    found.set(fp, list);
  };
  // KR-P002: the measured time of the lookups, less the one a batched query would still take.
  const nPlusOne = new Map<string, number>();
  for (const f of loaded.findings) {
    if (f.rule === 'KR-P002' && f.queries > 0) nPlusOne.set(findingKey(f), (nPlusOne.get(findingKey(f)) ?? 0) + (f.localWallMs * (f.queries - 1)) / f.queries);
  }
  for (const g of groupFindings(loaded.findings)) add(g.representative.fingerprint, g.rule, g.occurrences, nPlusOne.get(g.key), g.representative);
  for (const g of groupPlanFindings(loaded.plans)) add(g.representative.fingerprint, g.rule, g.occurrences, undefined, g.representative);
  for (const g of groupHazardFindings(loaded.hazards)) {
    if (g.rule === 'KR-P006') add(g.representative.fingerprint, g.rule, g.occurrences, undefined, g.representative);
  }
  for (const g of groupAdviceFindings(loaded.advice)) {
    add(g.representative.fingerprint, g.rule, g.occurrences, SAVING_RULES.has(g.rule) ? g.savingMs : undefined, g.representative);
  }

  const all = [...loaded.usage].map(([fp, u]) => ({ fp, u, total: u.ms + u.moreMs }));
  const totalMs = all.reduce((s, x) => s + x.total, 0);
  all.sort((a, b) => b.total - a.total || b.u.count - a.u.count || a.fp.localeCompare(b.fp));
  const everyFinding = [...loaded.findings, ...loaded.plans, ...loaded.hazards, ...loaded.advice];

  const top: ReportedShape[] = all.slice(0, Math.max(1, options.top ?? 20)).map(({ fp, u, total }, i) => {
    const shape = loaded.shapes.get(fp);
    const sites = [...(loaded.sites.get(fp) ?? [])];
    for (const f of everyFinding) {
      if (f.fingerprint === fp) for (const s of f.callSites) if (!sites.includes(s)) sites.push(s);
    }
    const live = u.count - u.served;
    return {
      rank: i + 1,
      fingerprint: fp,
      namespace: shape?.ns ?? '?',
      command: shape?.op ?? '?',
      shape: shape?.shape ?? '?',
      count: u.count,
      served: u.served,
      failed: u.failed,
      totalMs: total,
      moreMs: u.moreMs,
      meanMs: live > 0 ? total / live : 0,
      maxMs: u.maxMs,
      returned: u.returned,
      share: totalMs > 0 ? total / totalMs : 0,
      routes: [...u.labels].map(([label, l]) => ({ label, ...l })).sort((a, b) => b.ms - a.ms || b.count - a.count || a.label.localeCompare(b.label)),
      plan: loaded.planLines.get(fp),
      callSites: sites.slice(0, 5),
      improvements: (found.get(fp) ?? []).sort((a, b) => (b.savingMs ?? -1) - (a.savingMs ?? -1) || a.rule.localeCompare(b.rule)),
    };
  });
  const listed = new Set(top.map((s) => s.fingerprint));
  let findingsElsewhere = 0;
  for (const [fp, list] of found) if (!listed.has(fp)) findingsElsewhere += list.length;
  return {
    files: loaded.files.length,
    contexts: loaded.contexts,
    commands: loaded.commands,
    totalMs,
    shapes: all.length,
    top,
    topShare: totalMs > 0 ? top.reduce((s, x) => s + x.totalMs, 0) / totalMs : 0,
    findingsElsewhere,
  };
}

/** Inline text: plain strings, and captured strings shown as code. Both renderers escape what they emit. */
type Text = Array<string | { code: string }>;

const num = (x: number) => x.toLocaleString('en-US');
const ms = (x: number) => (x >= 100 ? `${num(Math.round(x))} ms` : x >= 1 ? `${x.toFixed(1)} ms` : `${x.toFixed(2)} ms`);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const ROUTES_SHOWN = 20;

function intro(r: QueryReport): Text[] {
  return [
    [`${num(r.files)} capture file(s), ${num(r.contexts)} units of work, ${num(r.commands)} commands, ${ms(r.totalMs)} waited on the database. `
      + `The top ${num(r.top.length)} of ${num(r.shapes)} query shapes account for ${pct(r.topShare)} of it.`],
    ['Times are what the application waited for each command: round trip, server and driver, ', { code: 'getMore' }, 's included. '
      + 'They are not server execution time. Explained shapes show their ', { code: 'queryShapeHash' }, ', the key ', { code: '$queryStats' },
    ' and Atlas Query Insights use.'],
  ];
}

const HEAD = ['#', 'Query', 'Count', 'Total', 'Share', 'Mean', 'Max', 'Docs/cmd', 'Top routes', 'Findings'];

function row(s: ReportedShape): Text[] {
  const filter = shortShape(s.shape);
  return [
    [String(s.rank)],
    [{ code: `${s.command} ${s.namespace} ${filter.length > 80 ? `${filter.slice(0, 79)}…` : filter}` }],
    [num(s.count)], [ms(s.totalMs)], [pct(s.share)], [ms(s.meanMs)], [ms(s.maxMs)],
    [s.count > 0 ? (s.returned / s.count).toFixed(1) : '0'],
    [s.routes.slice(0, 3).map((x) => `${x.label} (${num(x.count)})`).join(', ')],
    [[...new Set(s.improvements.map((i) => i.rule))].join(', ')],
  ];
}

/** The details of one shape, as labelled items, each optionally with a list. */
function details(s: ReportedShape): Array<{ label: string; text: Text; list?: Text[] }> {
  const p = s.plan;
  const routes: Text[] = s.routes.slice(0, ROUTES_SHOWN).map((x) => [{ code: x.label }, `: ${num(x.count)} command(s), ${ms(x.ms)}`]);
  if (s.routes.length > ROUTES_SHOWN) routes.push([`and ${num(s.routes.length - ROUTES_SHOWN)} more`]);
  return [
    { label: 'Time', text: [`${ms(s.totalMs)} over ${num(s.count)} command(s)${s.moreMs > 0 ? `, ${ms(s.moreMs)} of it in getMores` : ''}; mean ${ms(s.meanMs)}, max ${ms(s.maxMs)}.`
      + (s.served > 0 ? ` ${num(s.served)} answered by optimize.` : '') + (s.failed > 0 ? ` ${num(s.failed)} failed.` : '')] },
    { label: 'Documents', text: [`${num(s.returned)} returned.`] },
    { label: 'Shape', text: [{ code: s.shape }] },
    {
      label: 'Plan',
      text: p
        ? [{ code: `${p.plan.stages.join(' > ') || 'unknown'}${p.plan.indexes.length > 0 ? ` (indexes: ${p.plan.indexes.join(', ')})` : ''}` },
          ...(p.qsh ? [', queryShapeHash ', { code: p.qsh }] : []),
          p.exec ? `; examined ${num(Math.max(p.exec.docsExamined, p.exec.keysExamined))} to return ${num(p.exec.returned)} (one run, executionStats).` : '']
        : ['not explained (run with ', { code: 'explain: true' }, ' to record it).'],
    },
    s.callSites.length > 0 ? { label: 'Call sites', text: [], list: s.callSites.map((c) => [{ code: c }]) } : { label: 'Call sites', text: ['none captured.'] },
    { label: 'Routes', text: [], list: routes },
    s.improvements.length > 0 ? { label: 'Improvements', text: [] } : { label: 'Improvements', text: ['no finding on this shape.'] },
  ];
}

const improvementHead = (i: Improvement) => `${i.occurrences.toLocaleString('en-US')} ${PER_OBSERVER.has(i.rule) ? 'process(es)' : 'unit(s) of work'}. Saving: `
  + (i.savingMs === undefined ? 'not estimated.' : `about ${ms(i.savingMs)} over the captured traffic (estimate).`);

function elsewhere(r: QueryReport): Text | undefined {
  if (r.findingsElsewhere === 0) return undefined;
  return [`${num(r.findingsElsewhere)} more finding group(s) are on shapes outside the top ${num(r.top.length)}; `, { code: 'krepis analyze' }, ' lists them all.'];
}

const EMPTY = 'No units of work captured. Is observe(client, { capture: true }) running, and does work run inside a context?';

export function formatQueryReportMarkdown(r: QueryReport): string {
  const md = (t: Text) => t.map((p) => {
    if (typeof p === 'string') return p;
    const one = p.code.replace(/\r?\n/g, ' ');
    return one.includes('`') ? `\`\` ${one} \`\`` : `\`${one}\``;
  }).join('');
  const cell = (t: Text) => md(t).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const out = ['# Krepis query report', '', ...intro(r).flatMap((t) => [md(t), ''])];
  if (r.top.length === 0) return [...out, EMPTY].join('\n');
  out.push(`| ${HEAD.join(' | ')} |`, `|${HEAD.map(() => '---|').join('')}`);
  for (const s of r.top) out.push(`| ${row(s).map(cell).join(' | ')} |`);
  for (const s of r.top) {
    out.push('', `## ${s.rank}. ${md([{ code: `${s.command} ${s.namespace}` }])}`, '');
    for (const d of details(s)) {
      out.push(`- **${d.label}:**${d.text.length > 0 ? ` ${md(d.text)}` : ''}`);
      for (const t of d.list ?? []) out.push(`  - ${md(t)}`);
    }
    for (const i of s.improvements) {
      out.push(`  - **${i.rule}**, ${improvementHead(i)}`, '', '    ```text', ...i.text.split('\n').map((l) => `    ${l.replace(/```/g, "'''")}`), '    ```', '');
    }
  }
  const more = elsewhere(r);
  if (more) out.push('', md(more));
  return out.join('\n');
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const STYLE = 'body{font:14px/1.45 system-ui,sans-serif;margin:2em auto;max-width:1200px;padding:0 1em;color:#1b1f24}'
  + 'table{border-collapse:collapse;width:100%}th,td{border:1px solid #d0d7de;padding:4px 6px;text-align:left;vertical-align:top}'
  + 'th{background:#f6f8fa}code,pre{font:12px ui-monospace,monospace}'
  + 'pre{background:#f6f8fa;padding:8px;overflow-x:auto;white-space:pre-wrap}section{border-top:1px solid #d0d7de;margin-top:1.5em}';

/** One self-contained HTML file: no scripts, no external assets, every captured string escaped. */
export function formatQueryReportHtml(r: QueryReport): string {
  const h = (t: Text) => t.map((p) => (typeof p === 'string' ? esc(p) : `<code>${esc(p.code)}</code>`)).join('');
  const out = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    `<title>Krepis query report</title><style>${STYLE}</style></head><body><h1>Krepis query report</h1>`,
    ...intro(r).map((t) => `<p>${h(t)}</p>`),
  ];
  if (r.top.length === 0) return [...out, `<p>${esc(EMPTY)}</p></body></html>`].join('\n');
  out.push(`<table><thead><tr>${HEAD.map((x) => `<th>${x}</th>`).join('')}</tr></thead><tbody>`);
  for (const s of r.top) out.push(`<tr>${row(s).map((t, i) => `<td>${i === 0 ? `<a href="#s${s.rank}">${h(t)}</a>` : h(t)}</td>`).join('')}</tr>`);
  out.push('</tbody></table>');
  for (const s of r.top) {
    out.push(`<section id="s${s.rank}"><h2>${s.rank}. ${h([{ code: `${s.command} ${s.namespace}` }])}</h2><ul>`);
    for (const d of details(s)) {
      const list = d.list ? `<ul>${d.list.map((t) => `<li>${h(t)}</li>`).join('')}</ul>` : '';
      out.push(`<li><b>${d.label}:</b> ${h(d.text)}${list}</li>`);
    }
    out.push('</ul>');
    for (const i of s.improvements) out.push(`<details open><summary><b>${esc(i.rule)}</b>, ${esc(improvementHead(i))}</summary><pre>${esc(i.text)}</pre></details>`);
    out.push('</section>');
  }
  const more = elsewhere(r);
  if (more) out.push(`<p>${h(more)}</p>`);
  out.push('</body></html>');
  return out.join('\n');
}
