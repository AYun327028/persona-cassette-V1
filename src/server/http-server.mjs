/**
 * Persona Cassette V1 — 极简零依赖本地 HTTP 服务（@harness-interface HTTP）
 *
 * - 托管 web/ 极简纯薄壳前端；
 * - 所有上下文组装、工具调用、控制指令剥离、召回与记忆整理 100% 在后端完成。
 *
 * 环境变量（可选，不配即自动使用零依赖内置 Demo Provider 开箱即跑）：
 * - PMV_PORT=3456
 * - PMV_DB_PATH=./data/cassette.sqlite
 * - PMV_LLM_API_KEY=...
 * - PMV_LLM_BASE_URL=https://api.openai.com/v1
 * - PMV_LLM_MODEL=gpt-4o-mini
 * - PMV_LLM_LIGHT_MODEL=gpt-4o-mini
 * - PMV_EMBED_API_KEY=...
 * - PMV_EMBED_BASE_URL=...
 * - PMV_EMBED_MODEL=text-embedding-3-small
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PersonaCassetteRuntime } from '../runtime/orchestrator.mjs';
import { nowMs } from '../contracts/types.mjs';
import { OpenAICompatibleLLMProvider, HeuristicDemoLLMProvider } from '../providers/llm-provider.mjs';
import {
  OpenAICompatibleEmbeddingProvider,
  LocalDeterministicEmbeddingProvider,
} from '../providers/embedding-provider.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '../../web');

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;

function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', c => {
      if (settled) return;
      totalBytes += c.length;
      if (totalBytes > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        const err = new Error(`Request body exceeds limit (${maxBytes} bytes)`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        const parseErr = new Error(`Invalid JSON body: ${err.message}`);
        parseErr.statusCode = 400;
        reject(parseErr);
      }
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function serveStaticFile(res, urlPath) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(urlPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const safePath = path.resolve(WEB_DIR, rel);
  const relToWeb = path.relative(WEB_DIR, safePath);
  if (
    relToWeb.startsWith('..') ||
    path.isAbsolute(relToWeb) ||
    !fs.existsSync(safePath) ||
    fs.statSync(safePath).isDirectory()
  ) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(safePath);
  res.writeHead(200, {
    'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(safePath).pipe(res);
}

export function createCassetteHttpServer(runtime, { maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  const parseBody = req => readJsonBody(req, maxBodyBytes);
  return http.createServer(async (req, res) => {
    const rawReqUrl = req.url || '/';
    const rawPathname = rawReqUrl.split('?')[0] || '/';
    const url = new URL(rawReqUrl, 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          llm: runtime.llmProvider.name,
          embedding: runtime.embeddingProvider.name,
          recallTier: runtime.recallRouter.selectBackend().tier,
          recallBackend: runtime.recallRouter.selectBackend().name,
        });
      }

      if (req.method === 'GET' && pathname === '/api/inspect') {
        const sessionId = url.searchParams.get('sessionId') || 'main';
        return sendJson(res, 200, runtime.getInspectionSnapshot(sessionId));
      }

      if (req.method === 'POST' && pathname === '/api/profile/user') {
        const body = await parseBody(req);
        const updated = runtime.setUserName(body.user || body.name || '');
        return sendJson(res, 200, { ok: true, user: updated });
      }

      if (req.method === 'GET' && pathname === '/api/lexicon') {
        const scope = url.searchParams.get('scope') || null;
        return sendJson(res, 200, { ok: true, entries: runtime.db.listLexiconEntries({ scope }) });
      }

      if (req.method === 'POST' && pathname === '/api/lexicon') {
        const body = await parseBody(req);
        const entry = runtime.db.upsertLexiconEntry({
          term: body.term,
          targets: body.targets,
          addTargets: body.addTargets,
          kind: body.kind,
          entityId: body.entityId,
          scope: body.scope || 'global',
          note: body.note || '',
        });
        if (!entry) return sendJson(res, 400, { error: 'Invalid lexicon term or targets (filtered by guardrail)' });
        return sendJson(res, 200, { ok: true, entry });
      }

      if (req.method === 'DELETE' && pathname === '/api/lexicon') {
        const body = await parseBody(req);
        runtime.db.deleteLexiconEntry(body.term, body.scope || 'global');
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/api/agents-md') {
        const sessionId = url.searchParams.get('sessionId') || 'main';
        const doc = runtime.exportAgentsMarkdown(sessionId);
        return sendJson(res, 200, doc);
      }

      if (req.method === 'POST' && pathname === '/api/chat') {
        const body = await parseBody(req);
        const result = await runtime.handleUserTurn({
          sessionId: body.sessionId || 'main',
          channelType: body.channelType || 'user_dm',
          peerId: body.peerId || 'user',
          text: String(body.text || ''),
          attachments: Array.isArray(body.attachments) ? body.attachments : [],
          projectId: body.projectId || null,
        });
        return sendJson(res, 200, result);
      }

      const pinMatch = /^\/api\/attachments\/([^/]+)\/pin$/.exec(pathname);
      if (req.method === 'POST' && pinMatch) {
        const body = await parseBody(req);
        const updated = runtime.pinAttachment(decodeURIComponent(pinMatch[1]), Boolean(body.pinned));
        if (!updated) return sendJson(res, 404, { error: 'Attachment not found' });
        return sendJson(res, 200, { ok: true, attachment: updated });
      }

      const compactMatch = /^\/api\/sessions\/([^/]+)\/compact$/.exec(pathname);
      if (req.method === 'POST' && compactMatch) {
        const body = await parseBody(req);
        const result = await runtime.triggerCompaction(decodeURIComponent(compactMatch[1]), {
          projectId: body.projectId || null,
          reason: body.reason || 'manual_api',
        });
        return sendJson(res, 200, { ok: true, compactedMessageCount: result.compactedMessageCount });
      }

      if (req.method === 'POST' && pathname === '/api/consolidate/nightly') {
        const result = await runtime.runNightlyConsolidation();
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && pathname === '/api/consolidate/work') {
        const body = await parseBody(req);
        const result = await runtime.diaryConsolidator.writeWorkMilestoneDiary({
          sessionId: body.sessionId || 'main',
          projectId: body.projectId || 'default-project',
          triggerReason: body.triggerReason || 'manual_milestone',
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && pathname === '/api/proactive/group') {
        const body = await parseBody(req);
        const result = await runtime.l1Steward.ingestGroupMessages({
          sessionId: body.sessionId || 'group-demo',
          peerId: body.peerId || '游戏水群',
          messages: Array.isArray(body.messages) ? body.messages : [],
          force: Boolean(body.force),
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && pathname === '/api/proactive/heartbeat') {
        const body = await parseBody(req);
        const result = await runtime.proactiveSocial.tickHeartbeat({
          isQuietHours: Boolean(body.isQuietHours),
          allowSoloActivity: body.allowSoloActivity !== false,
          recentUserActivityWindowMs: body.bypassRecentWindow ? 0 : undefined,
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && pathname === '/api/schedules') {
        const body = await parseBody(req);
        const sch = runtime.db.createSchedule({
          purpose: String(body.purpose || '未命名日程'),
          dueAt: Number(body.dueAt) || nowMs(runtime.clock),
          peerId: body.peerId || 'user',
        });
        return sendJson(res, 200, { ok: true, schedule: sch });
      }

      if (req.method === 'POST' && pathname === '/api/schedules/run') {
        const result = await runtime.proactiveSocial.runDueSchedules();
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        return serveStaticFile(res, rawPathname);
      }

      return sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      if (status === 413) {
        res.setHeader('Connection', 'close');
      }
      sendJson(res, status, { error: err.message || String(err) });
      if (status === 413) {
        res.once('finish', () => req.destroy());
      }
      return;
    }
  });
}

// 直接作为主入口运行时启动服务器
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PMV_PORT) || 3456;
  const dbPath =
    process.env.PMV_DB_PATH || path.resolve(__dirname, '../../data/cassette.sqlite');

  const llmProvider = process.env.PMV_LLM_API_KEY
    ? new OpenAICompatibleLLMProvider({
        apiKey: process.env.PMV_LLM_API_KEY,
        baseUrl: process.env.PMV_LLM_BASE_URL,
        model: process.env.PMV_LLM_MODEL || 'gpt-4o-mini',
        lightModel: process.env.PMV_LLM_LIGHT_MODEL || undefined,
      })
    : new HeuristicDemoLLMProvider();

  const embeddingProvider = process.env.PMV_EMBED_API_KEY
    ? new OpenAICompatibleEmbeddingProvider({
        apiKey: process.env.PMV_EMBED_API_KEY,
        baseUrl: process.env.PMV_EMBED_BASE_URL,
        model: process.env.PMV_EMBED_MODEL || 'text-embedding-3-small',
      })
    : new LocalDeterministicEmbeddingProvider();

  const runtime = new PersonaCassetteRuntime({
    dbPath,
    userName: process.env.PMV_USER_NAME || null,
    llmProvider,
    embeddingProvider,
  });

  const server = createCassetteHttpServer(runtime);
  server.listen(port, '127.0.0.1', () => {
    console.log(`[Persona Cassette V1] Running at http://127.0.0.1:${port}`);
    console.log(`  DB        : ${dbPath}`);
    console.log(`  LLM       : ${llmProvider.name}`);
    console.log(`  Embedding : ${embeddingProvider.name}`);
  });
}
