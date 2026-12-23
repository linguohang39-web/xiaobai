/**
 * 小白强制浅色奶白风：无深色模式、无切换按钮。
 * 保留此文件仅为兼容旧缓存页面引用；清掉历史主题偏好并锁定浅色。
 */
(function () {
  try { localStorage.removeItem('xiaobai_theme'); } catch {}
  document.documentElement.setAttribute('data-theme', 'light');
})();
