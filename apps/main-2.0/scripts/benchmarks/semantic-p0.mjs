import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { once } from 'node:events';
import { calibration, calibrationAbsent, distractors, evaluation, evaluationAbsent, holdout, holdoutAbsent } from './semantic-cases.mjs';
import { parseSearchClauses } from '../../src/core/session-search-query.ts';

const root = resolve(process.argv[2]);
const model = process.env.P0_MODEL ?? 'small';
const width = new Map([['small', 512], ['base', 768], ['e5', 384], ['gemma', 768]]).get(model);
assert(width, 'Unsupported P0_MODEL');
const directory = process.env.P0_MODEL ? join(root, model) : root;
const file = join(directory, 'p0.sqlite');
const count = Number(process.argv[3] === 'benchmark' ? process.argv[4] : 100_000);
assert([10_000, 50_000, 100_000].includes(count));
const corpus = [...calibration, ...evaluation].map(([text]) => text).concat(distractors);
const now = () => performance.now();
const rss = () => process.memoryUsage.rss() / 1e6;

function stats(samples) {
  const sorted = samples.toSorted((left, right) => left - right);
  return Object.fromEntries([50, 95].map(percent => [
    `p${percent}`, Number(sorted[Math.ceil(sorted.length * percent / 100) - 1].toFixed(2)),
  ]));
}

function vector(data) {
  const norm = Math.hypot(...data);
  assert(Number.isFinite(norm) && norm > 0 && data.length === width);
  return { data, norm };
}

function quantize({ data }) {
  const scale = 127 / Math.max(...data.map(Math.abs));
  return vector(Int8Array.from(data, value => Math.round(value * scale)));
}

async function loadModel(filename = model === 'gemma' ? 'model_q4.onnx' : 'model_quantized.onnx') {
  const local = createRequire(join(directory, 'package.json'));
  const ort = local('onnxruntime-node');
  const { Tokenizer } = local('@huggingface/tokenizers');
  const tokenizer = new Tokenizer(local('./tokenizer.json'), local('./tokenizer_config.json'));
  const session = await ort.InferenceSession.create(join(directory, filename), {
    executionProviders: ['cpu'], intraOpNumThreads: 1, interOpNumThreads: 1,
  });
  async function encode(text, query = false) {
    let prefix = query ? '为这个句子生成表示以用于检索相关文章：' : '';
    if (model === 'e5') prefix = query ? 'query: ' : 'passage: ';
    if (model === 'gemma') prefix = query ? 'task: search result | query: ' : 'title: none | text: ';
    const { ids } = tokenizer.encode(prefix + text);
    const input = ids.length > 512 ? ids.slice(0, 256).concat(ids.slice(-256)) : ids;
    const tensor = data => new ort.Tensor('int64', data, [1, input.length]);
    const feeds = {
      input_ids: tensor(BigInt64Array.from(input, BigInt)),
      attention_mask: tensor(new BigInt64Array(input.length).fill(1n)),
    };
    if (session.inputNames.includes('token_type_ids')) feeds.token_type_ids = tensor(new BigInt64Array(input.length));
    const output = model === 'gemma' ? 'sentence_embedding' : 'last_hidden_state';
    const { data, dims } = (await session.run(feeds))[output];
    assert.equal(dims.at(-1), width);
    if (model !== 'e5') return vector(data.slice(0, width));
    const pooled = new Float32Array(width);
    for (let index = 0; index < data.length; index++) pooled[index % width] += data[index] / input.length;
    return vector(pooled);
  }
  return { session, encode };
}

function rank(query, documents) {
  return documents.map(({ data, norm }, index) => {
    let dot = 0;
    for (let dim = 0; dim < width; dim++) dot += query.data[dim] * data[dim];
    return { index, score: dot / (query.norm * norm) };
  }).sort((left, right) => right.score - left.score);
}

