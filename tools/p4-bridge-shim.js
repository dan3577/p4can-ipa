/* P4-CAN App 蓝牙桥垫片：在 dashboard 自身脚本之前注入（见 tools/build-index.py）。
 * 把 fetch('/api/...') 转到原生桥 window.webkit.messageHandlers.p4
 * （postMessage({id,path,method,body})，原生回调 window.__p4cb(id,status,bodyString)，
 *   状态推送 window.__p4state(text)）。
 * 桥承载不了的形态优雅降级，不让页面 JS 崩：
 *   - 请求 headers 不转发（桥协议无 headers；JSON body 原样传字符串）
 *   - FormData/Blob/二进制 body -> 501 JSON 错误响应（OTA 上传走 XHR，同样 501 明示）
 *   - 响应 headers 由垫片合成 content-length/content-type，其余 get() 返回 null
 *   - CSV 等 blob 下载点击被拦下并在状态条提示（WKWebView 无下载落盘通道）
 *   - 外部 http(s) 链接点击被拦下，避免 WebView 跳走后无返回键被困
 *   - App 内不设置车型：隐藏 Change 入口，/api/profile/select 拦截，
 *     未设置车型时按默认老款 Model Y（profile=3）呈现，不进选车型流程
 *     （改车型连板子热点用网页；固件 fix14 起本身也默认老款 Model Y）
 * 已知未连接时 fetch 快速失败（不进原生队列，避免重连后排队执行一堆过期轮询）；
 * 相同路径的并发 GET 合并为一次桥请求。AbortSignal 只取消 JS 侧等待，
 * 原生/BLE 侧请求仍会跑完（回调到达时被忽略），原生 15 秒超时兜底。
 */
