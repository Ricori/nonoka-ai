import { AsyncLocalStorage } from 'node:async_hooks';
import Axios from 'axios';
import { botConfig } from '@/config';
import { measuring, noteResponse } from '@/utils/replyMetrics';
import { printError } from '@/utils/print';
import type { FormattedMessage } from '@/types/message';

// 单次回复最多等待 100s
const REPLY_TIMEOUT = 100000;
// 重排等待时间含网络余量
const RERANK_TIMEOUT = 45000;
const QUOTA_TIMEOUT = 20000;
const COMMON_TIMEOUT = 50000;

/** 各轮共享生成预算，为最终文本保留时间。 */
const GENERATION_BUDGET = 120_000;
const FINAL_RESERVE = 20_000;
// 同一工具轮的查询向量、重排共享截止时间，后台巩固不受影响。
const toolSignal = new AsyncLocalStorage<AbortSignal>();

function serviceRequest(path: string) {
  const { baseUrl, apiKey } = botConfig.nonokaService;
  return {
    url: `${baseUrl}${path}`,
    headers: { Authorization: `Bearer ${apiKey}` },
  };
}

/** 只保留服务端认的字段，别把 userId、isMentionMe 这些本地状态发出去 */
function toDTO(formattedMessage: FormattedMessage[]) {
  return formattedMessage.map(({ role, message, imgUrl }) => ({ role, message, imgUrl }));
}

export interface ChatReply {
  text: string;
  replyProfile?: 'smart';
}

function readTextReply(data?: ChatReply | null): ChatReply | null {
  if (typeof data?.text !== 'string' || !data.text.trim()) return null;
  return { text: data.text, replyProfile: data.replyProfile === 'smart' ? 'smart' : undefined };
}

/** context 为当前群聊环境描述，sessionKey 用于服务端按会话隔离缓存 */
export async function getLLMReply(
  formattedMessage: FormattedMessage[],
  context?: string,
  sessionKey?: string,
): Promise<ChatReply | null> {
  const data = await postReply({
    messages: toDTO(formattedMessage),
    context,
    ...(sessionKey ? { sessionKey } : {}),
  }, REPLY_TIMEOUT);
  return readTextReply(data);
}

export interface RerankCandidate {
  id: number;
  text: string;
  source?: { kind: 'chat' | 'memory'; subject: string; date?: string; context?: string[] };
  excerpt?: { start: number; totalLength: number };
}
export interface RerankScope { asOf: string; subject?: string }

/** 检索证据重排，失败返回 null，由调用方降级 */
export async function rerankEvidence(query: string, candidates: RerankCandidate[], scope?: RerankScope): Promise<string | null> {
  const { url, headers } = serviceRequest('/api/llm/memory/rerank');
  const ret = await Axios.post(url, { query, candidates, ...(scope ? { scope } : {}) }, { headers, timeout: RERANK_TIMEOUT, signal: toolSignal.getStore() })
    .catch(() => { printError('[LLM rerank] 证据服务不可用'); return null; });
  return Array.isArray(ret?.data?.decisions)
    ? JSON.stringify({ decisions: ret.data.decisions }) : null;
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema: object;
}

export interface ToolUse {
  id: string;
  name: string;
  input: unknown;
}

interface ToolRound {
  use: ToolUse[];
  results: { id: string, content: string }[];
}

/** 本地执行一次工具调用，返回给模型看的文本 */
export type ToolRunner = (name: string, input: unknown) => Promise<string>;

/** 发一次 /api/llm/reply，可能拿到文本，也可能拿到「要调工具」 */
async function postReply(body: object, timeout: number) {
  const { url, headers } = serviceRequest('/api/llm/reply');
  const request = measuring() ? { ...body, includeMetrics: true } : body;
  const ret = await Axios.post(url, request, { headers, timeout }).catch((e) => {
    printError(`[LLM reply error] ${e.message}`);
    return null;
  });
  noteResponse(ret?.data);
  return ret?.data ?? null;
}

export interface ReplyToolOptions {
  enableSearch?: boolean;
  onSearchUsed?: (count: number) => void;
}

/**
 * 带工具的回复。工具循环跑在 bot 这边——记忆数据都在本地
 * 每轮携带之前的工具请求和对应结果。
 * maxRounds 为 0 时只发一轮且不许调工具
 */
