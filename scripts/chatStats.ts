import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createInterface } from 'node:readline';
import type { TurnMetrics } from '../src/utils/replyMetrics';

const rate = (a: number, b: number) => (b ? (100 * a / b).toFixed(1) + '%' : '未知');

export function summarize(turns: TurnMetrics[]) {
  const calls = turns.flatMap((t) => t.calls);
  const first = turns.flatMap((t) => t.calls.slice(0, 1)).filter((c) => c.round === 0 && c.cached !== null);
  const known = calls.filter((c) => c.cached !== null && c.input !== null);
  const cached = known.reduce((s, c) => s + c.cached!, 0);
  const input = known.reduce((s, c) => s + c.input!, 0);
  const sum = (key: 'input' | 'reasoning' | 'output') => {
    const values = calls.flatMap((c) => (c[key] === null ? [] : [c[key]!]));
    return values.length ? values.reduce((s, v) => s + v, 0) : null;
  };
  const sent = turns.filter((t) => t.delivery === 'sent' || t.delivery === 'partial');
  const last = (t: TurnMetrics) => t.calls.at(-1)?.outcome;
  const expected = turns.filter((t) => t.delivery !== 'cancelled' && last(t) !== 'allowed_skip');
  const outcomes: Record<string, number> = {};
  for (const c of calls) outcomes[c.outcome] = (outcomes[c.outcome] ?? 0) + 1;
  const hits = known.filter((c) => c.cached! > 0).length;
  const searchCalls = calls.filter((c) => (c.searches ?? 0) > 0);
  const searches = searchCalls.reduce((s, c) => s + (c.searches ?? 0), 0);
  const searchTurns = turns.filter((t) => t.calls.some((c) => (c.searches ?? 0) > 0)).length;
  const delivery = (result: TurnMetrics['delivery']) => turns.filter((t) => t.delivery === result).length;
  return {
    turns: turns.length, requests: turns.reduce((s, t) => s + t.requests, 0), reportedCalls: calls.length,
    turnsWithoutMetrics: turns.filter((t) => !t.calls.length).length,
    firstHits: first.filter((c) => c.cached! > 0).length, firstMeasured: first.length,
    hits, measured: known.length, hitRate: rate(hits, known.length), coverage: rate(cached, input),
    input: sum('input'), cached: known.length ? cached : null, nonCached: known.length ? input - cached : null,
    output: sum('output'), reasoning: sum('reasoning'),
    searches, searchTurns, searchRate: rate(searchTurns, turns.length),
    outcomes,
    expected: expected.length, complete: delivery('sent'), partial: delivery('partial'),
    failed: delivery('failed') + delivery('error'), cancelled: delivery('cancelled'),
    missing: expected.filter((t) => t.delivery === 'no_reply').length,
    completeRate: rate(delivery('sent'), expected.length),
    stickerRate: rate(sent.filter((t) => t.sticker).length, sent.length),
    avgChars: sent.length ? +(sent.reduce((s, t) => s + t.chars, 0) / sent.length).toFixed(1) : null,
  };
}

async function main() {
  const files = process.argv.slice(2);
  const turns: TurnMetrics[] = [];
  let malformed = 0;
  for (const file of files.length ? files : ['logs/out.log']) {
    if (file !== '-' && !fs.existsSync(file)) {
      if (files.length) throw Error('找不到指定日志');
      continue;
    }
    const input = file === '-' ? process.stdin : fs.createReadStream(file);
    const stream = file.endsWith('.gz') ? input.pipe(zlib.createGunzip()) : input;
    for await (const line of createInterface({ input: stream })) {
      const marker = '[ChatMetrics] ';
      const i = line.indexOf(marker);
      if (i < 0) continue;
      try {
        const t = JSON.parse(line.slice(i + marker.length));
        if (!Array.isArray(t.calls) || !['mention', 'initiative', 'private'].includes(t.mode)) throw Error();
        turns.push(t);
      } catch { malformed += 1; }
    }
  }
  console.log('聊天轮次', turns.length, '忽略损坏记录', malformed);
  if (!turns.length) return;
  const groups = new Map<string, TurnMetrics[]>();
  for (const t of turns) {
    const key = t.mode;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(t);
  }
  console.log(JSON.stringify({ total: summarize(turns),
    groups: Object.fromEntries([...groups].map(([k, ts]) => [k, summarize(ts)])) }, null, 2));
}

if (process.argv[1] && path.basename(process.argv[1]) === 'chatStats.ts') {
  main().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