async function compare(encode, documents) {
  const queries = new Map();
  for (const text of [...evaluation.map(pair => pair[1]), ...calibrationAbsent, ...evaluationAbsent,
    ...holdout.map(row => row[3]), ...holdoutAbsent]) {
    queries.set(text, await encode(text, true));
  }
  const modes = ['original', 'question', 'title', 'summary'];
  for (const mode of modes) {
    const original = mode === 'original';
    const texts = original ? corpus : holdout.map(([question, title, summary]) => {
      if (mode === 'question') return question;
      return `${mode === 'title' ? title : summary}\n${question}`;
    });
    const candidates = documents.slice();
    if (!original) for (const text of texts) candidates.push(await encode(text));
    const compact = candidates.map(quantize);
    const cases = original ? evaluation.map(([text, query]) => [corpus.indexOf(text), query])
      : holdout.map((row, index) => [index, row[3]]);
    const missed = cases.filter(([index, query]) => !parseSearchClauses(query).every(term =>
      texts[index].toLowerCase().includes(term.toLowerCase())));
    const absent = original ? evaluationAbsent : holdoutAbsent;
    const training = original ? calibrationAbsent : [...calibrationAbsent, ...evaluationAbsent];
    const negatives = list => list.map(query => rank(quantize(queries.get(query)), compact));
    const calibrationRanks = negatives(training);
    const absentRanks = negatives(absent);
    const hits = missed.map(([index, query]) => {
      const target = original ? index : corpus.length + index;
      const embedding = queries.get(query);
      return { target, integers: rank(quantize(embedding), compact), floats: rank(embedding, candidates) };
    });
    for (const strategy of ['absolute', 'margin']) {
      const scores = rows => rows.slice(0, 5).map(item => ({ index: item.index,
        score: strategy === 'absolute' ? item.score : item.score - rows[5].score }));
      const cutoff = list => list.map(rows => scores(rows)[0].score)
        .sort((left, right) => right - left)[Math.floor(list.length / 10)];
      const threshold = Math.ceil(1000 * cutoff(calibrationRanks)) / 1000;
      const maximumRejected = cutoff(absentRanks);
      const countHits = (kind, accept) => hits.filter(row => {
        const top = scores(row[kind]);
        return top.some(item => item.index === row.target && accept(item.score, top[0].score));
      }).length;
      console.log(JSON.stringify({ model, mode, strategy, threshold, missed: missed.length,
        raw: countHits('integers', () => true), accepted: countHits('integers', score => score >= threshold),
        floatAccepted: countHits('floats', score => score >= threshold),
        falsePositives: absentRanks.filter(rows => scores(rows)[0].score >= threshold).length,
        oracleUpperBound: countHits('integers', score => score > maximumRejected),
        groupAccepted: countHits('integers', (_, best) => best >= threshold),
        groupUpperBound: countHits('integers', (_, best) => best > maximumRejected) }));
    }
  }
}

async function quality(encode) {
  const documents = [];
  const times = [];
  for (const text of corpus) {
    const start = now();
    documents.push(await encode(text));
    times.push(now() - start);
  }
  console.log('documents', corpus.length, stats(times), 'per second', corpus.length * 1000 / times.reduce((sum, ms) => sum + ms));
  if (process.argv[3] === 'compare') {
    await compare(encode, documents);
    return documents.map(quantize);
  }
  for (const length of [32, 128, 512]) {
    const text = '打开应用后窗口没有响应'.repeat(52).slice(0, length - 2);
    const samples = [];
    for (let trial = -3; trial < 30; trial++) {
      const start = now();
      quantize(await encode(text));
      if (trial >= 0) samples.push(now() - start);
    }
    console.log('index tokens', length, stats(samples));
  }
  const compact = documents.map(quantize);
  async function measure(pairs, absent, instruction) {
    const rows = [];
    for (const [text, query] of pairs.concat(absent.map(value => [null, value]))) {
      const expected = corpus.indexOf(text);
      const clauses = parseSearchClauses(query);
      const lexical = expected >= 0 && clauses.every(term => text.toLowerCase().includes(term.toLowerCase()));
      const embedding = await encode(query, instruction);
      const floats = rank(embedding, documents);
      const integers = rank(quantize(embedding), compact);
      rows.push({ query, expected, lexical, floats, integers });
    }
    return rows;
  }
  for (const instruction of [true, false]) {
    console.log('query instruction', instruction);
    const training = await measure(calibration, calibrationAbsent, instruction);
    const test = await measure(evaluation, evaluationAbsent, instruction);
    report(training, test);
  }
  return compact;
}

function report(training, test) {
  const negatives = training.filter(row => row.expected < 0).map(row => row.integers[0].score);
  const threshold = Math.ceil(1000 * negatives.sort((left, right) => right - left)[1]) / 1000;
  for (const kind of ['floats', 'integers']) {
    const positive = test.filter(row => row.expected >= 0);
    const missed = positive.filter(row => !row.lexical);
    const negative = test.filter(row => row.expected < 0);
    const hit = (row, threshold, limit) => row[kind].slice(0, limit).some(item => item.index === row.expected && item.score >= threshold);
    console.log(kind, { threshold, calibrationHits: training.filter(row => hit(row, threshold, 5)).length,
      lexical: positive.length - missed.length, missed: missed.length,
      top1: missed.filter(row => hit(row, -1, 1)).length, top5: missed.filter(row => hit(row, -1, 5)).length,
      accepted5: missed.filter(row => hit(row, threshold, 5)).length,
      combined: positive.filter(row => row.lexical || hit(row, threshold, 5)).length,
      falsePositives: negative.filter(row => row[kind][0].score >= threshold).length });
    if (kind === 'integers') console.table(test.map(row => ({ query: row.query, lexical: row.lexical,
      rank: row[kind].findIndex(item => item.index === row.expected) + 1,
      score: row[kind].find(item => item.index === row.expected)?.score.toFixed(3),
      top: row[kind][0].score.toFixed(3), first: corpus[row[kind][0].index].slice(0, 18) })));
  }
}

