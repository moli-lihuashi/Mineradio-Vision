(function (global) {
  'use strict';
  global.Mineradio = global.Mineradio || {};
  global.Mineradio.version = '1.2.0-modular';

  // 全局 HTML 文本转义：设置页热键表与 Folia 模组宿主共用。
  if (typeof global.escText !== 'function') {
    global.escText = function escText(value) {
      return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
