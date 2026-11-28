/**
 * Embedding 适配器层（@harness-interface EmbeddingProvider）
 *
 * 1. LocalDeterministicEmbeddingProvider：零外部依赖、支持中文 CJK 2-gram/3-gram + ASCII 词元的
 *    确定性局部特征哈希投影向量（适合开箱即跑、离线单元测试与极简前端演示）。
 * 2. OpenAICompatibleEmbeddingProvider：标准 HTTP 接口，填入 API Key 即可切换真实语义向量模型。
 */

const CJK_SEQ_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
const ASCII_WORD_RE = /[a-z0-9_]+/g;

/**
 * 中英混合词元与 CJK n-gram 切分（彻底避免“中文整句无空格切不开”的坑）
 */
export function tokenizeHybrid(text) {
  const s = String(text || '').toLowerCase();
  const tokens = [];

  // ASCII 完整词元
  let m;
  ASCII_WORD_RE.lastIndex = 0;
  while ((m = ASCII_WORD_RE.exec(s)) !== null) {
    if (m[0].length >= 2) tokens.push(m[0]);
  }

  // CJK 连续片段：提取 2-gram、3-gram，单字保留
  CJK_SEQ_RE.lastIndex = 0;
  while ((m = CJK_SEQ_RE.exec(s)) !== null) {
    const seg = m[0];
    if (seg.length === 1) {
      tokens.push(seg);
      continue;
    }
    for (let i = 0; i < seg.length - 1; i++) {
      tokens.push(seg.slice(i, i + 2));
      if (i < seg.length - 2) {
        tokens.push(seg.slice(i, i + 3));
      }
    }
  }
  return tokens;
}

function fnv1a(str, seed = 2166136261) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

export function normalizeVector(vec) {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm < 1e-9) return vec;
  return vec.map(v => v / norm);
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom < 1e-9 ? 0 : dot / denom;
}

export class LocalDeterministicEmbeddingProvider {
  constructor(dimension = 192) {
    this.name = 'local-bm25-ready(fallback-hash-192)';
    this.dimension = dimension;
    // 标记非真实外部语义向量模型：TimetempMemo 自动优先采用零碰撞本地 BM25 + 动态词表，不再依赖 192 维特征哈希
    this.isRealSemantic = false;
  }

  async embed(text) {
    const vec = new Array(this.dimension).fill(0);
    const tokens = tokenizeHybrid(text);
    if (tokens.length === 0) return vec;

    for (const tok of tokens) {
      const h1 = fnv1a(tok, 2166136261);
      const h2 = fnv1a(tok, 374761393);
      const idx1 = h1 % this.dimension;
      const idx2 = h2 % this.dimension;
      const sign1 = (h1 & 1) === 0 ? 1 : -1;
      const sign2 = (h2 & 1) === 0 ? 1 : -1;
      // 长词元（3-gram 或英文词）权重大于短 2-gram
      const w = tok.length >= 3 ? 1.35 : 1.0;
      vec[idx1] += sign1 * w;
      vec[idx2] += sign2 * w * 0.5;
    }
    return normalizeVector(vec);
  }
}

export class NoopBM25OnlyEmbeddingProvider {
  constructor() {
    this.name = 'bm25-living-lexicon-only';
    this.dimension = 0;
    this.isRealSemantic = false;
  }

  async embed() {
    return [];
  }
}

/**
 * @harness-interface OpenAI-Compatible Embedding Provider
 */
export class OpenAICompatibleEmbeddingProvider {
  constructor({ baseUrl, apiKey, model = 'text-embedding-3-small', dimension = 1536 }) {
    this.name = `openai-compatible:${model}`;
    this.baseUrl = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.dimension = dimension;
    this.isRealSemantic = true;
  }

  async embed(text) {
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ model: this.model, input: String(text || '') }),
    });
    if (!res.ok) {
      throw new Error(`Embedding API failed (${res.status}): ${await res.text()}`);
    }
    const json = await res.json();
    const vec = json?.data?.[0]?.embedding;
    if (!Array.isArray(vec)) throw new Error('Embedding API returned invalid vector');
    return normalizeVector(vec);
  }
}
