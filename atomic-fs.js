// JSON 原子写：tmp 文件 + renameSync，全程同步，保持原 writeFileSync 语义。
// 对 bind mount 文件（rename 会 EBUSY）自动降级为直接写入。
const fs = require('fs');
const orig = fs.writeFileSync;
if (fs.__orangeAtomic !== true) {
  fs.__orangeAtomic = true;
  fs.writeFileSync = function (file, data, opts) {
    const p = String(file);
    if (p.endsWith('.json') === false) return orig.apply(fs, arguments);
    const tmp = p + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 9);
    try {
      orig.call(fs, tmp, data, opts);
      fs.renameSync(tmp, p);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      // bind mount 文件 rename 会 EBUSY，降级为直接写入
      if (e.code === 'EBUSY' || e.code === 'EXDEV') {
        try { return orig.call(fs, p, data, opts); } catch (e2) { throw e2; }
      }
      throw e;
    }
  };
}
module.exports = { enabled: true };