async function prepare() {
  const { encode, session } = await loadModel();
  try {
    const vectors = await quality(encode);
    if (process.argv[3] === 'compare' && process.argv[4] === 'quality') return;
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE vectors (session INTEGER, norm REAL, data BLOB); BEGIN');
      const insert = db.prepare('INSERT INTO vectors VALUES (?,?,?)');
      for (let index = 0; index < count; index++) {
        const { data, norm } = vectors[index % vectors.length];
        insert.run(Math.floor(index / 10), norm, data);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  } finally {
    await session.release();
  }
}

function readCache() {
  const db = new DatabaseSync(file, { readOnly: true });
  const data = new Int8Array(width * count);
  const norms = new Float32Array(count);
  const sessions = new Uint32Array(count);
  try {
    let offset = 0;
    const read = db.prepare('SELECT * FROM vectors WHERE rowid > ? ORDER BY rowid LIMIT ?');
    while (offset < count) {
      const rows = read.all(offset, Math.min(count - offset, 1024));
      assert(rows.length > 0);
      for (const row of rows) {
        data.set(row.data, offset * width);
        norms[offset] = row.norm;
        sessions[offset++] = row.session;
      }
    }
    assert.equal(offset, count);
  } finally {
    db.close();
  }
  return { data, norms, sessions };
}

function scan({ data, norms, sessions }, query, size) {
  const scores = new Float64Array(size / 10).fill(-Infinity);
  for (let index = 0; index < size; index++) {
    let dot = 0;
    const start = index * width;
    for (let dim = 0; dim < width; dim++) dot += data[start + dim] * query.data[dim];
    const score = dot / (query.norm * norms[index]);
    const id = sessions[index];
    if (score > scores[id]) scores[id] = score;
  }
  const best = [];
  for (let id = 0; id < scores.length; id++) {
    if (best.length === 5 && scores[id] <= best[4].score) continue;
    best.push({ id, score: scores[id] });
    best.sort((left, right) => right.score - left.score);
    if (best.length > 5) best.pop();
  }
  return best;
}

async function serve() {
  const start = now();
  const { encode, session } = await loadModel();
  try {
    const modelMs = now() - start;
    const modelRss = rss();
    const reading = now();
    const cache = readCache();
    parentPort.postMessage({ modelMs, modelRss, readMs: now() - reading });
    for (;;) {
      const [request] = await once(parentPort, 'message');
      if (!request) break;
      const begin = now();
      const query = quantize(await encode(request.query, true));
      const encoded = now();
      const top = scan(cache, query, count);
      parentPort.postMessage({ encodeMs: encoded - begin, scanMs: now() - encoded, top });
    }
  } finally {
    await session.release();
  }
}

async function benchmark() {
  const baseline = rss();
  const start = now();
  const worker = new Worker(new URL(import.meta.url), { argv: [root, 'benchmark', String(count)] });
  try {
    const [ready] = await once(worker, 'message');
    console.log({ baseline, ...ready, modelDelta: ready.modelRss - baseline });
    const samples = [];
    for (let trial = -5; trial < 66; trial++) {
      const query = evaluation[(trial + evaluation.length) % evaluation.length][1];
      const begin = now();
      worker.postMessage({ query });
      const [result] = await once(worker, 'message');
      const ms = now() - begin;
      if (trial === -5) console.log('first result ms', now() - start);
      assert.equal(result.top.length, 5);
      assert(Number.isFinite(result.top[0].score));
      if (trial >= 0) samples.push({ ...result, ms });
    }
    console.log(count, { encode: stats(samples.map(row => row.encodeMs)), scan: stats(samples.map(row => row.scanMs)),
      roundTrip: stats(samples.map(row => row.ms)), deltaMB: rss() - baseline, peakDeltaMB: process.resourceUsage().maxRSS * 1024 / 1e6 - baseline });
    worker.postMessage(null);
    await once(worker, 'exit');
    console.log('released delta MB', rss() - baseline);
  } finally {
    await worker.terminate();
  }
}

if (!isMainThread) await serve();
else if (['prepare', 'compare'].includes(process.argv[3])) await prepare();
else if (process.argv[3] === 'quality') {
  const { encode, session } = await loadModel(process.argv[4] === 'fp32' ? 'model.onnx' : 'model_quantized.onnx');
  try { await quality(encode); } finally { await session.release(); }
} else await benchmark();
