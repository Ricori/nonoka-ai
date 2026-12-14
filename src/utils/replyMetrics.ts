import { AsyncLocalStorage } from 'node:async_hooks';
import { STICKER_MARK } from './msgCode';
import { printLog } from './print';

type Mode = 'mention' | 'initiative' | 'private';
type Delivery = 'no_reply' | 'cancelled' | 'sent' | 'partial' | 'failed' | 'error';
const outcomes = new Set([
  'text', 'text_after_skip', 'skip', 'allowed_skip', 'invalid_skip', 'tool_use', 'invalid_tool',
  'missing_message', 'empty_content', 'reasoning_only', 'truncated', 'filtered', 'refusal',
  'unsupported_content', 'unsupported_finish', 'too_long', 'model_identity', 'unusable', 'timeout', 'request_error',
]);
const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);

function sample(raw: any, round: number) {
  const input = count(raw?.input) || null;
  const cached = count(raw?.cached);
  const output = input ? count(raw?.output) : null;
  const reasoning = count(raw?.reasoning);
  return {
    round,
    outcome: outcomes.has(raw?.outcome) ? String(raw.outcome) : 'unknown',
    input,
    cached: input && cached !== null && cached <= input ? cached : null,
    output,
    reasoning: output !== null && reasoning !== null && reasoning <= output ? reasoning : null,
  };
}

export interface TurnMetrics {
  mode: Mode;
  window: 'private' | 'off' | 'base' | 'extended';
  extra: number;
  requests: number;
  calls: ReturnType<typeof sample>[];
  delivery: Delivery;
  chars: number;
  bubbles: number;
  sticker: boolean;
  ms: number;
}

const active = new AsyncLocalStorage<TurnMetrics>();
export const measuring = () => !!active.getStore();

export function noteWindow(enabled: boolean, extra: number) {
  const turn = active.getStore();
  if (!turn) return;
  turn.window = enabled ? 'base' : 'off';
  if (extra > 0) turn.window = 'extended';
  turn.extra = extra;
}

export function noteResponse(data: any) {
  const turn = active.getStore();
  if (!turn) return;
  const round = turn.requests;
  turn.requests += 1;
  const metrics = data?.metrics;
  if (Array.isArray(metrics?.samples)) {
    // Worker 已经按实际调用拆开重试。工具续轮另计，首轮缓存不混入续轮。
    for (const item of metrics.samples) turn.calls.push(sample(item, round));
  }
}

export function noteDelivery(sent: string, partial = false) {
  const turn = active.getStore();
  if (!turn) return;
  turn.delivery = sent ? 'sent' : 'failed';
  if (sent && partial) turn.delivery = 'partial';
  turn.chars = [...sent.replace(STICKER_MARK, '').replace(/\|\||\s/g, '')].length;
  turn.bubbles = sent ? sent.split('||').length : 0;
  turn.sticker = sent.search(STICKER_MARK) >= 0;
}

export function noteCancelled() {
  const turn = active.getStore();
  if (turn) turn.delivery = 'cancelled';
}

/** 仅普通聊天入口建立统计范围，离线回放、记忆任务等不在其中。 */
export async function measureTurn(mode: Mode, run: () => Promise<void>) {
  const started = Date.now();
  const turn: TurnMetrics = {
    mode,
    window: mode === 'private' ? 'private' : 'off',
    extra: 0,
    requests: 0,
    calls: [],
    delivery: 'no_reply',
    chars: 0,
    bubbles: 0,
    sticker: false,
    ms: 0,
  };
  try {
    await active.run(turn, run);
  } catch (error) {
    turn.delivery = 'error';
    throw error;
  } finally {
    if (turn.requests) {
      turn.ms = Date.now() - started;
      printLog(`[ChatMetrics] ${JSON.stringify(turn)}`);
    }
  }
}