export async function getLLMReplyWithTools(
  formattedMessage: FormattedMessage[],
  context: string | undefined,
  tools: ToolDef[],
  runTool: ToolRunner,
  maxRounds: number,
  initiative = false,
  sessionKey?: string,
  options: ReplyToolOptions = {},
): Promise<ChatReply | null> {
  const messages = toDTO(formattedMessage);
  const rounds: ToolRound[] = [];
  const allowInitiativeSkip = initiative;
  const deadline = Date.now() + GENERATION_BUDGET;

  for (let round = 0; round <= maxRounds; round++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const canUseTools = round < maxRounds && remaining > FINAL_RESERVE;
    const data = await postReply({
      messages,
      context,
      ...(sessionKey ? { sessionKey } : {}),
      initiative,
      allowInitiativeSkip,
      ...(canUseTools && tools.length ? { tools } : {}),
      ...(canUseTools && options.enableSearch ? { enableSearch: true } : {}),
      allowTools: canUseTools,
      ...(rounds.length ? { toolRounds: rounds } : {}),
    }, Math.min(remaining, REPLY_TIMEOUT));

    if (!data) return null;
    if (typeof data.searches === 'number' && Number.isSafeInteger(data.searches) && data.searches > 0) {
      options.onSearchUsed?.(data.searches);
    }
    if (data.stopReason !== 'tool_use') return readTextReply(data);

    if (!canUseTools) return null;
    const toolUse: ToolUse[] = Array.isArray(data.toolUse) ? data.toolUse : [];
    if (toolUse.length === 0) return null;

    // 临近截止时停止新增工具工作，给最后一轮文本留出时间。
    const available = deadline - Date.now() - FINAL_RESERVE;
    const signal = AbortSignal.timeout(Math.max(0, available));
    const results = await Promise.all(toolUse.map(async (u) => {
      const unavailable = '查询未执行或失败，这次没有拿到结果。';
      if (available <= 0 || !tools.some((tool) => tool.name === u.name)) return { id: u.id, content: unavailable };
      const content = await toolSignal.run(signal, async () => runTool(u.name, u.input)).catch(() => unavailable);
      return { id: u.id, content };
    }));
    rounds.push({ use: toolUse, results });
  }

  return null;
}

export interface MemoryOpDTO {
  op: 'ADD' | 'UPDATE' | 'DELETE';
  id?: number;
  kind?: string;
  text?: string;
  confidence?: number;
}

/**
 * 抽取新记忆并与已有条目调和，返回对档案的增删改操作。
 *
 * 失败返回 null，和「确实没有变化」的空数组区分开——
 * 前者要把这批消息放回缓冲区重试，后者不能重试
 */
export async function extractMemory(
  nickName: string,
  messages: string[],
  existing: { id: number, kind: string, text: string, pinned: boolean }[],
): Promise<MemoryOpDTO[] | null> {
  const { url, headers } = serviceRequest('/api/llm/memory/extract');
  const ret = await Axios.post(url, {
    nickName, messages, existing,
  }, {
    headers,
    timeout: COMMON_TIMEOUT,
  }).catch((e) => {
    printError(`[LLM memory extract error] ${e.message}`);
    return null;
  });

  const ops = ret?.data?.ops;
  return Array.isArray(ops) ? ops : null;
}

export interface EmbedResult {
  vectors: number[][];
  /** 产出这批向量的模型。旧版服务不返回，为 null */
  model: string | null;
}

/**
 * 文本向量化。维度不写死，由调用方从返回值推断；
 * 模型名要跟着向量一起入库，不同模型的向量不能互相比
 */
export async function embedTexts(texts: string[]): Promise<EmbedResult | null> {
  if (texts.length === 0) return { vectors: [], model: null };

  const { url, headers } = serviceRequest('/api/llm/embed');
  const ret = await Axios.post(url, { texts }, {
    headers,
    signal: toolSignal.getStore(),
    timeout: COMMON_TIMEOUT,
  }).catch((e) => {
    const body = e.response?.data;
    printError(`[LLM embed error] ${e.message}${body ? ` ${String(typeof body === 'string' ? body : JSON.stringify(body)).slice(0, 200)}` : ''}`);
    return null;
  });

  const vectors = ret?.data?.vectors;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) return null;
  return { vectors, model: typeof ret?.data?.model === 'string' ? ret.data.model : null };
}

export interface LlmQuotaBucket {
  id: string;
  remainingFraction: number | null;
  resetTime: string | null;
}

export interface LlmQuotaGroup {
  description: string;
  buckets: LlmQuotaBucket[];
}

export interface DailyLlmUsage {
  date: string;
  turns: number;
  searchTurns: number;
  searches: number;
  input: number;
  cached: number;
  output: number;
  reasoning: number;
  searchInput: number;
  searchCached: number;
  searchOutput: number;
}

export interface LlmQuotaResponse {
  fetchedAt: string;
  cached: boolean;
  models: {
    reply: string;
    memoryEvidence: string;
  };
  quota: {
    groups: LlmQuotaGroup[];
    credits: number | null;
    summaryText: string | null;
  };
  today?: DailyLlmUsage;
}

export type LlmQuotaResult =
  | { ok: true; data: LlmQuotaResponse }
  | { ok: false; error: string };

/** 查询服务端上游实时剩余额度与当日用量 */
export async function getLlmQuota(refresh = false): Promise<LlmQuotaResult> {
  const { url, headers } = serviceRequest(refresh ? '/api/llm/quota?refresh=1' : '/api/llm/quota');
  try {
    const ret = await Axios.get<LlmQuotaResponse>(url, { headers, timeout: QUOTA_TIMEOUT });
    const { data } = ret;
    if (!data || typeof data !== 'object' || !data.quota || !Array.isArray(data.quota.groups)) {
      return { ok: false, error: '服务端返回数据格式异常' };
    }
    return { ok: true, data };
  } catch (e: unknown) {
    const err = e as {
      message?: string;
      response?: { status?: number; data?: { error?: string } | string };
    };
    const bodyErr = typeof err.response?.data === 'object' && err.response?.data && 'error' in err.response.data
      ? err.response.data.error
      : undefined;
    const detail = bodyErr || err.message || '请求失败';
    printError(`[LLM quota error] ${detail}`);
    return { ok: false, error: String(detail).slice(0, 180) };
  }
}
