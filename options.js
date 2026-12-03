'use strict';

const $ = (id) => document.getElementById(id);

function showMsg(el, text, kind) {
  el.textContent = text;
  el.className = 'msg ' + (kind || '');
}

async function loadSettings() {
  const d = await chrome.storage.local.get(['geminiApiKey', 'geminiModel', 'geminiFallbackModels', 'filterEnabled', 'autoFeedback', 'autoHideReport']);
  $('fallback').value = d.geminiFallbackModels || '';
  $('apiKey').value = d.geminiApiKey || '';
  $('model').value = d.geminiModel || 'gemini-2.5-flash';
  $('filterEnabled').checked = d.filterEnabled !== false;
  $('autoFeedback').checked = d.autoFeedback !== false;
  $('autoHideReport').checked = d.autoHideReport === true;
}

function fmtTime(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const SOURCE_LABEL = { api: 'API', cache: 'キャッシュ', error: 'エラー', fb: 'FB操作' };

async function refreshInfo() {
  let info;
  try {
    info = await chrome.runtime.sendMessage({ type: 'getInfo' });
  } catch (_) {
    return;
  }
  if (!info) return;
  const s = info.stats || {};
  $('sBlockedToday').textContent = s.blockedToday || 0;
  $('sSafeToday').textContent = s.safeToday || 0;
  $('sTotalBlocked').textContent = s.totalBlocked || 0;
  $('sApiCalls').textContent = s.apiCalls || 0;
  $('sCacheHits').textContent = s.cacheHits || 0;
  $('sErrors').textContent = s.errors || 0;
  $('sHidden').textContent = s.hiddenTotal || 0;
  $('sReported').textContent = s.reportedTotal || 0;
  $('sHiddenAll').textContent = s.hiddenAllTotal || 0;
  $('cacheSize').textContent = info.cacheSize || 0;

  const body = $('logBody');
  body.textContent = '';
  const log = (info.log || []).slice().reverse();
  if (!log.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'muted';
    td.textContent = 'まだ履歴はありません';
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  for (const e of log) {
    const tr = document.createElement('tr');
    const cells = [
      fmtTime(e.t),
      e.source === 'fb' ? 'FB操作' : (e.error ? '保留(非表示)' : (e.safe ? '表示' : 'ブロック')),
      e.reason || '',
      SOURCE_LABEL[e.source] || e.source || ''
    ];
    cells.forEach((text, i) => {
      const td = document.createElement('td');
      td.textContent = text;
      if (i === 1) td.className = e.error ? 'tag warn' : (e.safe ? 'tag ok' : 'tag ng');
      tr.appendChild(td);
    });
    body.appendChild(tr);
  }
}

$('toggleKey').addEventListener('click', () => {
  const input = $('apiKey');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('toggleKey').textContent = show ? '隠す' : '表示';
});

$('save').addEventListener('click', async () => {
  const key = $('apiKey').value.trim();
  const model = ($('model').value.trim() || 'gemini-2.5-flash').replace(/^models\//, '');
  const fallback = $('fallback').value.split(/[\s,、]+/).map((x) => x.trim().replace(/^models\//, '')).filter(Boolean).join(', ');
  $('fallback').value = fallback;
  await chrome.storage.local.set({ geminiApiKey: key, geminiModel: model, geminiFallbackModels: fallback });
  $('model').value = model;
  showMsg($('apiMsg'), key ? '保存しました。' : 'APIキーを空で保存しました（すべて非表示のままになります）。', key ? 'ok' : 'warn');
});

$('test').addEventListener('click', async () => {
  const btn = $('test');
  btn.disabled = true;
  showMsg($('apiMsg'), 'テスト中…（最大90秒ほどかかる場合があります）', '');
  try {
    const r = await chrome.runtime.sendMessage({
      type: 'testApi',
      apiKey: $('apiKey').value.trim(),
      model: $('model').value.trim(),
      fallback: $('fallback').value
    });
    if (r && r.models) fillModels(r.models);
    showMsg($('apiMsg'), r ? r.message : '応答がありません', r && r.ok ? (/⚠/.test(r.message) ? 'warn' : 'ok') : 'ng');
  } catch (e) {
    showMsg($('apiMsg'), 'テストに失敗しました: ' + e, 'ng');
  } finally {
    btn.disabled = false;
  }
});

function fillModels(models) {
  if (!models || !models.length) return;
  const list = $('modelList');
  list.textContent = '';
  // flash-lite → flash → その他 の順に並べる
  const rank = (n) => (/flash-lite/.test(n) ? 0 : /flash/.test(n) ? 1 : 2);
  const sorted = [...models].sort((a, b) => rank(a) - rank(b) || b.localeCompare(a));
  for (const m of sorted) {
    const o = document.createElement('option');
    o.value = m;
    list.appendChild(o);
  }
  $('modelInfo').textContent = '使用可能なモデル: ' + sorted.join(', ');
}

$('listModels').addEventListener('click', async () => {
  const btn = $('listModels');
  btn.disabled = true;
  showMsg($('apiMsg'), 'モデル一覧を取得中…', '');
  try {
    const r = await chrome.runtime.sendMessage({ type: 'listModels', apiKey: $('apiKey').value.trim() });
    if (r && r.ok) {
      fillModels(r.models);
      showMsg($('apiMsg'), `${r.models.length}件のモデルが見つかりました。モデル名欄をクリックすると候補が出ます。`, 'ok');
    } else {
      showMsg($('apiMsg'), 'モデル一覧の取得に失敗: ' + (r ? r.message : '応答なし'), 'ng');
    }
  } finally {
    btn.disabled = false;
  }
});

$('filterEnabled').addEventListener('change', (e) => {
  chrome.storage.local.set({ filterEnabled: e.target.checked });
});
$('autoHideReport').addEventListener('change', (e) => {
  if (e.target.checked && !confirm(
    '危険と判定したリール動画ごとに、Facebookで次の操作を自動で行います。\n\n' +
    '①「リール動画を非表示にする」\n②「報告する」→「これを見たくない」\n③ 投稿者の「投稿をすべて非表示にする」\n\n' +
    '同じ投稿者の他の投稿も表示されなくなります。ONにしますか？')) {
    e.target.checked = false;
    return;
  }
  chrome.storage.local.set({ autoHideReport: e.target.checked });
});
$('autoFeedback').addEventListener('change', (e) => {
  chrome.storage.local.set({ autoFeedback: e.target.checked });
});

$('clearCache').addEventListener('click', async () => {
  if (!confirm('判定キャッシュをすべて削除しますか？（同じ画像も再度APIで判定されます）')) return;
  await chrome.runtime.sendMessage({ type: 'clearCache' });
  showMsg($('dataMsg'), 'キャッシュをクリアしました。', 'ok');
  refreshInfo();
});

$('resetStats').addEventListener('click', async () => {
  if (!confirm('統計と判定履歴をリセットしますか？')) return;
  await chrome.runtime.sendMessage({ type: 'resetStats' });
  showMsg($('dataMsg'), '統計とログをリセットしました。', 'ok');
  refreshInfo();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.trypoStats || changes.trypoLog || changes.trypoCache) refreshInfo();
  if (changes.filterEnabled) $('filterEnabled').checked = changes.filterEnabled.newValue !== false;
  if (changes.autoFeedback) $('autoFeedback').checked = changes.autoFeedback.newValue !== false;
  if (changes.autoHideReport) $('autoHideReport').checked = changes.autoHideReport.newValue === true;
});

loadSettings();
refreshInfo();
