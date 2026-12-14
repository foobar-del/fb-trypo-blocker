/*
 * Trypo Guard - Background Service Worker
 *
 * - content.js から画像（Base64 または URL）を受け取り Gemini API で判定
 * - SHA-256 ハッシュで LRU キャッシュ（最大 2,000 件）
 * - APIエラー・タイムアウト時は常に safe:false（非表示維持）
 */
'use strict';

const DEFAULT_MODEL = 'gemini-2.5-flash';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const CACHE_MAX = 2000;
const LOG_MAX = 200;
const MAX_CONCURRENT = 2;
const MAX_QUEUE = 40;
const API_TIMEOUT_MS = 30000;
const MAX_EDGE = 300;

const PROMPT =
  'あなたは集合体恐怖症（トライポフォビア）対策フィルターです。' +
  'この画像に、小さな穴の集合、ブツブツした突起や窪みの密集、蜂の巣、蓮の実、毛穴・角栓・皮膚疾患の拡大、' +
  '泡の密集、虫や卵の群れ、その他トライポフォビアを誘発する可能性のある反復的なパターンが含まれているか判定してください。' +
  'ただし、スキー場のゲレンデの圧雪車（ピステンブーリー）による整備跡（雪面に平行に並ぶ細い筋・コーデュロイ状の模様）や、' +
  'スキー・スノーボードの滑走跡は、集合体ではないため safe: true としてください' +
  '（同じ画像に上記の他の誘発要素がある場合はその要素で判定してください）。\n' +
  '少しでも疑わしい場合は必ず safe: false にしてください。\n' +
  '出力は {"safe": boolean, "reason": string} のJSONのみとし、reason は日本語で簡潔に（30文字以内）書いてください。';

const KEYS = {
  apiKey: 'geminiApiKey',
  model: 'geminiModel',
  fallback: 'geminiFallbackModels',
  enabled: 'filterEnabled',
  autoFeedback: 'autoFeedback',
  cache: 'trypoCache',
  stats: 'trypoStats',
  log: 'trypoLog'
};

// ---------------------------------------------------------------------------
// 永続状態（キャッシュ・統計・ログ）
// ---------------------------------------------------------------------------
let state = null;
let loading = null;
let persistTimer = 0;
let cacheDirty = false;

function todayStr() {
  return new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD（ローカル時刻）
}

function emptyStats() {
  return {
    date: todayStr(),
    blockedToday: 0,
    safeToday: 0,
    totalBlocked: 0,
    totalSafe: 0,
    apiCalls: 0,
    cacheHits: 0,
    errors: 0
  };
}

async function loadState() {
  if (state) return state;
  if (!loading) {
    loading = (async () => {
      const d = await chrome.storage.local.get([KEYS.cache, KEYS.stats, KEYS.log]);
      const cache = new Map();
      if (Array.isArray(d[KEYS.cache])) {
        for (const e of d[KEYS.cache]) {
          if (Array.isArray(e) && typeof e[0] === 'string' && e[1]) cache.set(e[0], e[1]);
        }
      }
      state = {
        cache,
        stats: Object.assign(emptyStats(), d[KEYS.stats] || {}),
        log: Array.isArray(d[KEYS.log]) ? d[KEYS.log] : []
      };
      return state;
    })();
  }
  return loading;
}

function schedulePersist(includeCache) {
  if (includeCache) cacheDirty = true;
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = 0;
    if (!state) return;
    const data = { [KEYS.stats]: state.stats, [KEYS.log]: state.log };
    if (cacheDirty) {
      data[KEYS.cache] = [...state.cache.entries()];
      cacheDirty = false;
    }
    try { await chrome.storage.local.set(data); } catch (e) { console.warn('[TrypoGuard] persist failed', e); }
  }, 700);
}

function rollDate() {
  const t = todayStr();
  if (state.stats.date !== t) {
    state.stats.date = t;
    state.stats.blockedToday = 0;
    state.stats.safeToday = 0;
    state.stats.hiddenToday = 0;
    state.stats.reportedToday = 0;
    state.stats.hiddenAllToday = 0;
  }
}

