'use strict';
// pdf-parse 2.x 在缺 @napi-rs/canvas 的环境下顶层 require 即崩(DOMMatrix undefined)，且 API 与 1.x 不同。
// 统一走这里：懒加载 + 全局 stub + 双 API 兼容。
let getText = null;

function ensure() {
  if (getText) return getText;
  if (typeof global.DOMMatrix === 'undefined') {
    global.DOMMatrix = function DOMMatrix() {};
    global.ImageData = global.ImageData || function ImageData() {};
    global.Path2D = global.Path2D || function Path2D() {};
  }
  const mod = require('pdf-parse');
  if (typeof mod === 'function') {
    getText = async (buf) => { const d = await mod(buf); return (d && d.text) || ''; };
  } else if (mod && mod.PDFParse) {
    getText = async (buf) => {
      const inst = new mod.PDFParse({ data: buf });
      try { const r = await inst.getText(); return (r && r.text) || ''; }
      finally { try { await inst.destroy(); } catch (e) {} }
    };
  } else {
    throw new Error('pdf-parse API 不识别');
  }
  return getText;
}

module.exports = function pdfExtractText(buf) {
  return Promise.resolve().then(() => ensure()(buf));
};
