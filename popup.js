'use strict';

const $ = (id) => document.getElementById(id);

async function render() {
  const d = await chrome.storage.local.get(['geminiApiKey', 'filterEnabled', 'trypoStats']);
  let info = null;
  try { info = await chrome.runtime.sendMessage({ type: 'getInfo' }); } catch (_) { /* noop */ }

  const enabled = d.filterEnabled !== false;
  const hasKey = info ? info.hasKey : !!(d.geminiApiKey || '').trim();
  const stats = (info && info.stats) || d.trypoStats || {};
  const today = new Date().toLocaleDateString('sv-SE');

  $('filterEnabled').checked = enabled;
  $('blockedToday').textContent = stats.date === today ? (stats.blockedToday || 0) : 0;

  const st = $('status');
  if (!enabled) {
    st.textContent = '⏸ 無効（リールは通常表示）';
    st.className = 'status off';
  } else if (!hasKey) {
    st.textContent = '⚠ APIキー未設定（すべてのリールを非表示中）';
    st.className = 'status warn';
  } else {
    st.textContent = '● 有効（安全と判定したものだけ表示）';
    st.className = 'status on';
  }
}

$('filterEnabled').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ filterEnabled: e.target.checked });
  render();
});

$('openOptions').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

$('copyDiag').addEventListener('click', async () => {
  const msg = $('diagMsg');
  msg.textContent = '取得中…';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !/^https:\/\/www\.facebook\.com\//.test(tab.url || '')) {
      msg.textContent = 'Facebook のタブを表示した状態で押してください。';
      return;
    }
    const r = await chrome.tabs.sendMessage(tab.id, { type: 'diag' });
    if (!r || !r.ok) throw new Error((r && r.error) || '応答なし');
    const text = JSON.stringify(r.data);
    try {
      await navigator.clipboard.writeText(text);
      msg.textContent = 'コピーしました。そのまま貼り付けて送ってください（' + text.length + '文字）。';
    } catch (_) {
      const ta = $('diagText');
      ta.hidden = false;
      ta.value = text;
      ta.select();
      msg.textContent = '自動コピーできませんでした。下の欄を Ctrl+A → Ctrl+C でコピーしてください。';
    }
  } catch (e) {
    msg.textContent = '取得できませんでした（Facebook のタブを再読み込みしてから再度お試しください）: ' + e.message;
  }
});

render();