function cacheGet(hash) {
  const v = state.cache.get(hash);
  if (!v) return null;
  state.cache.delete(hash); // LRU: 末尾へ移動
  state.cache.set(hash, v);
  schedulePersist(true);
  return v;
}

function cacheSet(hash, v) {
  state.cache.delete(hash);
  state.cache.set(hash, v);
  while (state.cache.size > CACHE_MAX) {
    state.cache.delete(state.cache.keys().next().value);
  }
  schedulePersist(true);
}

/** 判定結果を統計・ログに記録（画像そのものは保存しない） */
function record(result, source) {
  rollDate();
  const s = state.stats;
  if (source === 'cache') s.cacheHits++;
  if (result.error) {
    s.errors++;
  } else if (result.safe) {
    s.totalSafe++;
    s.safeToday++;
  } else {
    s.totalBlocked++;
    s.blockedToday++;
  }
  state.log.push({
    t: Date.now(),
    safe: !!result.safe,
    reason: String(result.reason || '').slice(0, 120),
    source,
    error: result.error || null
  });
  if (state.log.length > LOG_MAX) state.log.splice(0, state.log.length - LOG_MAX);
  schedulePersist(false);
}

// ---------------------------------------------------------------------------
// 設定（config.json による複数PC一括導入に対応）
// ---------------------------------------------------------------------------
let configChecked = false;

async function importConfigFile() {
  if (configChecked) return;
  configChecked = true;
  try {
    const res = await fetch(chrome.runtime.getURL('config.json'));
    if (!res.ok) return;
    const cfg = await res.json();
    const cur = await chrome.storage.local.get([KEYS.apiKey, KEYS.model]);
    const patch = {};
    if (!cur[KEYS.apiKey] && typeof cfg.geminiApiKey === 'string' && /^[\x21-\x7e]{20,}$/.test(cfg.geminiApiKey.trim())) {
      patch[KEYS.apiKey] = cfg.geminiApiKey.trim();
    }
    if (typeof cfg.geminiFallbackModels === 'string' && cfg.geminiFallbackModels.trim()) {
      const f = await chrome.storage.local.get(KEYS.fallback);
      if (!f[KEYS.fallback]) patch[KEYS.fallback] = cfg.geminiFallbackModels.trim();
    }
    if (!cur[KEYS.model] && typeof cfg.geminiModel === 'string' && cfg.geminiModel.trim()) {
      patch[KEYS.model] = cfg.geminiModel.trim();
    }
    if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  } catch (_) {
    // config.json が無い場合は何もしない（通常運用）
  }
}