(function () {
  'use strict';
  var win = typeof window !== 'undefined' ? window : globalThis;
  if (win.__p4BridgeInstalled) return;
  win.__p4BridgeInstalled = true;

  var origFetch = typeof win.fetch === 'function' ? win.fetch.bind(win) : null;
  var OrigXHR = typeof win.XMLHttpRequest === 'function' ? win.XMLHttpRequest : null;
  var seq = 0;
  var pendingById = new Map();   // id -> entry
  var inflightGet = new Map();   // path -> entry（并发 GET 合并）
  var stateKnown = false;
  var connected = false;
  var lastState = '等待蓝牙状态…';
  var hintTimer = null;
  var SHIM_TIMEOUT_MS = 60000;

  /* ---------- 蓝牙状态条（小药丸，pointer-events:none，不挡操作） ---------- */
  function pill() {
    if (typeof document === 'undefined' || !document.body) return null;
    var el = document.getElementById('p4blebar');
    if (!el) {
      el = document.createElement('div');
      el.id = 'p4blebar';
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    return el;
  }
  function renderPill(text, dim) {
    var el = pill();
    if (!el) return;
    el.textContent = text;
    el.className = dim ? 'p4ble-ok' : '';
  }
  function showState() { renderPill('蓝牙：' + lastState, connected); }
  function showHint(text) {
    renderPill(text, false);
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(showState, 4000);
  }
  if (typeof document !== 'undefined') {
    var style = document.createElement('style');
    style.textContent =
      '#p4blebar{position:fixed;top:calc(env(safe-area-inset-top,0px) + 52px);left:50%;' +
      'transform:translateX(-50%);z-index:9999;max-width:86vw;padding:3px 10px;' +
      'border-radius:999px;background:rgba(20,20,20,.72);color:#fff;' +
      'font:11px/1.5 -apple-system,sans-serif;white-space:nowrap;overflow:hidden;' +
      'text-overflow:ellipsis;pointer-events:none;opacity:.94;transition:opacity .4s}' +
      '#p4blebar.p4ble-ok{opacity:.45}' +
      '#changeProfileBtn{display:none!important}';
    (document.head || document.documentElement).appendChild(style);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', showState);
    } else {
      showState();
    }
    /* 拦截会把 WebView 带走/落不了盘的链接点击 */
    document.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a') : null;
      if (!a) return;
      var href = a.getAttribute('href') || '';
      if (href.indexOf('/api/') === 0 || href.indexOf('blob:') === 0) {
        e.preventDefault();
        showHint('App 内暂不支持下载文件（CSV），请连板子热点用网页下载');
      } else if (/^https?:\/\//i.test(href)) {
        e.preventDefault();
        showHint('App 内不打开外部链接');
      }
    }, true);
  }

  win.__p4state = function (text) {
    lastState = String(text == null ? '' : text);
    stateKnown = true;
    connected = lastState.indexOf('已连接') === 0;
    if (!hintTimer) showState();
  };

  /* ---------- Response 替身 ---------- */
  var STATUS_TEXT = { 200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content',
    400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
    409: 'Conflict', 500: 'Internal Server Error', 501: 'Not Implemented',
    503: 'Service Unavailable' };
  function guessContentType(path, body) {
    if (/\.csv($|\?)/.test(path)) return 'text/csv; charset=utf-8';
    var t = body.replace(/^\s+/, '');
    if (t.charAt(0) === '{' || t.charAt(0) === '[') return 'application/json';
    return 'text/plain; charset=utf-8';
  }
  function makeResponse(status, body, path) {
    var bytes = new TextEncoder().encode(body);
    var headerMap = {
      'content-length': String(bytes.byteLength),
      'content-type': guessContentType(path, body)
    };
    var consumed = false;
    function useBody() {
      if (consumed) throw new TypeError('Body already used');
      consumed = true;
    }
    var res = {
      status: status,
      ok: status >= 200 && status < 300,
      statusText: STATUS_TEXT[status] || '',
      url: path,
      redirected: false,
      type: 'basic',
      headers: {
        get: function (name) {
          var v = headerMap[String(name).toLowerCase()];
          return v === undefined ? null : v;
        },
        has: function (name) {
          return Object.prototype.hasOwnProperty.call(headerMap, String(name).toLowerCase());
        },
        forEach: function (cb) {
          Object.keys(headerMap).forEach(function (k) { cb(headerMap[k], k); });
        },
        entries: function () { return Object.entries(headerMap)[Symbol.iterator](); },
        keys: function () { return Object.keys(headerMap)[Symbol.iterator](); },
        values: function () { return Object.values(headerMap)[Symbol.iterator](); }
      },
      text: function () {
        try { useBody(); } catch (e) { return Promise.reject(e); }
        return Promise.resolve(body);
      },
      json: function () {
        try { useBody(); } catch (e) { return Promise.reject(e); }
        try { return Promise.resolve(JSON.parse(body)); }
        catch (e) { return Promise.reject(e); }
      },
      blob: function () {
        try { useBody(); } catch (e) { return Promise.reject(e); }
        return Promise.resolve(new Blob([body], { type: headerMap['content-type'] }));
      },
      arrayBuffer: function () {
        try { useBody(); } catch (e) { return Promise.reject(e); }
        return Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      },
      clone: function () {
        if (consumed) throw new TypeError('Body already used');
        return makeResponse(status, body, path);
      }
    };
    Object.defineProperty(res, 'bodyUsed', { get: function () { return consumed; } });
    if (typeof ReadableStream === 'function') {
      var stream = new ReadableStream({
        start: function (controller) {
          if (bytes.byteLength) controller.enqueue(bytes);
          controller.close();
        }
      });
      try {
        var origGetReader = stream.getReader.bind(stream);
        stream.getReader = function () {
          if (consumed) throw new TypeError('Body already used');
          consumed = true;
          return origGetReader();
        };
      } catch (e) { /* 个别引擎不允许改写，退回原生行为 */ }
      res.body = stream;
    } else {
      res.body = null;
    }
    return res;
  }
  function errorResponse(status, message, path) {
    return makeResponse(status,
      JSON.stringify({ ok: false, error: message }), path || '');
  }

  /* ---------- 桥请求核心 ---------- */
  function abortError(signal) {
    if (signal && signal.reason) return signal.reason;
    if (typeof DOMException === 'function') return new DOMException('The operation was aborted', 'AbortError');
    var e = new Error('The operation was aborted'); e.name = 'AbortError'; return e;
  }
  /* App 内不设置车型：固件未设置（setupMode/profile 无效）时按默认老款
   * Model Y Legacy（profile=3、topology=2、拨杆）呈现，dashboard 直接进
   * 首页不走选车型流程。nvsError（存储故障）不掩盖，保留恢复入口。 */
  function normalizeProfileStatus(path, status, body) {
    if (status !== 200 || path.indexOf('/api/profile/status') !== 0) return body;
    try {
      var j = JSON.parse(body);
      var profile = Number(j.profile);
      if (j.nvsError) return body;
      if (j.setupMode !== true && profile >= 1 && profile <= 5) return body;
      j.setupMode = false;
      j.profile = 3;
      j.profileName = 'Model Y Legacy';
      j.topology = 2;
      j.topologyName = 'Body + Chassis + Party';
      j.canA = 'CAN A \u00b7 BODY';
      j.canB = 'CAN B \u00b7 CHASSIS';
      j.turn = 1;
      j.turnName = 'STALK';
      j.nagSupported = true;
      j.nagTorqueSupported = true;
      j.nagTsl9Supported = true;
      j.advancedEapSupported = true;
      j.bodyControlsSupported = true;
      j.euUnlockSupported = true;
      j.tlsscRestoreSupported = true;
      j.bannedSupported = true;
      return JSON.stringify(j);
    } catch (e) { return body; }
  }
  function settle(entry, status, body) {
    body = normalizeProfileStatus(entry.path, status, body);
    if (!pendingById.has(entry.id)) return;
    pendingById.delete(entry.id);
    if (inflightGet.get(entry.path) === entry) inflightGet.delete(entry.path);
    if (entry.timer) clearTimeout(entry.timer);
    entry.subscribers.forEach(function (sub) {
      if (sub.signal && sub.onAbort) {
        try { sub.signal.removeEventListener('abort', sub.onAbort); } catch (e) {}
      }
      if (status === 0) {
        sub.reject(new TypeError(body || '蓝牙通道错误'));
      } else {
        sub.resolve(makeResponse(status, body, entry.path));
      }
    });
    entry.subscribers.clear();
  }
  win.__p4cb = function (id, status, body) {
    var entry = pendingById.get(id);
    if (!entry) return; // 已 abort/超时放弃的请求，忽略迟到回调
    settle(entry, Number(status) || 0, body == null ? '' : String(body));
  };

  function bridgeFetch(path, method, bodyText, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) { reject(abortError(signal)); return; }
      if (stateKnown && !connected) {
        reject(new TypeError('蓝牙未连接（' + lastState + '）'));
        return;
      }
      var entry = method === 'GET' ? inflightGet.get(path) : null;
      if (!entry) {
        entry = { id: ++seq, path: path, method: method, subscribers: new Set(), timer: null };
        pendingById.set(entry.id, entry);
        if (method === 'GET') inflightGet.set(path, entry);
        entry.timer = setTimeout(function () {
          settle(entry, 0, '蓝牙请求超时');
        }, SHIM_TIMEOUT_MS);
        var handler = win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.p4;
        if (!handler || typeof handler.postMessage !== 'function') {
          settle(entry, 0, '原生蓝牙桥不可用（请在 P4-CAN App 内打开）');
          // settle 已清掉 entry；下面的订阅者需要单独拒绝
          reject(new TypeError('原生蓝牙桥不可用（请在 P4-CAN App 内打开）'));
          return;
        }
        try {
          handler.postMessage({ id: entry.id, path: path, method: method, body: bodyText });
        } catch (e) {
          settle(entry, 0, '蓝牙桥发送失败');
          reject(new TypeError('蓝牙桥发送失败'));
          return;
        }
      }
      var sub = { resolve: resolve, reject: reject, signal: signal || null, onAbort: null };
      if (signal && typeof signal.addEventListener === 'function') {
        sub.onAbort = function () {
          entry.subscribers.delete(sub);
          reject(abortError(signal));
          if (entry.subscribers.size === 0) {
            // 无人等待：放弃 entry，迟到回调被忽略（原生侧仍会跑完）
            pendingById.delete(entry.id);
            if (inflightGet.get(entry.path) === entry) inflightGet.delete(entry.path);
            if (entry.timer) clearTimeout(entry.timer);
          }
        };
        signal.addEventListener('abort', sub.onAbort, { once: true });
      }
      entry.subscribers.add(sub);
    });
  }

  /* ---------- fetch 垫片 ---------- */
  function apiPathOf(urlText) {
    if (typeof urlText !== 'string') return null;
    if (urlText.indexOf('/api/') === 0) return urlText;
    if (urlText.indexOf('api/') === 0) return '/' + urlText;
    if (/^https?:\/\//i.test(urlText)) {
      try {
        var u = new URL(urlText);
        if (u.pathname.indexOf('/api/') === 0) return u.pathname + u.search;
      } catch (e) {}
    }
    return null;
  }
  function isBinaryBody(body) {
    if (body == null || typeof body === 'string') return false;
    if (typeof URLSearchParams === 'function' && body instanceof URLSearchParams) return false;
    return true; // FormData / Blob / ArrayBuffer / TypedArray / DataView 等
  }
  win.fetch = function (input, opts) {
    opts = opts || {};
    var urlText = typeof input === 'string' ? input
      : (input && typeof input.url === 'string' ? input.url : String(input));
    var path = apiPathOf(urlText);
    if (!path) {
      if (origFetch) return origFetch(input, opts);
      return Promise.reject(new TypeError('fetch 不可用'));
    }
    var method = String(opts.method || (input && input.method) || 'GET').toUpperCase();
    var signal = opts.signal || (input && input.signal) || null;
    var body = opts.body;
    function dispatch(bodyText) {
      if (path.indexOf('/api/profile/select') === 0) {
        return Promise.resolve(errorResponse(501,
          'App 内不设置车型（默认老款 Model Y），改车型请连板子热点用网页', path));
      }
      if (method === 'GET' || method === 'HEAD') bodyText = '';
      return bridgeFetch(path, method, bodyText, signal);
    }
    if (body !== undefined && body !== null) {
      if (typeof body === 'string') return dispatch(body);
      if (typeof URLSearchParams === 'function' && body instanceof URLSearchParams) {
        return dispatch(body.toString());
      }
      if (isBinaryBody(body)) {
        return Promise.resolve(errorResponse(501,
          'App 蓝牙通道不支持文件/二进制上传（OTA 未开始），请连板子热点用网页操作', path));
      }
      return dispatch(String(body));
    }
    if (input && typeof input === 'object' && method !== 'GET' && method !== 'HEAD' &&
        typeof input.clone === 'function') {
      // Request 对象形态（dashboard 未用，兜底支持）
      return input.clone().text().then(dispatch, function () { return dispatch(''); });
    }
    return dispatch('');
  };

  /* ---------- XMLHttpRequest 垫片（OTA 上传 /update + /api/） ---------- */
  function P4XHR() {
    this.upload = {};
    this.readyState = 0;
    this.status = 0;
    this.responseText = '';
    this.response = '';
    this.timeout = 0;
    this._method = 'GET';
    this._url = '';
    this._real = null;
    this._aborted = false;
  }
  P4XHR.prototype.open = function (method, url) {
    this._method = String(method || 'GET').toUpperCase();
    this._url = String(url || '');
    this.readyState = 1;
    var path = apiPathOf(this._url);
    if (!path && this._url !== '/update' && OrigXHR) {
      this._real = new OrigXHR();
      this._real.open(method, url, true);
    }
  };
  P4XHR.prototype.setRequestHeader = function (k, v) {
    if (this._real) this._real.setRequestHeader(k, v);
  };
  P4XHR.prototype.getResponseHeader = function () { return null; };
  P4XHR.prototype.getAllResponseHeaders = function () { return ''; };
  P4XHR.prototype.abort = function () {
    this._aborted = true;
    if (this._real) { this._real.abort(); return; }
    if (typeof this.onabort === 'function') this.onabort();
  };
  P4XHR.prototype.send = function (body) {
    var self = this;
    if (this._real) {
      var real = this._real;
      if (this.upload && typeof this.upload.onprogress === 'function' && real.upload) {
        real.upload.onprogress = this.upload.onprogress;
      }
      real.onload = function () {
        self.status = real.status; self.responseText = real.responseText;
        self.response = real.response; self.readyState = 4;
        if (typeof self.onload === 'function') self.onload();
      };
      real.onerror = function () { if (typeof self.onerror === 'function') self.onerror(); };
      real.onabort = function () { if (typeof self.onabort === 'function') self.onabort(); };
      real.ontimeout = function () { if (typeof self.ontimeout === 'function') self.ontimeout(); };
      real.send(body);
      return;
    }
    function done(status, text) {
      if (self._aborted) return;
      self.status = status;
      self.responseText = text;
      self.response = text;
      self.readyState = 4;
      if (typeof self.onload === 'function') self.onload();
    }
    var path = apiPathOf(this._url);
    if (path && path.indexOf('/api/profile/select') === 0) {
      setTimeout(function () {
        done(501, JSON.stringify({ ok: false,
          error: 'App 内不设置车型（默认老款 Model Y），改车型请连板子热点用网页' }));
      }, 0);
      return;
    }
    if (this._url === '/update' || isBinaryBody(body)) {
      setTimeout(function () {
        done(501, JSON.stringify({ ok: false,
          error: 'App 蓝牙通道不支持 OTA 上传（OTA 未开始），请连板子热点用网页刷机' }));
      }, 0);
      return;
    }
    if (path) {
      var bodyText = typeof body === 'string' ? body
        : (body instanceof URLSearchParams ? body.toString() : '');
      bridgeFetch(path, this._method, bodyText, null).then(function (res) {
        return res.text().then(function (text) { done(res.status, text); });
      }, function () {
        if (typeof self.onerror === 'function') self.onerror();
      });
      return;
    }
    setTimeout(function () {
      if (typeof self.onerror === 'function') self.onerror();
    }, 0);
  };
  if (OrigXHR) {
    ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE'].forEach(function (k) {
      P4XHR[k] = OrigXHR[k];
    });
  }
  win.XMLHttpRequest = P4XHR;
})();
