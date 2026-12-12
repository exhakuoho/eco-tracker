// 公開預覽版提示條：說明資料為模擬、操作只存在訪客瀏覽器
(() => {
  const style = document.createElement('style')
  style.textContent = `
    .fj-preview { position: fixed; right: 14px; bottom: calc(14px + var(--dock-space, 0px)); z-index: 9999; display: flex; gap: 10px; align-items: center;
      max-width: min(560px, calc(100vw - 28px)); padding: 9px 10px 9px 14px; border-radius: 12px;
      background: rgba(8, 15, 31, .92); border: 1px solid rgba(94, 234, 212, .35); color: #dbe7f3;
      font: 13px/1.5 "Noto Sans TC Variable", "Noto Sans TC", system-ui, sans-serif; box-shadow: 0 8px 28px rgba(0, 0, 0, .35);
      backdrop-filter: blur(6px); }
    .fj-preview b { color: #5eead4; font-weight: 700; white-space: nowrap; }
    .fj-preview a { color: #5eead4; white-space: nowrap; }
    .fj-preview button { flex: none; border: 1px solid rgba(219, 231, 243, .3); background: transparent; color: inherit;
      border-radius: 8px; padding: 4px 10px; font: inherit; cursor: pointer; }
    .fj-preview button:hover { border-color: #5eead4; color: #5eead4; }
    .fj-preview .fj-close { padding: 4px 8px; }
    @media (max-width: 640px) { .fj-preview { left: 10px; right: 10px; bottom: calc(10px + var(--dock-space, 0px)); max-width: none; font-size: 12px; } }
    /* 主工作台（2026-12-12 新版介面）：配合儀表面板配色；--dock-space 是底部 Dock 佔的高度，提示條停在 Dock 上方，
       層級低於「更多」面板與快速指令（50 以上），不擋操作 */
    .fj-preview.fj-v2 { z-index: 45; border-radius: 6px; background: rgba(21, 24, 27, .95); border: 1.5px solid #ffd21f; color: #eceae4;
      box-shadow: 4px 4px 0 rgba(0, 0, 0, .3); backdrop-filter: none; }
    .fj-preview.fj-v2 b, .fj-preview.fj-v2 a { color: #ffd21f; }
    .fj-preview.fj-v2 button { border-radius: 5px; min-height: 32px; }
    .fj-preview.fj-v2 button:hover { border-color: #ffd21f; color: #ffd21f; }
  `
  const bar = document.createElement('div')
  bar.className = 'fj-preview'
  bar.setAttribute('role', 'note')
  const edge = location.pathname.startsWith('/edge')
  if (!edge) bar.classList.add('fj-v2')
  const links = edge
    ? '<a href="/">V2 主工作台</a> · <a href="/edge/">800×480 監控螢幕</a> · <a href="/edge/admin/">邊緣設備管理</a>'
    : '<a href="/edge/" target="_blank" rel="noopener">邊緣 800×480 螢幕</a> · <a href="/edge/admin/" target="_blank" rel="noopener">邊緣設備管理</a>'
  // 800×480 監控螢幕空間很小：只留一行精簡提示
  const kiosk = location.pathname === '/edge/' || location.pathname === '/edge'
  bar.innerHTML = kiosk
    ? '<span><b>公開預覽版</b>　模擬資料　<a href="/">主工作台</a> · <a href="/edge/admin/">設備管理</a></span>'
    : '<span><b>公開預覽版</b>　畫面中的機台、耗電與產品記錄全部是模擬資料；你的操作只存在這個瀏覽器，重新整理就會重置。　' + links + '</span>'
  if (kiosk) bar.style.cssText = 'right:8px;bottom:8px;left:auto;padding:3px 4px 3px 10px;font-size:11px;gap:6px;max-width:none'
  const reset = document.createElement('button')
  reset.type = 'button'
  reset.textContent = '重置展示'
  reset.addEventListener('click', () => location.reload())
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'fj-close'
  close.setAttribute('aria-label', '關閉提示')
  close.textContent = '✕'
  close.addEventListener('click', () => bar.remove())
  bar.append(reset, close)
  document.head.append(style)
  document.body.append(bar)
})()
