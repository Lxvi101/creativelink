// Minimal JSON for ExtendScript (ES3 has no JSON object).
// stringify emits ASCII only (non-ASCII is \u-escaped), so file encodings never matter.
var LJSON = (function () {
  function quote(s) {
    return (
      '"' +
      s.replace(/[\\"\u0000-\u001f\u007f-￿]/g, function (c) {
        if (c === '"') return '\\"';
        if (c === "\\") return "\\\\";
        if (c === "\n") return "\\n";
        if (c === "\r") return "\\r";
        if (c === "\t") return "\\t";
        return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4);
      }) +
      '"'
    );
  }
  function str(v) {
    if (v === null || v === undefined) return "null";
    var t = typeof v;
    if (t === "number") return isFinite(v) ? String(Math.round(v * 10000) / 10000) : "null";
    if (t === "boolean") return v ? "true" : "false";
    if (t === "string") return quote(v);
    if (v instanceof Array) {
      var a = [];
      for (var i = 0; i < v.length; i++) a.push(str(v[i]));
      return "[" + a.join(",") + "]";
    }
    if (t === "object") {
      var o = [];
      for (var k in v) {
        if (!v.hasOwnProperty(k) || v[k] === undefined || typeof v[k] === "function") continue;
        o.push(quote(k) + ":" + str(v[k]));
      }
      return "{" + o.join(",") + "}";
    }
    return "null";
  }
  return {
    stringify: str,
    // Input only ever comes from files CreativeLink itself wrote into a private temp dir.
    parse: function (s) {
      return eval("(" + s + ")");
    },
  };
})();
