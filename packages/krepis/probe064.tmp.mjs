// Design probe for ADR-064 (deleted after use).
import { MongoClient } from 'mongodb';
const c = new MongoClient('mongodb://127.0.0.1:27018/?directConnection=true');
await c.connect();
const db = c.db('probe064');
await db.dropDatabase();
await db.collection('a').insertMany(Array.from({ length: 50 }, (_, i) => ({ _id: i, b: i % 5, k: i % 7 })));
await db.collection('b').insertMany(Array.from({ length: 5 }, (_, i) => ({ _id: i, name: `b${i}` })));
const L = { $lookup: { from: 'b', localField: 'b', foreignField: '_id', as: 'bb' } };
for (const [label, p] of [
  ['lookup,limit', [L, { $limit: 3 }]],
  ['lookup,skip,limit', [L, { $skip: 5 }, { $limit: 3 }]],
  ['lookup,sort(k),limit', [L, { $sort: { k: 1 } }, { $limit: 3 }]],
  ['lookup,sort(k)', [L, { $sort: { k: 1 } }]],
  ['lookup(pipeline),sort(k),limit', [{ $lookup: { from: 'b', let: { x: '$b' }, pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$x'] } } }], as: 'bb' } }, { $sort: { k: 1 } }, { $limit: 3 }]],
  ['project,lookup,sort,limit', [{ $project: { k: 1, b: 1 } }, L, { $sort: { k: 1 } }, { $limit: 3 }]],
]) {
  const e = await db.collection('a').aggregate(p).explain('queryPlanner');
  const stages = e.stages ? e.stages.map((s) => { const k = Object.keys(s)[0]; return k === '$sort' ? `$sort${s.$sort.limit ? '+limit' : ''}` : k; }) : ['(single plan)'];
  const plan = JSON.stringify(e.queryPlanner?.winningPlan ?? '').match(/"stage":"[A-Z_]+"/g)?.join('>') ?? '';
  console.log(label.padEnd(32), JSON.stringify(stages), plan);
}
await db.dropDatabase();
await c.close();