function parseModelList(v) {
  return String(v || '')
    .split(/[\s,、]+/)
    .map((x) => x.trim().replace(/^models\//, ''))
    .filter(Boolean);
}

async function getSettings() {
  await importConfigFile();
  const d = await chrome.storage.local.get([KEYS.apiKey, KEYS.model, KEYS.enabled, KEYS.fallback]);
  return {
    apiKey: (d[KEYS.apiKey] || '').trim(),
    model: (d[KEYS.model] || DEFAULT_MODEL).trim().replace(/^models\//, ''),
    fallbackModels: parseModelList(d[KEYS.fallback]),
    enabled: d[KEYS.enabled] !== false
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  const d = await chrome.storage.local.get([KEYS.enabled, KEYS.autoFeedback, KEYS.model, 'autoHideReport']);
  const patch = {};
  if (d[KEYS.enabled] === undefined) patch[KEYS.enabled] = true;
  if (d[KEYS.autoFeedback] === undefined) patch[KEYS.autoFeedback] = true;
  if (d.autoHideReport === undefined) patch.autoHideReport = false;
  if (d[KEYS.model] === undefined) patch[KEYS.model] = DEFAULT_MODEL;
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  configChecked = false;
  await importConfigFile();
});

// ---------------------------------------------------------------------------
// 画像ユーティリティ
// ---------------------------------------------------------------------------
function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

async function sha256Hex(bytes) {
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isAllowedImageUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' &&
      (u.hostname.endsWith('.fbcdn.net') || u.hostname === 'www.facebook.com');
  } catch (_) {
    return false;
  }
}

/** Service Worker 側で画像を取得し、長辺300pxのJPEGに縮小（CORSの影響を受けない） */
async function fetchAndResize(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, { credentials: 'omit', signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    return bytesToBase64(new Uint8Array(await out.arrayBuffer()));
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Gemini API
// ---------------------------------------------------------------------------
/*
 * 思考（thinking）設定の候補。モデル世代ごとに指定方法が違うため、
 * 上から順に試し、HTTP 400 で拒否されたら次の候補に切り替える（結果はモデル毎に記憶）。
 *  - 2.5 系        : thinkingBudget: 0（思考オフ）
 *  - 3 系以降 Flash : thinkingLevel: "minimal" → "low"
 *  - 3 系以降 Pro 等: thinkingLevel: "low"
 *  - 最後の手段    : thinkingConfig を送らない
 */
function thinkingCandidates(model) {
  const m = model.toLowerCase();
  const ver = parseFloat((m.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0');
  if (ver > 0 && ver < 3) {
    return /flash/.test(m) ? [{ thinkingBudget: 0 }, null] : [null];
  }
  if (/flash/.test(m)) return [{ thinkingLevel: 'minimal' }, { thinkingLevel: 'low' }, { thinkingBudget: 0 }, null];
  return [{ thinkingLevel: 'low' }, null];
}

const thinkingChoice = new Map(); // model -> 候補インデックス
let thinkingLoaded = false;

async function getThinkingIndex(model) {
  if (!thinkingLoaded) {
    thinkingLoaded = true;
    try {
      const d = await chrome.storage.local.get('trypoThinkingCompat');
      for (const [k, v] of Object.entries(d.trypoThinkingCompat || {})) thinkingChoice.set(k, v);
    } catch (_) { /* noop */ }
  }
  return thinkingChoice.get(model) || 0;
}

function setThinkingIndex(model, idx) {
  thinkingChoice.set(model, idx);
  chrome.storage.local.set({ trypoThinkingCompat: Object.fromEntries(thinkingChoice) }).catch(() => {});
}

function buildGenerationConfig(thinking) {
  const cfg = {
    temperature: 0,
    // 思考トークンも出力上限に含まれるため余裕を持たせる
    maxOutputTokens: 2048,
    responseMimeType: 'application/json',
    responseSchema: {
      type: 'OBJECT',
      properties: {
        safe: { type: 'BOOLEAN' },
        reason: { type: 'STRING' }
      },
      required: ['safe', 'reason']
    }
  };
  if (thinking) cfg.thinkingConfig = thinking;
  return cfg;
}

class ApiError extends Error {
  constructor(message, status, retryAfterMs) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs || 0;
  }
}

async function postGemini(apiKey, model, body, timeoutMs) {
  const limit = timeoutMs || API_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), limit);
  try {
    const res = await fetch(API_BASE + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try {
        const j = await res.json();
        if (j && j.error && j.error.message) msg += ': ' + j.error.message;
      } catch (_) { /* noop */ }
      const ra = Number(res.headers.get('retry-after'));
      throw new ApiError(msg, res.status, ra > 0 ? ra * 1000 : 0);
    }
    return await res.json();
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e && e.name === 'AbortError') throw new ApiError(`タイムアウト（${Math.round(limit / 1000)}秒以内に応答なし）`, 0);
    throw new ApiError('通信エラー: ' + (e && e.message ? e.message : e), 0);
  } finally {
    clearTimeout(timer);
  }
}

/** モデルに合う思考設定を自動選択して generateContent を呼ぶ */
async function generate(apiKey, model, contents, timeoutMs) {
  const cands = thinkingCandidates(model);
  let idx = Math.min(await getThinkingIndex(model), cands.length - 1);
  for (;;) {
    try {
      const data = await postGemini(apiKey, model, { contents, generationConfig: buildGenerationConfig(cands[idx]) }, timeoutMs);
      if (thinkingChoice.get(model) !== idx) setThinkingIndex(model, idx);
      return data;
    } catch (e) {
      // 思考設定が未対応で 400 になった場合だけ次の候補で再試行
      if (e.status === 400 && idx < cands.length - 1 && cands[idx] && /think/i.test(e.message)) {
        idx++;
        continue;
      }
      throw e;
    }
  }
}

function parseVerdict(data) {
  const cand = data && data.candidates && data.candidates[0];
  const text = cand && cand.content && Array.isArray(cand.content.parts)
    ? cand.content.parts.filter((p) => !p.thought).map((p) => p.text || '').join('')
    : '';
  if (!text) {
    const why = (data && data.promptFeedback && data.promptFeedback.blockReason) ||
      (cand && cand.finishReason) || 'EMPTY';
    if (why === 'MAX_TOKENS' || why === 'EMPTY' || why === 'STOP') {
      // 出力切れ等：判定できていないのでキャッシュせずエラー扱い（非表示のまま再試行）
      throw new ApiError('応答が空でした（' + why + '）', 0);
    }
    // 安全フィルターで応答拒否＝疑わしい画像として扱う
    return { safe: false, reason: 'AIが応答を拒否（' + why + '）' };
  }
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (_) {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return { safe: false, reason: '応答を解析できません' };
    try { obj = JSON.parse(m[0]); } catch (_) { return { safe: false, reason: '応答を解析できません' }; }
  }
  return {
    safe: obj && obj.safe === true, // 厳密に true のときだけ安全
    reason: String((obj && obj.reason) || '')
  };
}

async function judgeImage(apiKey, model, b64, timeoutMs) {
  const contents = [{
    role: 'user',
    parts: [
      { text: PROMPT },
      { inline_data: { mime_type: 'image/jpeg', data: b64 } }
    ]
  }];
  return parseVerdict(await generate(apiKey, model, contents, timeoutMs));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 一時的な障害（混雑・過負荷・制限・タイムアウト・提供終了）かどうか */
function isTransient(e) {
  const st = e && e.status;
  return !st || st === 404 || st === 429 || st === 500 || st === 502 || st === 503 || st === 504;
}

/**
 * メインモデル → 予備モデルの順に判定を試みる。
 * 503/500 等は同じモデルで1回だけ短く再試行してから次のモデルへ。
 * 戻り値: { verdict, model }
 */
async function judgeWithFallback(apiKey, models, b64, timeoutMs) {
  const list = [...new Set(models)];
  let lastErr = null;
  const tried = [];
  for (const model of list) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const verdict = await judgeImage(apiKey, model, b64, timeoutMs);
        return { verdict, model, tried };
      } catch (e) {
        lastErr = e;
        if (!isTransient(e)) throw e; // キー不正などは即終了
        const retrySame = attempt === 0 && e.status >= 500;
        if (retrySame) { await sleep(1500); continue; }
        tried.push(`${model}: ${e.message.slice(0, 60)}`);
        break;
      }
    }
  }
  if (lastErr) lastErr.tried = tried;
  throw lastErr || new ApiError('モデルが指定されていません', 0);
}

