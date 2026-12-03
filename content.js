/*
 * Trypo Guard - content script (document_start)
 *
 * 1. MutationObserver でタイムラインを監視し、リール関連のメディア要素を検出
 * 2. IntersectionObserver で画面に近づいた要素だけを判定（API節約）
 * 3. 画像を取得 → 長辺300pxのJPEG(Base64)に縮小 → background.js へ送信
 * 4. safe:true なら .trypo-safe-verified を付与して表示、safe:false なら非表示維持＋「興味なし」自動操作
 */
(() => {
  'use strict';
  if (window.__trypoGuardLoaded) return;
  window.__trypoGuardLoaded = true;

  // ---- セレクタ定義（content.css と揃えること） --------------------------
  const SAFE = 'trypo-safe-verified';
  const BLOCKED = 'trypo-blocked';
  const MEDIA = 'img, video, image, [style*="background-image"]';
  const SCOPES = [
    'a[href*="/reel/"]',
    'a[href*="/reels/"]',
    'div[role="article"]:has(a[href*="/reel/"])',
    'div[role="article"]:has(a[href*="/reels/"])',
    '[aria-label*="リール"]',
    '[aria-label*="Reels"]',
    '[aria-label*="reels"]',
    '[data-trypo-shelf]'          // content.js が検出したリールのカルーセル（棚）全体
  ].join(', ');
  const SCOPED_MEDIA = `:is(${SCOPES}) :is(${MEDIA})`;
  const REEL_PAGE_MEDIA = `[role="main"] :is(${MEDIA})`;
  const UNIT = 'a[href*="/reel/"], a[href*="/reels/"]';

  const SMALL_PX = 64;           // これ以下のアイコン・アバターはAPIに送らず安全扱い
  const MAX_EDGE = 300;          // 送信画像の長辺
  const JPEG_QUALITY = 0.8;
  const RETRY_DELAYS = [8000, 30000, 90000, 180000];

  const root = document.documentElement;

  // ---- 状態 ----------------------------------------------------------------
  let enabled = true;            // 設定読込前は「有効」＝遮断優先
  let autoFeedback = true;
  let isReelPage = false;
  let lastPath = '';
  let contentFetchBlocked = false; // ページ側fetchがCORSで失敗したら以後はbackgroundに任せる

  const observed = new WeakSet();
  const verdictBySrc = new Map();      // セッション内キャッシュ key -> {safe, reason}
  const waitingForKey = new Set();     // APIキー未設定/認証エラーで止まっている要素
  const blockedPaths = new Set();      // 危険と判定された画像のURLパス（どこに再表示されても隠す）
  const shelfChecked = new WeakSet();

  // ---- ユーティリティ ------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function sendMessage(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch (_) {
      // 拡張機能の再読み込み後など（Extension context invalidated）
      return Promise.resolve(null);
    }
  }

  function updateReelPage() {
    const p = location.pathname;
    if (p === lastPath) return;
    lastPath = p;
    isReelPage = /^\/(reel|reels)(\/|$)/.test(p);
    root.classList.toggle('trypo-reel-page', isReelPage);
  }

  function isTarget(el) {
    try {
      return el.matches(SCOPED_MEDIA) || (isReelPage && el.matches(REEL_PAGE_MEDIA));
    } catch (_) {
      return false;
    }
  }

  function rememberVerdict(key, v) {
    verdictBySrc.set(key, v);
    if (verdictBySrc.size > 3000) {
      verdictBySrc.delete(verdictBySrc.keys().next().value);
    }
  }

  /** 画像URLを比較用のキーに（fbcdn はサイズ等のクエリが変わっても同じ画像なのでパスで比較） */
  function pathKey(url) {
    if (!url) return '';
    try {
      const u = new URL(url, location.href);
      if (u.protocol === 'data:' || u.protocol === 'blob:') return url;
      return u.hostname.replace(/^scontent[^.]*\./, 'scontent.') + u.pathname;
    } catch (_) {
      return url;
    }
  }

  function rawUrlOf(el) {
    const tag = el.localName;
    // src 差し替え直後は currentSrc が旧画像を指すため、src 属性を優先する
    if (tag === 'img') return el.getAttribute('src') ? el.src : (el.currentSrc || '');
    if (tag === 'video') return el.poster || el.getAttribute('poster') || '';
    if (tag === 'image') return el.getAttribute('href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
    const m = ((el.style && el.style.backgroundImage) || '').match(/url\(\s*["']?(.*?)["']?\s*\)/);
    return m ? m[1] : '';
  }

  /** 危険判定済みの画像なら即座に（描画前に）完全不可視にする */
  function applySticky(el) {
    if (!blockedPaths.size || el.nodeType !== 1) return false;
    const key = pathKey(rawUrlOf(el));
    if (key && blockedPaths.has(key)) {
      el.classList.add(BLOCKED);
      el.classList.remove(SAFE);
      el.setAttribute('data-trypo-checked', 'blocked');
      rememberReelVerdict(el, false);
      const info = getSource(el);
      if (info) el.__trypoKey = info.key;
      reblurUnitsFrom(el);
      return true;
    }
    return false;
  }

  function applyStickyIn(node) {
    if (!blockedPaths.size || node.nodeType !== 1) return;
    if (node.matches(MEDIA)) applySticky(node);
    for (const m of node.querySelectorAll(MEDIA)) applySticky(m);
  }

  /**
   * リールのカルーセル（棚）を検出して data-trypo-shelf を付ける。
   * 非表示操作後に作り直されたタイル（/reel/ リンクを持たない）も、棚の中なら判定対象・遮断対象になる。
   */
  function markShelves() {
    for (const a of document.querySelectorAll(UNIT)) {
      if (shelfChecked.has(a)) continue;
      shelfChecked.add(a);
      if (a.closest('[data-trypo-shelf]')) continue;
      let node = a.parentElement;
      for (let i = 0; i < 15 && node && node !== document.body; i++) {
        if (node.matches('[role="feed"], [role="main"]')) break;
        if (countReels(node) > 1) {
          // 複数の投稿をまたぐ領域（フィード全体など）は棚とみなさない
          if (!node.querySelector('div[role="article"]')) node.setAttribute('data-trypo-shelf', '');
          break;
        }
        if (node.matches('div[role="article"]')) break; // リール1本だけの通常投稿
        node = node.parentElement;
      }
    }
  }

  /**
   * 「リール動画が非表示になりました」等の表示を含むタイルを検出し、
   * その中の画像・動画・背景画像を判定なしで常に完全不可視にする（data-trypo-hidden-tile）。
   * Facebook はこの表示の背景に元のサムネイル（暗く加工した別画像の場合あり）を使うため。
   */
  const HIDDEN_TILE_TEXT = /非表示になりました|非表示にしました|was hidden|been hidden|You hid this/i;

  function markHiddenTilesIn(root) {
    if (!root) return;
    if (root.nodeType === 3) root = root.parentElement;
    if (!root || root.nodeType !== 1) return;
    const tc = root.textContent;
    if (!tc || !HIDDEN_TILE_TEXT.test(tc)) return;
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = tw.nextNode())) {
      if (!HIDDEN_TILE_TEXT.test(n.nodeValue)) continue;
      let node = n.parentElement;
      for (let i = 0; i < 10 && node && node !== document.body; i++) {
        if (node.hasAttribute('data-trypo-hidden-tile')) break;
        if (node.matches('[role="feed"], [role="main"], [data-trypo-shelf], [role="dialog"]') || countReels(node) > 1) break;
        if (node.querySelector('img, video, image, canvas, [style*="background-image"]') ||
            /url\(/.test((node.style && node.style.backgroundImage) || '')) {
          node.setAttribute('data-trypo-hidden-tile', '');
          break;
        }
        node = node.parentElement;
      }
    }
  }

  /** 要素から判定対象の画像ソースを取り出す */
  function getSource(el) {
    const tag = el.localName;
    if (tag === 'img') {
      const key = el.getAttribute('src') ? el.src : el.currentSrc;
      if (!key) return null;
      return { kind: 'url', url: el.currentSrc || el.src, key: 'img:' + key };
    }
    if (tag === 'video') {
      const poster = el.getAttribute('poster');
      if (poster) return { kind: 'url', url: el.poster || poster, key: 'poster:' + poster };
      const src = el.currentSrc || el.src || el.getAttribute('src') || '';
      if (!src) return null; // 何も映していない空の動画（再生開始時に判定する）
      return { kind: 'video', url: null, key: 'video:' + src };
    }
    if (tag === 'image') {
      const href = el.getAttribute('href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (!href) return null;
      let url = href;
      try { url = new URL(href, location.href).href; } catch (_) { /* noop */ }
      return { kind: 'url', url, key: 'svg:' + url };
    }
    // background-image
    const bg = (el.style && el.style.backgroundImage) || '';
    const m = bg.match(/url\(\s*["']?(.*?)["']?\s*\)/);
    if (!m || !m[1]) return { kind: 'nobg', url: null, key: 'nobg' };
    let url = m[1];
    try { url = new URL(url, location.href).href; } catch (_) { /* noop */ }
    return { kind: 'url', url, key: 'bg:' + url };
  }

  function isSmall(el) {
    const r = el.__trypoRect || el.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0 && r.width <= SMALL_PX && r.height <= SMALL_PX) return true;
    if (el.localName === 'img' && el.complete && el.naturalWidth > 0 &&
        el.naturalWidth <= SMALL_PX && el.naturalHeight <= SMALL_PX) return true;
    return false;
  }

  /** URLもポスターも無い（何も映していない）動画要素 */
  function isEmptyVideo(m) {
    return m.localName === 'video' && !m.getAttribute('poster') && !(m.currentSrc || m.src || m.getAttribute('src'));
  }

  // ---- カード（ユニット）の表示制御 -----------------------------------------
  /**
   * カード（リンク）を表示してよいかの判定で数えるメディア。
   * 何も映さないもの（空の動画・画像なしの背景・非表示の要素）は数えない。
   * ※数えない要素も、要素ごとのCSSで判定まで個別に不可視になっている。
   */
  function countsForUnit(m) {
    if (m.classList.contains(SAFE)) return true;
    if (m.localName === 'video') return !!getSource(m) && m.getClientRects().length > 0;
    const info = getSource(m);
    if (!info || info.kind === 'nobg') return false;
    return m.getClientRects().length > 0;
  }

  function evaluateUnit(u) {
    const media = [...u.querySelectorAll(MEDIA)].filter(countsForUnit);
    let allSafe = media.length > 0;
    for (const m of media) {
      if (!m.classList.contains(SAFE)) { allSafe = false; break; }
    }
    u.classList.toggle(SAFE, allSafe);
  }

  function evaluateUnitsFrom(el) {
    let u = el.closest(UNIT);
    while (u) {
      evaluateUnit(u);
      u = u.parentElement ? u.parentElement.closest(UNIT) : null;
    }
  }

  function reblurUnitsFrom(el) {
    let u = el.closest(UNIT);
    while (u) {
      u.classList.remove(SAFE);
      u = u.parentElement ? u.parentElement.closest(UNIT) : null;
    }
  }

  /** 要素が属するリール1本分の枠（リンクの外側にある再生用動画も含む） */
  function tileOf(el) {
    const u = el.closest(UNIT);
    let n = u || el.parentElement;
    let found = u || null;
    for (let i = 0; n && i < 12; i++, n = n.parentElement) {
      if (n.matches('[role="feed"], [role="main"], [role="article"], [data-trypo-shelf], body')) break;
      const c = countReels(n);
      if (c > 1) break;
      if (c === 1) found = n; // リール1本だけを含む最も外側の枠
    }
    return found;
  }

  // 診断用の動作記録（ポップアップの「診断情報をコピー」で取得）
  const debugLog = [];
  function dbg(el, msg) {
    try {
      const t = el && tileOf(el);
      debugLog.push([Math.round(performance.now()), msg, el ? el.localName : '', t ? singleReelId(t) : '', el ? shortSrc(el) : ''].join(' | '));
      if (debugLog.length > 300) debugLog.shift();
    } catch (_) { /* noop */ }
  }
  function shortSrc(el) {
    let u = el.localName === 'video' ? (el.currentSrc || el.getAttribute('src') || '') : rawUrlOf(el);
    if (el.localName === 'video' && !u && el.srcObject) u = 'srcObject';
    return u.startsWith('blob:') ? 'blob' : (u.split('?')[0].split('/').pop() || '');
  }

  function markSafe(el) {
    el.classList.add(SAFE);
    el.setAttribute('data-trypo-checked', 'safe');
    evaluateUnitsFrom(el);
    wakeWaitingVideos(el);
  }

  function markBlocked(el, state) {
    el.classList.remove(SAFE);
    el.setAttribute('data-trypo-checked', state);
    reblurUnitsFrom(el);
    if (state === 'blocked') wakeWaitingVideos(el);
  }

  /** サムネイルの判定が出たら、同じリールで判定待ちのプレビュー動画を再処理する */
  function wakeWaitingVideos(el) {
    if (el.localName === 'video') return;
    const tile = tileOf(el);
    if (!tile) return;
    // 判定待ちの動画に加え、枠の中身が別のリールに入れ替わった場合に備えて、引き継ぎ判定の動画も再処理する
    for (const v of tile.querySelectorAll('video[data-trypo-checked]')) {
      if (v.getAttribute('data-trypo-checked') === 'pending') continue;
      delete v.__trypoKey;
      processMedia(v);
    }
  }

  /** リールIDごとのサムネイル判定（プレビュー動画の判定に使う。ページ表示中のみ） */
  const reelVerdict = new Map();
  function rememberReelVerdict(el, safe) {
    if (el.localName === 'video') return;
    const tile = tileOf(el);
    const id = tile && singleReelId(tile);
    if (!id) return;
    if (!safe) reelVerdict.set(id, false);
    else if (reelVerdict.get(id) !== false) reelVerdict.set(id, true);
    if (reelVerdict.size > 3000) reelVerdict.delete(reelVerdict.keys().next().value);
  }

  function resetElement(el) {
    el.classList.remove(SAFE);
    el.classList.remove(BLOCKED);
    el.removeAttribute('data-trypo-checked');
    delete el.__trypoKey;
    reblurUnitsFrom(el);
  }

  // ---- 画像取得・縮小 --------------------------------------------------------
  function drawToBase64(source, w, h) {
    if (!w || !h) throw new Error('no size');
    const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(source, 0, 0, cw, ch);
    // 汚染されたcanvasの場合ここで SecurityError が投げられる
    const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    return dataUrl.slice(dataUrl.indexOf(',') + 1);
  }

  async function fetchToBase64(url) {
    const res = await fetch(url, { credentials: 'omit', mode: 'cors', cache: 'force-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    try {
      return drawToBase64(bmp, bmp.width, bmp.height);
    } finally {
      bmp.close();
    }
  }

  function waitEvent(target, name, timeout) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        target.removeEventListener(name, onEv);
        clearTimeout(t);
        resolve(ok);
      };
      const onEv = () => finish(true);
      const t = setTimeout(() => finish(false), timeout);
      target.addEventListener(name, onEv, { once: true });
    });
  }

  async function captureVideoFrame(video) {
    if (video.readyState < 2) {
      const ok = await waitEvent(video, 'loadeddata', 10000);
      if (!ok) throw new Error('video not ready');
    }
    return drawToBase64(video, video.videoWidth, video.videoHeight);
  }

  /** 画像を取得して background に判定を依頼する */
  async function classify(el, info) {
    let b64 = null;

    if (info.kind === 'url' && info.url) {
      const isData = info.url.startsWith('data:') || info.url.startsWith('blob:');
      if (isData || !contentFetchBlocked) {
        try {
          b64 = await fetchToBase64(info.url);
        } catch (e) {
          if (!isData && e instanceof TypeError) contentFetchBlocked = true; // CORS等
        }
      }
    }
    if (!b64 && el.localName === 'img' && el.complete && el.naturalWidth > 0) {
      try { b64 = drawToBase64(el, el.naturalWidth, el.naturalHeight); } catch (_) { /* tainted */ }
    }
    if (!b64 && info.kind === 'video') {
      try { b64 = await captureVideoFrame(el); } catch (_) { /* tainted / not ready */ }
    }

    let msg = null;
    if (b64) {
      msg = { type: 'classify', imageBase64: b64 };
    } else if (info.url && /^https:\/\//.test(info.url)) {
      // CORSで取れない場合は host_permissions を持つ Service Worker 側で取得・縮小
      msg = { type: 'classify', imageUrl: info.url };
    }
    if (!msg) return { safe: false, reason: '画像を取得できませんでした', error: 'FETCH_FAILED', retryable: true };

    const res = await sendMessage(msg);
    if (!res) return { safe: false, reason: '拡張機能と通信できません', error: 'EXT_ERROR', retryable: true };
    return res;
  }

  // ---- メイン処理 ------------------------------------------------------------
  async function processMedia(el) {
    if (!enabled || !el.isConnected) return;
    if (!isTarget(el)) return;

    let info = getSource(el);
    if (!info) {
      // 空の動画：同じリールのサムネイルが安全なら表示を許可（再生開始時は再判定される）
      if (el.localName === 'video') info = { kind: 'video', url: null, key: 'video:empty' };
      else return; // src 未設定。属性変化で再度呼ばれる
    }
    if (el.__trypoKey === info.key) return; // 処理中 or 処理済み（重複防止）
    el.__trypoKey = info.key;
    el.setAttribute('data-trypo-checked', 'pending');

    if (info.kind === 'nobg') { markSafe(el); return; } // グラデーション等で画像なし
    if (applySticky(el)) { markBlocked(el, 'blocked'); return; } // 危険判定済みの画像の再表示
    if (el.closest('[data-trypo-hidden-tile]')) { markBlocked(el, 'blocked'); return; } // 非表示済みタイルの背景
    if (isSmall(el)) { markSafe(el); return; }

    if (el.localName === 'img' && !el.complete) {
      await waitEvent(el, 'load', 15000);
      if (el.__trypoKey !== info.key) return;
      if (isSmall(el)) { markSafe(el); return; }
    }
    if (el.localName === 'img') {
      // src差し替え直後は currentSrc が旧画像を指しているため、読込完了後に取り直す
      info.url = el.currentSrc || el.src;
      if (el.getAttribute('src') && el.currentSrc && !el.srcset && el.currentSrc !== el.src) info.url = el.src;
    }

    // リールのプレビュー動画（マウスを乗せると再生されるもの）：
    // 同じリールのサムネイルの判定に従い、API には送らない
    if (info.kind === 'video') {
      const tile = tileOf(el);
      if (tile) {
        const thumbs = [...tile.querySelectorAll('img, image, [style*="background-image"]')].filter((t) => !isSmall(t));
        if (thumbs.some((t) => t.getAttribute('data-trypo-checked') === 'blocked')) { dbg(el, 'video:thumb-blocked'); markBlocked(el, 'blocked'); return; }
        if (thumbs.length && thumbs.every((t) => t.classList.contains(SAFE))) { dbg(el, 'video:inherit-safe'); markSafe(el); return; }
        const v = reelVerdict.get(singleReelId(tile));
        if (v === false) { dbg(el, 'video:reel-blocked'); markBlocked(el, 'blocked'); return; }
        if (v === true && !thumbs.some((t) => !t.classList.contains(SAFE) && t.getAttribute('data-trypo-checked'))) {
          dbg(el, 'video:reel-safe'); markSafe(el); return;
        }
        // サムネイルの判定待ち：判定が出たら wakeWaitingVideos で再開する
        dbg(el, 'video:wait');
        el.setAttribute('data-trypo-checked', 'wait');
        return;
      }
      if (info.key === 'video:empty') { el.setAttribute('data-trypo-checked', 'wait'); return; }
    }

    const cached = verdictBySrc.get(info.key);
    // ページ内キャッシュによる判定は Facebook 操作のきっかけにしない（fromPageCache）
    const res = cached ? Object.assign({ fromPageCache: true }, cached) : await classify(el, info);
    if (el.__trypoKey !== info.key) return; // 判定中に src が差し替わった

    dbg(el, 'verdict:' + (res && res.error ? 'error ' + res.error : res && res.safe ? 'safe' : 'blocked') + (cached ? ' (page-cache)' : ''));
    applyVerdict(el, res, info.key);
  }

  function applyVerdict(el, res, key) {
    if (res && res.safe === true && !res.error) {
      rememberVerdict(key, { safe: true, reason: res.reason || '' });
      rememberReelVerdict(el, true);
      el.__trypoRetry = 0;
      markSafe(el);
      return;
    }

    if (res && res.error) {
      markBlocked(el, 'error');
      if (res.error === 'NO_KEY' || res.error === 'AUTH_ERROR' || res.error === 'DISABLED') {
        waitingForKey.add(el);
      } else if (res.retryable !== false) {
        scheduleRetry(el, key, res.retryAfterMs);
      }
      return;
    }

    // safe:false（明確な判定）
    rememberVerdict(key, { safe: false, reason: (res && res.reason) || '' });
    rememberReelVerdict(el, false);
    markBlocked(el, 'blocked');
    const pk = pathKey(rawUrlOf(el));
    if (pk) {
      blockedPaths.add(pk);
      el.classList.add(BLOCKED);
      if (blockedPaths.size > 5000) blockedPaths.delete(blockedPaths.values().next().value);
      applyStickyIn(document.documentElement); // 既に別の場所に出ている同じ画像も隠す
    }
    if (!res.fromPageCache && (res.source === 'api' || res.source === 'cache')) queueFeedback(el, key);
  }

  function scheduleRetry(el, key, retryAfterMs) {
    const n = el.__trypoRetry || 0;
    if (n >= RETRY_DELAYS.length) return; // 諦めて非表示のまま
    el.__trypoRetry = n + 1;
    const delay = Math.max(RETRY_DELAYS[n], retryAfterMs || 0);
    setTimeout(() => {
      if (!el.isConnected || el.__trypoKey !== key) return;
      delete el.__trypoKey;
      if (el.__trypoVisible) processMedia(el);
    }, delay);
  }

  function retryWaitingForKey() {
    for (const el of waitingForKey) {
      waitingForKey.delete(el);
      if (!el.isConnected) continue;
      delete el.__trypoKey;
      el.__trypoRetry = 0;
      if (el.__trypoVisible) processMedia(el);
    }
  }

  // ---- 監視 ------------------------------------------------------------------
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const el = e.target;
      el.__trypoVisible = e.isIntersecting;
      if (e.isIntersecting) {
        el.__trypoRect = e.boundingClientRect;
        processMedia(el);
      }
    }
  }, { rootMargin: '1200px 0px 1200px 0px' });

  let scanTimer = 0;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => { scanTimer = 0; scan(); }, 80);
  }

  function scan() {
    updateReelPage();
    if (!enabled) return;
    try {
      markShelves();
      for (const sh of document.querySelectorAll('[data-trypo-shelf]')) markHiddenTilesIn(sh);
    } catch (_) { /* noop */ }
    let list;
    try {
      list = document.querySelectorAll(isReelPage ? `${SCOPED_MEDIA}, ${REEL_PAGE_MEDIA}` : SCOPED_MEDIA);
    } catch (_) {
      return;
    }
    for (const el of list) {
      if (observed.has(el)) continue;
      observed.add(el);
      // 空のプレビュー動画（マウスを乗せた時に追加される）でカードを隠さない
      if (!el.classList.contains(SAFE)) evaluateUnitsFrom(el);
      io.observe(el);
    }
    // 掃除
    for (const el of waitingForKey) if (!el.isConnected) waitingForKey.delete(el);
  }

  function onAttributeMutation(m) {
    const el = m.target;
    if (el.nodeType !== 1) return;
    const name = m.attributeName;
    if (name !== 'href' && applySticky(el)) return;

    // リンク先が変わったカードは再評価
    if (name === 'href' && el.localName === 'a') {
      if (el.classList.contains(SAFE)) evaluateUnit(el);
      scheduleScan();
      return;
    }

    if (el.__trypoKey !== undefined || el.classList.contains(SAFE)) {
      // 判定済み/判定中の要素で画像が差し替わった → 即座に再遮断（描画前に実行される）
      const info = getSource(el);
      if (info && info.key === el.__trypoKey) return;
      dbg(el, 'changed:' + name);
      resetElement(el);
      el.__trypoRetry = 0;
      if (!info) evaluateUnitsFrom(el); // 空になった（例：プレビュー動画の停止）
      if (el.__trypoVisible) processMedia(el);
      return;
    }
    // 監視中で未判定の要素に画像URLが入った（例：空の動画に再生URLが入った）
    if (el.__trypoVisible && (name === 'src' || name === 'poster' || name === 'style')) {
      processMedia(el);
    }

    if (name === 'src' || name === 'poster' || name === 'href' ||
        (name === 'style' && el.style && el.style.backgroundImage.includes('url('))) {
      scheduleScan();
    }
  }

  const mo = new MutationObserver((mutations) => {
    let needScan = false;
    const touched = new Set();
    for (const m of mutations) {
      if (m.type === 'childList') {
        // プレビュー動画などが取り除かれたら、残ったメディアでカードを再評価
        if (m.removedNodes.length && m.target.nodeType === 1 && m.target.closest(UNIT)) {
          for (const n of m.removedNodes) {
            if (n.nodeType === 1 && (n.matches(MEDIA) || n.querySelector(MEDIA))) { evaluateUnitsFrom(m.target); break; }
          }
        }
        if (m.addedNodes.length) {
          needScan = true;
          // 危険判定済みの画像が再挿入されたら、描画前にその場で隠す
          if (blockedPaths.size) for (const n of m.addedNodes) applyStickyIn(n);
          // リール内に再生用の動画が追加されたら、描画前にサムネイルの判定を引き継ぐ（ちらつき防止）
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1) continue;
            const vids = n.localName === 'video' ? [n] : n.querySelectorAll('video');
            for (const v of vids) {
              if (tileOf(v)) { v.__trypoVisible = true; processMedia(v); }
            }
          }
          // 「非表示になりました」タイルは描画前にその場で不可視化
          for (const n of m.addedNodes) {
            const host = n.nodeType === 1 ? n : n.parentElement;
            if (host && host.closest && host.closest('[data-trypo-shelf], div[role="article"]')) markHiddenTilesIn(n);
          }
        }
      } else if (m.type === 'attributes') {
        onAttributeMutation(m);
        if (m.attributeName !== 'href' && m.target.nodeType === 1) {
          const u = m.target.closest(UNIT);
          if (u) touched.add(m.target);
        }
      }
    }
    // 属性の変化（ホバー時の一時的なスタイル等）があったカードは、描画前に中身から表示状態を再計算
    for (const el of touched) if (el.isConnected) evaluateUnitsFrom(el);
    if (location.pathname !== lastPath) needScan = true;
    if (needScan) scheduleScan();
  });

  mo.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['src', 'srcset', 'poster', 'href', 'style']
  });

  updateReelPage();
  setInterval(() => {
    scan();
    // カードの表示状態を中身から再計算（ホバー時の一時的な要素などで隠れたままになるのを防ぐ）
    if (enabled) for (const u of document.querySelectorAll(UNIT)) evaluateUnit(u);
  }, 3000); // 取りこぼし対策の保険

  // ---- 診断情報（ポップアップの「診断情報をコピー」から呼ばれる） ----------
  function collectDiag() {
    const out = { t: Math.round(performance.now()), url: location.pathname, enabled, shelves: [] };
    const style = (e) => { const cs = getComputedStyle(e); return cs.opacity + '/' + cs.visibility + '/' + (cs.filter === 'none' ? '' : 'blur') + '/' + cs.display; };
    for (const sh of document.querySelectorAll('[data-trypo-shelf]')) {
      const r = sh.getBoundingClientRect();
      if (r.bottom < -200 || r.top > innerHeight + 200) continue; // 画面付近のカルーセルだけ
      const tiles = [];
      const seen = new Set();
      for (const a of sh.querySelectorAll(UNIT)) {
        const tile = tileOf(a) || a;
        if (seen.has(tile)) continue;
        seen.add(tile);
        const tr = tile.getBoundingClientRect();
        const anchors = [...tile.querySelectorAll(UNIT)].concat(tile.matches(UNIT) ? [tile] : []);
        const media = [...tile.querySelectorAll('img, video, image, canvas, [style*="background-image"]')].map((m) => {
          const mr = m.getBoundingClientRect();
          const o = { tag: m.localName, inLink: !!m.closest(UNIT), state: m.getAttribute('data-trypo-checked') || '', cls: [...m.classList].filter((c) => c.startsWith('trypo')).join(','),
            css: style(m), size: Math.round(mr.width) + 'x' + Math.round(mr.height), src: shortSrc(m), vis: !!m.__trypoVisible, key: m.__trypoKey ? String(m.__trypoKey).slice(0, 14) : '' };
          if (m.localName === 'video') { o.ready = m.readyState; o.paused = m.paused; o.srcObj = !!m.srcObject; }
          if (m.localName === 'img') o.fbStyle = (m.getAttribute('style') || '').slice(0, 60);
          return o;
        });
        tiles.push({ reel: singleReelId(tile), x: Math.round(tr.left), w: Math.round(tr.width), hiddenTile: !!tile.closest('[data-trypo-hidden-tile]') || !!tile.querySelector('[data-trypo-hidden-tile]'),
          links: anchors.map((x) => style(x) + (x.classList.contains(SAFE) ? ' SAFE' : '')), media });
      }
      out.shelves.push(tiles);
    }
    out.reelVerdict = [...reelVerdict].slice(-30);
    out.events = debugLog.slice(-120);
    return out;
  }
  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'diag') {
        try { sendResponse({ ok: true, data: collectDiag() }); } catch (e) { sendResponse({ ok: false, error: String(e) }); }
      }
    });
  } catch (_) { /* noop */ }

  // ---- 自動フィードバック ----------------------------------------------------
  // 危険判定されたカードに対し、設定に応じて次の順で Facebook の操作をベストエフォートで実行する：
  //   ① 「興味なし」          （設定: autoFeedback）
  //   ② 「リールを非表示」     （設定: autoHideReport）
  //   ③ 「報告する」→「暴力的、不快、または悪意があるコンテンツ」（設定: autoHideReport）
  // Facebook の画面構成や表示言語が変わった場合は、下の正規表現を調整してください。
  const MORE_LABEL = /アクション|その他|オプション|メニュー|More|Actions|options/i;

  // ① 興味なし（従来機能）
  const NOT_INTERESTED_PRIORITY = [
    /興味なし|興味がない|Not interested/i,
    /リール(動画)?を非表示|Hide reel/i,
    /投稿を非表示|Hide post/i,
    /^非表示$|^Hide$/i
  ];
  // ② 非表示
  const HIDE_PRIORITY = [
    /リール(動画)?を非表示|Hide reel/i,
    /投稿を非表示|Hide post/i,
    /^非表示(にする)?$|^Hide$/i
  ];
  // メニュー内で絶対に押さない項目（①②用）
  const MENU_EXCLUDE = /報告|通報|Report|すべて|全て|all |フォロー|follow|一時停止|Snooze|ブロック|Block|保存|Save|リンク|link|通知|notification|埋め込み|Embed/i;

  // ③ 報告
  const REPORT_ITEM = /^(リール動画|リール|投稿|動画)?を?(報告|通報)(する)?$|^Report( reel| post| video)?$|リール(動画)?を報告|投稿を報告|動画を報告/i;
  // 報告画面で選ぶ理由：「これを見たくない」
  // （違反の申告ではなく「自分は見たくない」ことを伝える正規の選択肢。虚偽の違反申告はしない）
  const REPORT_REASON = /^これを見たくない$|見たくない|^I don'?t want to see (this|it)$/i;
  // 投稿者の「○○さんの投稿をすべて非表示にする」
  const HIDE_ALL = /投稿をすべて非表示|すべて非表示にする|Hide all (posts )?from/i;
  // 「○○さんの投稿を非表示にしますか？」の確認ボタン
  const HIDE_ALL_CONFIRM = /^(非表示にする|Hide)$/i;
  const REPORT_SUBMIT = /^(送信|送信する|次へ|続行|Submit|Next|Continue)$/i;
  const REPORT_DONE = /^(完了|閉じる|OK|Done|Close)$/i;
  // 報告ダイアログで絶対に押さない項目（ブロック・フォロー解除・キャンセル等）
  const DIALOG_EXCLUDE = /ブロック|Block|フォロー|follow|友達|friend|キャンセル|Cancel|戻る|Back|元に戻す|取り消す|Undo|削除|Delete|StopNCII|スヌーズ|一時停止|Snooze|コンテンツ設定|Content (settings|preferences)|ヘルプ|Help|詳しくはこちら|Learn more|違法な|フォームに入力/i;

  const FEEDBACK_INTERVAL_MS = 5000;   // カード間の待ち時間
  const FEEDBACK_MAX_PER_HOUR = 40;    // 1時間あたりの最大処理カード数（アカウント保護のため）

  const feedbackQueue = [];
  let feedbackBusy = false;
  let feedbackHistory = [];
  let autoHideReport = false;

  function textOf(node) {
    return (node.innerText || node.textContent || '').trim().split('\n')[0].trim();
  }

  function isVisible(node) {
    if (!node || !node.isConnected) return false;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /** リンクからリールIDを取り出す */
  function reelIdOf(a) {
    const m = (a.getAttribute('href') || '').match(/\/reels?\/([^/?#]+)/);
    return m ? m[1] : null;
  }

  /** 要素内に含まれるリールの種類（ID）数 */
  function countReels(node) {
    const ids = new Set();
    for (const a of node.querySelectorAll(UNIT)) {
      const id = reelIdOf(a);
      if (id) ids.add(id);
      if (ids.size > 1) break;
    }
    if (node.matches && node.matches(UNIT)) {
      const id = reelIdOf(node);
      if (id) ids.add(id);
    }
    return ids.size;
  }

  /**
   * 操作対象のカードを探す。
   * 「リールを1本だけ含む最小の枠」の中にある縦3点（⋮）ボタンを使う。
   * カルーセル全体（複数のリールを含む枠）の「…」は絶対に使わない。
   */
  function findCard(el) {
    let node = el.closest(UNIT) || el;
    for (let i = 0; i < 12 && node && node !== document.body; i++) {
      if (countReels(node) > 1) return null; // カルーセル階層に到達：個別ボタンが見つからなかった
      if (findMoreButton(node)) return node;
      node = node.parentElement;
    }
    return null;
  }

  function findMoreButton(card) {
    const candidates = card.querySelectorAll('[aria-haspopup="menu"], [role="button"][aria-label]');
    let loose = null;
    for (const b of candidates) {
      const label = b.getAttribute('aria-label') || '';
      if (/コメント|comment|いいね|Like|シェア|Share|音|ミュート|Mute|再生|Play|一時停止|Pause/i.test(label)) continue;
      if (MORE_LABEL.test(label)) return b;
      // ラベルが無い／独自ラベルでもメニューを開くボタンなら候補にする（リールのタイル内の⋮ボタン）
      if (!loose && b.getAttribute('aria-haspopup') === 'menu') loose = b;
    }
    return loose;
  }

  function realClick(node) {
    const opts = { bubbles: true, cancelable: true, view: window };
    try {
      node.dispatchEvent(new PointerEvent('pointerdown', opts));
      node.dispatchEvent(new MouseEvent('mousedown', opts));
      node.dispatchEvent(new PointerEvent('pointerup', opts));
      node.dispatchEvent(new MouseEvent('mouseup', opts));
    } catch (_) { /* noop */ }
    node.click();
  }

  function pressEscape() {
    const target = document.activeElement || document.body;
    const ev = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    target.dispatchEvent(new KeyboardEvent('keydown', ev));
    target.dispatchEvent(new KeyboardEvent('keyup', ev));
  }

  function visibleMenus() {
    return [...document.querySelectorAll('[role="menu"], [role="listbox"]')].filter(isVisible);
  }

  function visibleDialogs() {
    return [...document.querySelectorAll('[role="dialog"]')].filter(isVisible);
  }

  async function waitFor(fn, timeout) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const v = fn();
      if (v) return v;
      await sleep(100);
    }
    return null;
  }

  function menuItems(menu) {
    return [...menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], [role="button"]')].filter(isVisible);
  }

  function pickByPriority(items, priority, exclude) {
    for (const re of priority) {
      for (const it of items) {
        const t = textOf(it);
        if (!t || (exclude && exclude.test(t))) continue;
        if (re.test(t)) return it;
      }
    }
    return null;
  }

  /** カードの「…」メニューを開き、条件に合う項目を押す */
  async function clickMenuItem(card, pick) {
    const btn = findMoreButton(card);
    if (!btn || !btn.isConnected) return false;
    const before = new Set(visibleMenus());
    realClick(btn);
    const menu = await waitFor(() => visibleMenus().find((m) => !before.has(m)) || visibleMenus().pop(), 2500);
    if (!menu) return false;
    await sleep(200);
    const item = pick(menuItems(menu));
    if (!item) {
      pressEscape();
      await sleep(200);
      return false;
    }
    realClick(item);
    await sleep(600);
    return true;
  }

  // ① 興味なし
  function stepNotInterested(card) {
    return clickMenuItem(card, (items) => pickByPriority(items, NOT_INTERESTED_PRIORITY, MENU_EXCLUDE));
  }

  // ② 非表示（①の「興味なし」とは別に、必ず「リールを非表示」を試みる）
  async function stepHide(card) {
    rememberCardPlace(card);
    const ok = await clickMenuItem(card, (items) => pickByPriority(items, HIDE_PRIORITY, MENU_EXCLUDE));
    if (ok) card.setAttribute('data-trypo-hidden', '1');
    // ①でカードが畳まれて「…」が無くなった場合は、Facebook側で既に非表示済みとみなす
    return ok || card.getAttribute('data-trypo-hidden') === '1';
  }

  /** 非表示操作でタイルが作り直されても「報告する」ボタンを探せるよう、位置と外側の枠を記録 */
  function rememberCardPlace(card) {
    if (!card.isConnected) return;
    card.__trypoRect = card.getBoundingClientRect();
    let outer = card.parentElement;
    for (let i = 0; i < 6 && outer && outer.parentElement && outer !== document.body; i++) outer = outer.parentElement;
    card.__trypoOuter = card.closest('div[role="article"]') || outer || document.body;
    const o = card.__trypoOuter.getBoundingClientRect();
    const r = card.__trypoRect;
    card.__trypoRel = { left: r.left - o.left, top: r.top - o.top, width: r.width, height: r.height };
  }

  /** 記録したタイル位置を、外側の枠の現在位置から計算し直す（スクロール対策） */
  function currentCardRect(card) {
    const outer = card.__trypoOuter;
    if (outer && outer.isConnected && card.__trypoRel) {
      const o = outer.getBoundingClientRect();
      const q = card.__trypoRel;
      return { left: o.left + q.left, top: o.top + q.top, right: o.left + q.left + q.width, bottom: o.top + q.top + q.height };
    }
    return card.__trypoRect;
  }

  // クリック可能な要素（Facebookは role を付けない div も多いため tabindex="0" 等も対象）
  const CLICKABLE = '[role="button"], [role="link"], [role="menuitem"], [role="radio"], [role="option"], [role="listitem"], [tabindex="0"], a[href], button, label';

  /**
   * root 内で、1行目の文字が re に一致する「一番内側の要素」を探し、
   * それを囲むクリック可能な要素を返す（文字ベースなので role 属性の有無に左右されない）。
   */
  function findByText(root, re, exclude) {
    const out = [];
    for (const el of root.querySelectorAll('span, div, a, button, label, h2, h3, h4')) {
      const t = textOf(el);
      if (!t || t.length > 120 || !re.test(t) || (exclude && exclude.test(t))) continue;
      if (!isVisible(el)) continue;
      let deeper = false;
      for (const c of el.children) { if (textOf(c) === t) { deeper = true; break; } }
      if (deeper) continue;
      const c = el.closest(CLICKABLE);
      const target = c && c !== root && root.contains(c) ? c : el;
      if (target.getAttribute('aria-disabled') === 'true') continue;
      if (!out.includes(target)) out.push(target);
    }
    return out;
  }

  function reportButtonsIn(root) {
    return findByText(root, REPORT_ITEM, null).filter((n) => !n.hasAttribute('data-trypo-used'));
  }

  /** 非表示後のプレースホルダー内「報告する」ボタン、またはメニュー内「報告」を押す */
  async function openReport(card) {
    // a) タイルがそのまま残っている場合：タイル内の「報告する」
    let direct = card.isConnected ? reportButtonsIn(card)[0] : null;

    // b) タイルが作り直された場合：元のタイルの位置にある「報告する」
    if (!direct && card.__trypoRect) {
      const root = (card.__trypoOuter && card.__trypoOuter.isConnected) ? card.__trypoOuter : document.body;
      direct = await waitFor(() => reportButtonsIn(root).find((n) => {
        const r = currentCardRect(card);
        const b = n.getBoundingClientRect();
        const cx = b.left + b.width / 2;
        const cy = b.top + b.height / 2;
        return cx >= r.left - 8 && cx <= r.right + 8 && cy >= r.top - 8 && cy <= r.bottom + 8;
      }) || null, 4000);

      // c) 位置で見つからない場合：同じ棚（カルーセル）内の未使用の「報告する」が1つだけならそれ
      if (!direct) {
        const shelf = (card.__trypoOuter && card.__trypoOuter.closest && card.__trypoOuter.closest('[data-trypo-shelf]')) ||
          document.querySelector('[data-trypo-shelf]');
        const cands = shelf ? reportButtonsIn(shelf) : [];
        if (cands.length === 1) direct = cands[0];
      }
    }
    if (direct) {
      direct.setAttribute('data-trypo-used', '1');
      realClick(direct);
      return true;
    }
    // d) タイルの⋮メニュー内の「報告」
    if (!card.isConnected) return false;
    return clickMenuItem(card, (items) => items.find((it) => REPORT_ITEM.test(textOf(it))) || null);
  }

  function choiceTexts(dialog) {
    return findByText(dialog, /\S/, null).map(textOf).filter((t) => t.length <= 40).slice(0, 10).join(' | ');
  }

  function reportDialogs(before) {
    const all = visibleDialogs();
    const fresh = all.filter((d) => !before.has(d));
    if (fresh.length) return fresh;
    // Facebook がダイアログ要素を使い回す場合に備え、内容で判定
    return all.filter((d) => /報告|Report|フィードバック|feedback|他にできること/i.test(d.innerText || ''));
  }

  // ③ 報告画面：「これを見たくない」→（送信）→ 投稿者の「投稿をすべて非表示にする」→「非表示にする」→「完了」
  // 戻り値: { reported, hiddenAll, diag(失敗理由) }
  async function stepReport(card) {
    const result = { reported: false, hiddenAll: false, diag: '' };
    const before = new Set(visibleDialogs());
    if (!(await openReport(card))) { result.diag = '「報告する」ボタンが見つからない'; return result; }
    let dialog = await waitFor(() => reportDialogs(before).pop() || null, 6000);
    if (!dialog) { result.diag = '報告画面が開かない'; return result; }

    let reasonDone = false;
    let hideAllClicked = false;
    const clicked = new Set();
    let idle = 0;
    const pick = (re, allowRepeat) =>
      findByText(dialog, re, DIALOG_EXCLUDE).find((n) => allowRepeat || !clicked.has(n)) || null;

    for (let step = 0; step < 30; step++) {
      await sleep(700);
      const dlgs = reportDialogs(before);
      if (!dlgs.length) {
        result.reported = reasonDone;
        if (!reasonDone) result.diag = '理由を選ぶ前に画面が閉じた';
        return result;
      }
      dialog = dlgs[dlgs.length - 1];

      let target = null;
      if (!reasonDone) {
        target = pick(REPORT_REASON);
        if (target) reasonDone = true;
      } else if (!hideAllClicked && (target = pick(HIDE_ALL))) {
        hideAllClicked = true;
      } else if (hideAllClicked && !result.hiddenAll && (target = pick(HIDE_ALL_CONFIRM))) {
        result.hiddenAll = true;
      } else if (hideAllClicked && !result.hiddenAll && /非表示になりました|has been hidden|are hidden/i.test(dialog.innerText || '')) {
        result.hiddenAll = true; // 確認なしで非表示になった
        continue;
      } else if ((target = pick(REPORT_SUBMIT))) {
        // 次の画面へ
      } else if ((target = pick(REPORT_DONE, true))) {
        realClick(target);
        result.reported = true;
        if (!result.hiddenAll) result.diag = '「投稿をすべて非表示にする」が見つからないまま完了';
        await sleep(500);
        return result;
      }

      if (target) {
        idle = 0;
        clicked.add(target);
        realClick(target);
        continue;
      }
      if (++idle >= 8) break; // 約5.6秒進展なし
    }
    result.diag = (reasonDone ? '途中で停止' : '「これを見たくない」が見つからない') + '（画面の選択肢: ' + choiceTexts(dialog) + '）';
    pressEscape();
    await sleep(300);
    return result;
  }

  function userIsBusy() {
    const a = document.activeElement;
    if (a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) return true;
    // ユーザー自身がメニューや報告画面などのモーダルを開いていれば邪魔しない
    // （チャット窓も role="dialog" のため、モーダル指定のあるものだけを見る）
    return visibleMenus().length > 0 ||
      visibleDialogs().some((d) => d.getAttribute('aria-modal') === 'true');
  }

  function reportResult(action, ok, detail) {
    sendMessage({ type: 'feedbackResult', action, ok: !!ok, detail: detail ? String(detail).slice(0, 300) : '' });
  }

  /** カード内のリールID（1種類だけのとき） */
  function singleReelId(node) {
    const ids = new Set();
    for (const a of node.querySelectorAll(UNIT)) { const id = reelIdOf(a); if (id) ids.add(id); }
    if (node.matches && node.matches(UNIT)) { const id = reelIdOf(node); if (id) ids.add(id); }
    return ids.size === 1 ? [...ids][0] : null;
  }

  function queueFeedback(el, key) {
    if (!autoFeedback && !autoHideReport) return;
    const card = findCard(el);
    if (!card) return;
    const reelId = singleReelId(card);
    if (!reelId) return; // どのリールか特定できない場合は Facebook 操作をしない
    if (card.getAttribute('data-trypo-feedback-reel') === reelId) return; // 同じリールは1回だけ
    card.setAttribute('data-trypo-feedback-reel', reelId);
    card.setAttribute('data-trypo-feedback', 'queued');
    card.__trypoJob = { el, key, reelId };
    feedbackQueue.push(card);
    runFeedback();
  }

  /** 操作直前の確認：枠が同じリールのままで、危険判定した画像がまだ中にあるか */
  function jobStillValid(card) {
    const job = card.__trypoJob;
    if (!job || !card.isConnected || !job.el.isConnected) return false;
    if (!card.contains(job.el)) return false;
    if (job.el.__trypoKey !== job.key || job.el.getAttribute('data-trypo-checked') !== 'blocked') return false;
    if (singleReelId(card) !== job.reelId) return false;
    return true;
  }

  async function runFeedback() {
    if (feedbackBusy) return;
    feedbackBusy = true;
    try {
      while (feedbackQueue.length) {
        const card = feedbackQueue.shift();
        if (!card.isConnected || (!autoFeedback && !autoHideReport)) continue;

        const now = Date.now();
        feedbackHistory = feedbackHistory.filter((t) => now - t < 3600000);
        if (feedbackHistory.length >= FEEDBACK_MAX_PER_HOUR) {
          card.setAttribute('data-trypo-feedback', 'skipped-limit');
          continue;
        }
        for (let i = 0; i < 60 && userIsBusy(); i++) await sleep(1000);
        if (userIsBusy()) { card.setAttribute('data-trypo-feedback', 'skipped-busy'); continue; }

        const results = [];
        const reelTag = 'リールID ' + ((card.__trypoJob && card.__trypoJob.reelId) || '?');
        if (!jobStillValid(card)) {
          card.setAttribute('data-trypo-feedback', 'skipped-changed');
          reportResult('skip', false, reelTag + '：枠の中身が入れ替わったため中止');
          continue;
        }
        try {
          rememberCardPlace(card);
          if (autoFeedback) {
            const ok = await stepNotInterested(card);
            if (ok) card.setAttribute('data-trypo-hidden', '1');
            results.push('notinterested:' + (ok ? 'ok' : 'ng'));
            reportResult('notinterested', ok, reelTag);
          }
          if (autoHideReport) {
            if (!card.getAttribute('data-trypo-hidden') && !jobStillValid(card)) {
              reportResult('skip', false, reelTag + '：枠の中身が入れ替わったため中止');
              throw new Error('changed');
            }
            const hid = await stepHide(card);
            results.push('hide:' + (hid ? 'ok' : 'ng'));
            reportResult('hide', hid, reelTag);
            await sleep(800);
            const rep = await stepReport(card);
            results.push('report:' + (rep.reported ? 'ok' : 'ng'));
            results.push('hideall:' + (rep.hiddenAll ? 'ok' : 'ng'));
            reportResult('report', rep.reported, reelTag + (rep.reported ? '' : '：' + rep.diag));
            reportResult('hideall', rep.hiddenAll, reelTag + (rep.hiddenAll ? '' : '：' + rep.diag));
          }
        } catch (_) {
          results.push('error');
          // 開いたままのメニュー・ダイアログを閉じる
          pressEscape();
        }
        card.setAttribute('data-trypo-feedback', results.join(' ') || 'none');
        feedbackHistory.push(Date.now());
        await sleep(FEEDBACK_INTERVAL_MS);
      }
    } finally {
      feedbackBusy = false;
    }
  }

  // ---- 設定 ------------------------------------------------------------------
  function applySettings(s) {
    const newEnabled = s.filterEnabled !== false;
    autoFeedback = s.autoFeedback !== false;
    autoHideReport = s.autoHideReport === true; // 既定OFF
    if (newEnabled !== enabled) {
      enabled = newEnabled;
      root.classList.toggle('trypo-disabled', !enabled);
      if (enabled) {
        retryWaitingForKey();
        scheduleScan();
      }
    }
  }

  try {
    chrome.storage.local.get(['filterEnabled', 'autoFeedback', 'autoHideReport']).then((s) => {
      applySettings(s || {});
      scheduleScan();
    }).catch(() => scheduleScan());

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.filterEnabled || changes.autoFeedback || changes.autoHideReport) {
        chrome.storage.local.get(['filterEnabled', 'autoFeedback', 'autoHideReport']).then(applySettings).catch(() => {});
      }
      if (changes.geminiApiKey || changes.geminiModel) retryWaitingForKey();
    });
  } catch (_) {
    scheduleScan();
  }
})();