/** 利用可能なモデル一覧（generateContent 対応のもの） */
async function listModels(apiKey) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(API_BASE.replace(/models\/$/, 'models') + '?pageSize=1000', {
      headers: { 'x-goog-api-key': apiKey },
      signal: ctrl.signal
    });
    if (!res.ok) throw new ApiError('HTTP ' + res.status, res.status);
    const j = await res.json();
    return (j.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((n) => /^gemini/.test(n) && !/embedding|tts|image|live|audio/i.test(n));
  } catch (e) {
    if (e && e.name === 'AbortError') throw new ApiError('タイムアウト', 0);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// 同時実行数の制御
let active = 0;
const waiters = [];
function acquire() {
  if (active < MAX_CONCURRENT) { active++; return Promise.resolve(); }
  return new Promise((r) => waiters.push(r));
}
function release() {
  const next = waiters.shift();
  if (next) next(); else active--;
}

let cooldownUntil = 0;
const inflight = new Map();

// ---------------------------------------------------------------------------
// 判定メイン
// ---------------------------------------------------------------------------
async function handleClassify(msg) {
  const settings = await getSettings();
  if (!settings.enabled) return { safe: false, reason: 'フィルター無効', error: 'DISABLED', retryable: false };
  if (!settings.apiKey) return { safe: false, reason: 'APIキー未設定', error: 'NO_KEY', retryable: false };

  await loadState();

  let b64 = typeof msg.imageBase64 === 'string' ? msg.imageBase64 : '';
  if (!b64 && typeof msg.imageUrl === 'string') {
    if (!isAllowedImageUrl(msg.imageUrl)) {
      return { safe: false, reason: '許可されていない画像URL', error: 'FETCH_FAILED', retryable: false };
    }
    try {
      b64 = await fetchAndResize(msg.imageUrl);
    } catch (e) {
      const r = { safe: false, reason: '画像取得失敗', error: 'FETCH_FAILED', retryable: true };
      record(r, 'error');
      return r;
    }
  }
  if (!b64) return { safe: false, reason: '画像なし', error: 'FETCH_FAILED', retryable: false };

  let hash;
  try {
    hash = await sha256Hex(base64ToBytes(b64));
  } catch (_) {
    return { safe: false, reason: '画像データ不正', error: 'FETCH_FAILED', retryable: false };
  }

  const hit = cacheGet(hash);
  if (hit) {
    const r = { safe: !!hit.safe, reason: hit.reason || '' };
    record(r, 'cache');
    return Object.assign({ source: 'cache' }, r);
  }

  if (inflight.has(hash)) return inflight.get(hash);

  if (Date.now() < cooldownUntil) {
    return { safe: false, reason: 'API制限中', error: 'RATE_LIMIT', retryable: true, retryAfterMs: cooldownUntil - Date.now() };
  }
  if (waiters.length >= MAX_QUEUE) {
    return { safe: false, reason: '混雑中', error: 'BUSY', retryable: true, retryAfterMs: 5000 };
  }

  const p = (async () => {
    await acquire();
    try {
      rollDate();
      state.stats.apiCalls++;
      const { verdict: v } = await judgeWithFallback(settings.apiKey, [settings.model, ...settings.fallbackModels], b64);
      cacheSet(hash, { safe: v.safe, reason: v.reason, t: Date.now() });
      record(v, 'api');
      return Object.assign({ source: 'api' }, v);
    } catch (e) {
      const status = e && e.status;
      let r;
      if (status === 400 || status === 401 || status === 403) {
        r = { safe: false, reason: 'APIキーまたはモデル設定エラー（' + e.message + '）', error: 'AUTH_ERROR', retryable: false };
      } else if (status === 404) {
        r = { safe: false, reason: 'モデルが見つかりません（' + settings.model + '）', error: 'AUTH_ERROR', retryable: false };
      } else if (status === 503 || status === 500) {
        cooldownUntil = Date.now() + 15000;
        r = { safe: false, reason: 'Gemini混雑中（' + status + '）', error: 'API_ERROR', retryable: true, retryAfterMs: 15000 };
      } else if (status === 429) {
        const wait = Math.max(e.retryAfterMs || 0, 30000);
        cooldownUntil = Date.now() + wait;
        r = { safe: false, reason: 'API利用上限（429）', error: 'RATE_LIMIT', retryable: true, retryAfterMs: wait };
      } else {
        r = { safe: false, reason: String((e && e.message) || 'APIエラー'), error: 'API_ERROR', retryable: true };
      }
      record(r, 'error');
      return r; // エラーはキャッシュしない（常に非表示側）
    } finally {
      release();
    }
  })();

  inflight.set(hash, p);
  p.finally(() => inflight.delete(hash));
  return p;
}

async function handleTestApi(msg) {
  const settings = await getSettings();
  const apiKey = (msg.apiKey || settings.apiKey || '').trim();
  const model = (msg.model || settings.model || DEFAULT_MODEL).trim().replace(/^models\//, '');
  if (!apiKey) return { ok: false, message: 'APIキーが入力されていません。' };

  // ① モデル一覧の取得（通信経路とAPIキーの確認）
  let models = [];
  try {
    models = await listModels(apiKey);
  } catch (e) {
    const st = e && e.status;
    let hint = '';
    if (st === 400 || st === 401 || st === 403) hint = '（APIキーが無効です。AI Studioでキーを確認してください）';
    else if (!st) hint = '（Googleのサーバーに接続できません。社内ネットワーク・プロキシ・セキュリティソフトで generativelanguage.googleapis.com がブロックされていないか確認してください）';
    return { ok: false, message: `① モデル一覧の取得に失敗: ${e.message}${hint}`, models: [] };
  }
  const recommended = recommendModels(models);
  if (models.length && !models.includes(model)) {
    return {
      ok: false,
      message: `① APIキーと通信は正常ですが、モデル「${model}」はこのキーでは使えません。おすすめ: ${recommended.slice(0, 5).join(', ')}`,
      models
    };
  }
  const fallbacks = msg.fallback !== undefined ? parseModelList(msg.fallback) : settings.fallbackModels;
  const unknownFb = fallbacks.filter((f) => models.length && !models.includes(f));
  if (unknownFb.length) {
    return { ok: false, message: `① 予備モデル「${unknownFb.join(', ')}」はこのキーでは使えません。おすすめ: ${recommended.slice(0, 5).join(', ')}`, models };
  }

  // ② 単色の小さな画像で実際の判定経路をテスト（メイン→予備の順）
  const c = new OffscreenCanvas(64, 64);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#4a90d9';
  ctx.fillRect(0, 0, 64, 64);
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  const b64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));

  const started = Date.now();
  try {
    const { verdict: v, model: used, tried } = await judgeWithFallback(apiKey, [model, ...fallbacks], b64, 60000);
    const ms = Date.now() - started;
    let note = '';
    if (used !== model) note += ` ⚠ メインモデルは失敗（${tried.join(' / ')}）し、予備モデル「${used}」で判定しました。混雑が続くならメインと予備を入れ替えてください。`;
    if (ms > API_TIMEOUT_MS) note += ` ⚠ 応答が遅すぎます（本番は${API_TIMEOUT_MS / 1000}秒でタイムアウト）。おすすめ: ${recommended.slice(0, 3).join(', ')}`;
    else if (ms > 8000) note += ' ⚠ 応答がやや遅いため、表示まで時間がかかります。';
    if (!fallbacks.length) note += ` ヒント: 予備モデル（例: ${recommended.filter((m) => m !== model).slice(0, 2).join(', ')}）を設定すると、混雑時に自動で切り替わります。`;
    return {
      ok: true,
      message: `② 判定成功（${used} / ${(ms / 1000).toFixed(1)}秒）テスト画像: safe=${v.safe}「${v.reason}」${note}`,
      models
    };
  } catch (e) {
    const ms = Date.now() - started;
    const busy = e && (e.status === 503 || e.status === 500 || e.status === 429);
    const detail = e && e.tried && e.tried.length ? e.tried.join(' / ') : (e && e.message);
    return {
      ok: false,
      message: `② 判定に失敗（${(ms / 1000).toFixed(1)}秒）: ${detail}。` +
        (busy ? 'Google側の一時的な混雑・利用制限です（設定の誤りではありません）。' : '') +
        `予備モデルに ${recommended.filter((m) => m !== model).slice(0, 2).join(', ')} などを設定して再テストしてください。`,
      models
    };
  }
}

/** フィルター用途に向くモデルを「安定版 flash-lite → 安定版 flash → preview」の順に並べる */
function recommendModels(models) {
  const ok = models.filter((n) => /flash/.test(n) &&
    !/omni|robotics|transcribe|customtools|computer-use|nano-banana|image|tts|live|audio|thinking/i.test(n));
  const ver = (n) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0');
  const rank = (n) => (/preview|exp/.test(n) ? 10 : 0) + (/lite/.test(n) ? 0 : 1) + (/latest/.test(n) ? 0.5 : 0);
  return ok.sort((a, b) => rank(a) - rank(b) || ver(b) - ver(a));
}

// ---------------------------------------------------------------------------
// メッセージ受信
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  // 拡張機能自身（オプション/ポップアップ）と content script 以外は拒否
  if (sender.id !== chrome.runtime.id) return false;

  let task;
  switch (msg.type) {
    case 'classify':
      task = handleClassify(msg);
      break;
    case 'testApi':
      task = handleTestApi(msg);
      break;
    case 'feedbackResult':
      task = (async () => {
        await loadState();
        rollDate();
        const st = state.stats;
        const k = { report: 'reported', hideall: 'hiddenAll', hide: 'hidden', notinterested: 'hidden' }[msg.action] || null;
        if (!k) {
          // 統計に数えない記録（操作の中止など）
        } else if (msg.ok) {
          st[k + 'Total'] = (st[k + 'Total'] || 0) + 1;
          st[k + 'Today'] = (st[k + 'Today'] || 0) + 1;
        } else {
          st[k + 'Failed'] = (st[k + 'Failed'] || 0) + 1;
        }
        state.log.push({
          t: Date.now(), safe: false, source: 'fb',
          reason: ({
            report: 'Facebookへ報告（これを見たくない）',
            hideall: '投稿者の投稿をすべて非表示',
            hide: 'Facebookでリール動画を非表示',
            notinterested: 'Facebookで興味なし／リール動画を非表示',
            skip: 'Facebook操作を中止'
          }[msg.action] || 'Facebook操作') +
            (msg.action === 'skip' ? '' : (msg.ok ? ' 成功' : ' 失敗')) +
            (msg.detail ? '（' + String(msg.detail).slice(0, 300) + '）' : ''),
          error: null
        });
        if (state.log.length > LOG_MAX) state.log.splice(0, state.log.length - LOG_MAX);
        schedulePersist(false);
        return { ok: true };
      })();
      break;
    case 'listModels':
      task = (async () => {
        const s = await getSettings();
        const key = (msg.apiKey || s.apiKey || '').trim();
        if (!key) return { ok: false, message: 'APIキーが入力されていません。', models: [] };
        try { return { ok: true, models: await listModels(key) }; } catch (e) { return { ok: false, message: e.message, models: [] }; }
      })();
      break;
    case 'clearCache':
      task = (async () => {
        await loadState();
        state.cache.clear();
        cacheDirty = true;
        await chrome.storage.local.set({ [KEYS.cache]: [] });
        return { ok: true };
      })();
      break;
    case 'resetStats':
      task = (async () => {
        await loadState();
        state.stats = emptyStats();
        state.log = [];
        await chrome.storage.local.set({ [KEYS.stats]: state.stats, [KEYS.log]: [] });
        return { ok: true };
      })();
      break;
    case 'getInfo':
      task = (async () => {
        await loadState();
        rollDate();
        const s = await getSettings();
        return {
          enabled: s.enabled,
          hasKey: !!s.apiKey,
          model: s.model,
          cacheSize: state.cache.size,
          stats: state.stats,
          log: state.log.slice(-100)
        };
      })();
      break;
    default:
      return false;
  }

  task
    .then((r) => sendResponse(r))
    .catch((e) => sendResponse({ safe: false, ok: false, error: 'INTERNAL', reason: String(e), message: String(e) }));
  return true; // 非同期応答
});
