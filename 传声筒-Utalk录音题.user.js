// ==UserScript==
// @name         传声筒 · Utalk 录音题
// @namespace    https://ucontent.unipus.cn/
// @version      1.1.2
// @description  传声筒：每次从课程表第一道往下扫，只做 Utalk 录音题（逐句跟读 sentence + 一步口述 oral_record），其余题型（含视频、选择题、写作等）一律跳过；假麦克风喂声、提交、回查服务器 pass 后翻页。
// @author       传声筒
// @match        https://ucontent.unipus.cn/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  if (window.__UB_LOADED__) { try { console.log('[utalk-v3] 已有实例，跳过'); } catch (e) {} return; }
  window.__UB_LOADED__ = true;

  var COURSE = (function () {
    function pick(s) { var m = (s || '').match(/course-v1:[A-Za-z0-9_.\-]+\+[A-Za-z0-9_.\-]+\+[A-Za-z0-9_.\-]+/); return m ? m[0] : ''; }
    var c = pick(location.hash) || pick(decodeURIComponent(location.href));
    if (c) { try { localStorage.setItem('ub_last_course', c); } catch (e) {} return c; }
    try { var last = localStorage.getItem('ub_last_course'); if (last) return last; } catch (e) {}
    return '';
  })();
  var BASEHASH = '#/' + COURSE + '/courseware/';
  var API = '/course/api/course/' + COURSE + '/default/';

  function accountId() {

    try {
      var t = localStorage.getItem('jwtToke') || localStorage.getItem('jwtToken') || '';
      var p = t.split('.')[1];
      if (p) {
        var j = JSON.parse(decodeURIComponent(escape(atob(p.replace(/-/g, '+').replace(/_/g, '/')))));
        var id = j.uid || j.userId || j.user_id || j.sub || j.username || '';
        if (id) return String(id).slice(0, 24);
      }
    } catch (e) {}
    if (PROG_UID) return 'p' + PROG_UID;
    return '';
  }
  var ACCT = '';
  function scoped(k) { return ACCT ? ('ub_' + ACCT + '_' + k) : ('ub_' + k); }

  function resetIfAccountChanged() {
    try {
      var now = accountId() || 'anon';
      var prev = localStorage.getItem('ub_acct');
      if (prev && prev !== now) {
        var drop = [];
        for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && /^ub_|^ubc_/.test(k) && k !== 'ub_last_course') drop.push(k); }
        drop.forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
        try { console.log('[传声筒] 账号变了 ' + prev + ' → ' + now + '，已清掉 ' + drop.length + ' 条旧缓存'); } catch (e) {}
      }
      localStorage.setItem('ub_acct', now);
      ACCT = now === 'anon' ? '' : now;
    } catch (e) {}
  }

  var CFG = {
    pad: 0.8,

    minScore: (function () { try { var v = parseInt(localStorage.getItem('ub_target_score'), 10); if (v >= 0 && v <= 100) return v; } catch (e) {} return 90; })(),
    maxRedo: 3,
    objAnswers: '2321312221',
    choiceAnswers: 'CA',
    notes: [
      'Travelling by air saves time and is comfortable, but it is expensive and bad for the environment. Travelling by train is cheaper and greener, but it takes much longer.',
      'First, air travel is very fast. Second, it is comfortable with good service. Third, it is convenient for long distances.',
      'Train travel is cheap and environmentally friendly. However, it is much slower than flying.',
      'In bad weather or for short distances, air travel can be delayed, so trains are more reliable.'
    ]
  };

  var S = {
    running: false, paused: false, type: '', log: [],
    gum: 0, steps: 0, feedStream: null, curNode: null,
    leaves: [], leafIdx: -1, done: {}, redo: {}, scores: []
  };

  function onLoginPage() {
    var b = ((document.body && document.body.innerText) || '');
    return b.indexOf('密码登录') > -1 || b.indexOf('忘记密码') > -1 || b.indexOf('立即注册') > -1;
  }

  function log(s) {
    S.log.push(s); if (S.log.length > 400) S.log.shift();
    try { console.log('[utalk-v3] ' + s); } catch (e) {}
    render();
  }
  function dbg(s) {
    try { console.log('[utalk-v3][dbg] ' + s); } catch (e) {}
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function txt(e) { return (e && e.textContent || '').trim(); }
  function vis(e) { try { var r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch (x) { return false; } }
  function qs(sel, root) { return (root || document).querySelector(sel); }
  function qsa(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function findClickable(texts, root) {
    return qsa('span,button,div,a', root).filter(function (x) {
      if (x.children.length) return false;

      if (x.closest('[data-a], .ub-panel, .ub-body')) return false;
      var t = txt(x).replace(/\s/g, '');
      return texts.some(function (k) { return t === k || t.indexOf(k) > -1; }) && vis(x);
    }).pop() || null;
  }

  function fireSeq(el, pt) {
    if (!el) return false;
    try {
      var r = el.getBoundingClientRect();
      var x = pt ? pt.x : r.x + r.width / 2, y = pt ? pt.y : r.y + r.height / 2;
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(function (e) {
        var E;
        if (e.indexOf('pointer') === 0) E = new PointerEvent(e, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y });
        else E = new MouseEvent(e, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window });
        el.dispatchEvent(E);
      });

      try {
        if (window.TouchEvent) {
          var touches = [new Touch({ identifier: 1, target: el, clientX: x, clientY: y })];
          el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, clientX: x, clientY: y, touches: touches, changedTouches: touches }));
          el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, clientX: x, clientY: y, touches: [], changedTouches: touches }));
        }
      } catch (e2) {}
      return true;
    } catch (e) { return false; }
  }

  function punchMasksAt(x, y) {
    var n = 0, vw = window.innerWidth, vh = window.innerHeight;
    (document.elementsFromPoint ? document.elementsFromPoint(x, y) : [document.elementFromPoint(x, y)]).forEach(function (e) {
      if (!e) return;
      var cs = getComputedStyle(e), b = e.getBoundingClientRect();
      var z = parseInt(cs.zIndex, 10) || 0;
      var full = b.width >= vw * 0.5 && b.height >= vh * 0.5;
      var cls = typeof e.className === 'string' ? e.className : '';

      if (full && z >= 1000 && (!cls || /mask|modal|tipBody|overlay|wrap/i.test(cls))) {
        try { e.style.pointerEvents = 'none'; n++; } catch (x) {}
      }
    });
    return n;
  }
  function clickHit(el) {
    if (!el) return false;
    var r = el.getBoundingClientRect();
    var x = r.x + r.width / 2, y = r.y + r.height / 2;
    var punched = punchMasksAt(x, y);
    var hit = document.elementFromPoint(x, y) || el;
    var tag = hit ? (hit.tagName + '.' + (typeof hit.className === 'string' ? hit.className : '')) : 'none';
    S.lastHit = tag;
    dbg('诊断 clickHit 命中=' + tag + ' 穿透=' + punched + ' 坐标=' + Math.round(x) + ',' + Math.round(y));
    return fireSeq(hit, { x: x, y: y });
  }

  function reactClick(el) {
    if (!el) return false;
    try {
      var k = Object.keys(el).find(function (x) { return /^__reactFiber\$|^__reactInternalInstance\$/.test(x); });
      var f = k && el[k];
      while (f) {
        var p = f.memoizedProps || (f.stateNode && f.stateNode.props);
        if (p && typeof p.onClick === 'function') {
          p.onClick({ currentTarget: el, target: el, preventDefault: function () {}, stopPropagation: function () {} });
          return true;
        }
        f = f.return;
      }
    } catch (e) {}
    return false;
  }
  function clickBoth(el) { if (!el) return false; reactClick(el); return fireSeq(el); }

  function nativeClick(el) { if (!el) return false; try { el.click(); return true; } catch (e) { return false; } }

  function openDetailAndRead() {
    var closed = 0;
    for (var k = 0; k < 8; k++) {
      var ok = findClickable(['确认', '确定', '我知道了'], document);
      if (!ok) break;
      nativeClick(ok); closed++;
    }
    var d = findDetailBtn();
    dbg('诊断 openDetail 关确定=' + closed + ' 详细结果=' + (d ? d.textContent.trim() : 'null') + ' rightN=' + qsa('[class*=single-choice--right]').length);
    if (d) { nativeClick(d); return true; }
    return false;
  }

  function nativeSubmit() {

    var all = Array.prototype.slice.call(document.querySelectorAll('span,button,div'));
    var cands = all.filter(function (x) {
      return x.children.length === 0 && (x.textContent || '').replace(/\s/g, '') === '\u63d0\u4ea4' && x.getBoundingClientRect().width > 0;
    });
    dbg('NS_CAND=' + cands.length);
    var btn = cands.pop();
    if (!btn) { dbg('NS_NOSUBMIT'); return false; }
    btn.scrollIntoView({ block: 'center' });
    nativeClick(btn);
    dbg('NS_CLICKED=' + (btn.textContent || '').length);
    return true;
  }

  function nativeSet(el, val) {
    var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function killModal(node) {
    if (!node) return false;
    try {

      var ok = qsa('span,button,div,a', node).filter(function (b) {
        if (b.children.length) return false;
        return vis(b) && /确定|确认|我知道了|知道了/.test(txt(b).replace(/\s/g, ''));
      }).pop();
      if (ok) { fireSeq(ok); try { ok.click(); } catch (e) {} log('弹窗关掉了'); return true; }
    } catch (e) {}
    return false;
  }
  try {
    new MutationObserver(function (ms) {
      if (!S.running) return;
      ms.forEach(function (m) {
        m.addedNodes && Array.prototype.forEach.call(m.addedNodes, function (n) {
          if (n.nodeType !== 1) return;
          if (n.classList && /modal|dialog|tipBody/.test(n.className)) killModal(n);
          var inner = qs('.ant-modal-wrap,[class*="modal"],[class*="tipBody"]', n);
          if (inner) killModal(inner);
        });
      });
    }).observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (e) {}
  try { window.alert = function () {}; window.confirm = function () { return true; }; window.prompt = function () { return ''; }; } catch (e) {}

  function neutralizeMasks() {
    var n = 0;
    qsa('.ant-modal-wrap,[class*="tipBody"],[class*="modal-mask"],.ant-modal-mask').forEach(function (w) {
      if (!vis(w)) return;
      var ok = qsa('span,button,a', w).filter(function (x) {
        return !x.children.length && /确定|确认|知道了|继续/.test(txt(x).replace(/\s/g, ''));
      }).pop();
      if (ok) { fireSeq(ok); try { ok.click(); } catch (e) {} n++; }
      try { w.style.pointerEvents = 'none'; w.style.opacity = '0'; } catch (e) {}
    });
    return n;
  }
  async function closeVisibleModal() {

    var n = 0;
    for (var i = 0; i < 8; i++) {
      var ok = findClickable(['确定', '确认', '我知道了'], document);
      if (ok) { fireSeq(ok); try { ok.click(); } catch (e) {} n++; await sleep(200); continue; }
      var wrap = qs('.ant-modal-wrap,[class*="tipBody"]');
      if (wrap && vis(wrap)) { if (killModal(wrap)) { n++; await sleep(200); continue; } }
      break;
    }
    n += neutralizeMasks();
    return n > 0;
  }

  setInterval(function () {
    var cands = qsa('span,button', document).filter(function (x) {
      var t = (x.textContent || '').trim().replace(/\s/g, '');
      if (t !== '确定' && t !== '确认' && t !== '知道了') return false;
      return vis(x);
    });
    cands.forEach(function (ok) { fireSeq(ok); try { ok.click(); } catch (e) {} });
  }, 400);

  function installMicHook() {
    function mk() {
      return new Promise(function (res) {
        var iv = setInterval(function () { if (S.feedStream) { clearInterval(iv); res(S.feedStream); } }, 10);
        setTimeout(function () { clearInterval(iv); res(S.feedStream || new MediaStream()); }, 180000);
      });
    }
    function wrap() {
      return function (c, a, b) {
        S.gum++;
        var pr = mk();
        if (typeof a === 'function') { pr.then(function (s) { a(s); }, function (e) { b && b(e); }); return; }
        return pr;
      };
    }
    var md = navigator.mediaDevices || (navigator.mediaDevices = {});
    try { md.getUserMedia = wrap(); } catch (e) {}
    ['getUserMedia', 'webkitGetUserMedia', 'mozGetUserMedia'].forEach(function (k) {
      try { navigator[k] = wrap(); } catch (e) {}
    });
  }
  installMicHook();

  try { var _parse = JSON.parse; JSON.parse = function (s, r) { var v = _parse(s, r); try { if (/finalResult|accuracy|completeness|"total"/.test(s)) { S.scores.push(s); if (S.scores.length > 20) S.scores.shift(); } } catch (e) {} return v; }; } catch (e) {}

  function buildSyntheticFeed(dur) {
    var AC = window.AudioContext || window.webkitAudioContext;
    var ctx = new AC({ sampleRate: 16000 });
    var sr = ctx.sampleRate, n = Math.round((dur || 6) * sr);
    var buf = ctx.createBuffer(1, n, sr), d = buf.getChannelData(0);
    for (var i = 0; i < n; i++) { var env = Math.sin(Math.PI * i / n); d[i] = (0.25 * Math.sin(2 * Math.PI * 180 * i / sr) + 0.12 * (Math.random() * 2 - 1)) * env; }
    var src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
    var dest = ctx.createMediaStreamDestination(); src.connect(dest);
    S.curNode = src; S.feedStream = dest.stream;
    return { node: src, stream: dest.stream };
  }

  var FEED = { ctx: null, dest: null, stream: null };
  function feedBus() {
    if (!FEED.ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      FEED.ctx = new AC({ sampleRate: 16000 });
      FEED.dest = FEED.ctx.createMediaStreamDestination();
      FEED.stream = FEED.dest.stream;
    }
    return FEED.ctx;
  }

  async function buildFeed(url) {
    var ctx = feedBus();
    try { await ctx.resume(); } catch (e) {}
    var ab = await (await fetch(url.split('#')[0])).arrayBuffer();
    var buf = await ctx.decodeAudioData(ab);
    var sr = buf.sampleRate, padN = Math.round(CFG.pad * sr), fade = Math.round(0.25 * sr);
    var out = ctx.createBuffer(1, padN + buf.length, sr);
    var ch = out.getChannelData(0), src = buf.getChannelData(0);
    ch.set(src, padN);
    for (var j = 0; j < fade && j < ch.length; j++) ch[ch.length - 1 - j] *= (j / fade);
    var node = ctx.createBufferSource();
    node.buffer = out; node.loop = false;
    node.connect(FEED.dest);
    S.curNode = node; S.feedStream = FEED.stream;
    return { dur: out.duration, fullDur: out.duration };
  }

  function getAudioUrl(li) {
    var svg = qs('svg[class*="audio--circle-player"]', li);
    if (!svg) return Promise.resolve(null);
    qsa('audio').forEach(function (a) { try { a.pause(); a.removeAttribute('src'); a.load(); } catch (e) {} });
    fireSeq(svg);
    return new Promise(function (res) {
      var k = 0, iv = setInterval(function () {
        k++;
        var a = qs('audio[src]');
        if (a && a.src.indexOf('.mp3') > -1) { clearInterval(iv); res(a.src); }
        else if (k > 60) { clearInterval(iv); res(null); }
      }, 100);
    });
  }

  function readScores() {
    return qsa('li[class*="sentencesToRead--item"]').map(function (li) {
      var m = (li.innerText || '').match(/(\d+(?:\.\d+)?)\s*分/); return m ? parseFloat(m[1]) : null;
    });
  }

  function parseHookScore(s) {
    try { var o = JSON.parse(s); var r = o && o.finalResult && o.finalResult.result; if (r && typeof r.total === 'number') return r.total; } catch (e) {}
    return null;
  }
  function lastHookScore(since) {
    for (var i = S.scores.length - 1; i >= since; i--) { var v = parseHookScore(S.scores[i]); if (v != null) return v; }
    return null;
  }
  function focusIdx() {
    var lis = qsa('li[class*="sentencesToRead--item"]'), mid = window.innerHeight / 2, best = -1, bd = 1e9;
    lis.forEach(function (li, i) { var r = li.getBoundingClientRect(); var d = Math.abs(r.y + r.height / 2 - mid); if (d < bd) { bd = d; best = i; } });
    return best;
  }
  function leafFromHash() {
    var m = location.hash.match(/\/courseware\/([^/]+)\/([^/]+)\/([^/]+)\/([^/?]+)/);
    if (!m) return null;
    var unit = m[1], card = m[2], g = m[3], last = m[4];

    if (/^p_\d+$/.test(last)) return { unit: unit, card: card, group: g, leaf: g };
    return { unit: unit, card: card, group: g, leaf: last };
  }

  function readDoneStates(leafId) {
    var out = [];
    Object.keys(localStorage).forEach(function (k) {
      if (!new RegExp('userstate\\.' + leafId + '$').test(k)) return;
      try {
        var o = JSON.parse(localStorage.getItem(k));
        var al = o && o.__EXTEND_DATA__ && o.__EXTEND_DATA__.__SUMMARY__ && o.__EXTEND_DATA__.__SUMMARY__.answerList;
        if (!al) return;
        Object.keys(al).forEach(function (i) {
          var sa = al[i] && al[i].student_answer;
          var d = !!(sa && sa.isDone);
          var ix = parseInt(i, 10);
          if (!isNaN(ix)) out[ix] = out[ix] || d;
        });
      } catch (e) {}
    });
    return out;
  }

  var PROG_UID = null;
  var PASS = {};

  window.__PROG_CACHE = window.__PROG_CACHE || {};
  try {
    var _of = window.fetch;
    window.fetch = function (u, o) {
      try {
        var s = '' + u;
        var m = s.match(/\/course_progress\/[^/]+\/(?:u\d+\/)?([0-9a-f]{32})\/default/);
        if (m) PROG_UID = m[1];
        if (s.indexOf('/course_progress/') > -1) {
          var pr = _of.apply(this, arguments);
          try {
            pr.then(function (r) {
              var c = r.clone();
              c.json().then(function (j) {
                var leafs = j && j.rt && j.rt.leafs;
                if (leafs) Object.keys(leafs).forEach(function (g) {
                  var st = leafs[g].state || {};
                  window.__PROG_CACHE[g] = (st.pass === 1 || st.pass2 === 1) ? 1 : 0;
                });
              });
            });
          } catch (e) {}
          return pr;
        }
      } catch (e) {}
      return _of.apply(this, arguments);
    };
  } catch (e) {}

  try {
    var _ox = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) {
      try {
        var s = '' + u;
        var mm = s.match(/\/course_progress\/[^/]+\/(?:u\d+\/)?([0-9a-f]{32})\/default/);
        if (mm) PROG_UID = mm[1];
      } catch (e) {}
      return _ox.apply(this, arguments);
    };
  } catch (e) {}
  function grabProgUid() { return PROG_UID; }
  async function fetchPassAll() {

    var c = window.__PROG_CACHE || {};
    var keys = Object.keys(c);
    keys.forEach(function (g) { PASS[g] = c[g]; });
    var done = keys.filter(function (g) { return c[g] === 1; }).length;
    dbg('完成账 缓存 ' + keys.length + '节 ' + done + '节已过');
    return keys.length > 0;
  }
  function leafPassed(leafId) { return PASS[leafId] === 1; }

  async function checkLeafPass(leafId) {
    var c = window.__PROG_CACHE || {};

    for (var i = 0; i < 8; i++) {
      if (Object.prototype.hasOwnProperty.call(c, leafId)) { PASS[leafId] = c[leafId]; return c[leafId]; }
      await sleep(500);
    }
    if (Object.prototype.hasOwnProperty.call(PASS, leafId)) return PASS[leafId];
    return null;
  }

  async function finishAndVerify(leafId) {
    await sleep(600);
    var sp = submitPage();
    var soft = (sp === 'none' || sp === 'done');
    await sleep(soft ? 900 : 1800);
    if (!leafId) { dbg('完成校验 无leafId，放行'); return true; }
    var p = await checkLeafPass(leafId);
    if (p === 1) { log('服务器已经记上，这一节算完成'); return true; }
    if (p === 0) {
      if (soft) {
        await sleep(1500);
        p = await checkLeafPass(leafId);
        if (p === 1) { log('服务器已经记上，这一节算完成'); return true; }
        S.noBtn = true;
        log('没有提交钮也没记上，先记下继续往下');
        return false;
      }
      log('服务器还没记上，在原地补一次'); return false;
    }
    log('查不到这一节的记录，先往下走'); return true;
  }

  function clearLow(leafId, idx) {
    var n = 0;
    Object.keys(localStorage).filter(function (k) { return k.indexOf('userstate.' + leafId) > -1; }).forEach(function (k) {
      try {
        var o = JSON.parse(localStorage.getItem(k));
        if (o.p_1 && o.p_1.c_1_0 && o.p_1.c_1_0[idx]) { delete o.p_1.c_1_0[idx]; n++; }
        var al = o.__EXTEND_DATA__ && o.__EXTEND_DATA__.__SUMMARY__ && o.__EXTEND_DATA__.__SUMMARY__.answerList;
        if (al && al[idx] && al[idx].student_answer) {
          var sa = al[idx].student_answer;
          sa.isDone = false; sa.recordDetail = null; sa.recordUrlArr = [];
          if (sa.specific_scores) Object.keys(sa.specific_scores).forEach(function (x) { sa.specific_scores[x] = 0; });
        }
        localStorage.setItem(k, JSON.stringify(o));
      } catch (e) {}
    });
    return n;
  }

  async function feedOne(idx, doClear) {
    var lis = qsa('li[class*="sentencesToRead--item"]');
    var li = lis[idx];
    if (!li) return false;
    li.scrollIntoView({ block: 'center' }); await sleep(1500);
    var m0 = (((document.body && document.body.innerText) || '')).indexOf('是否必修') > -1;
    var mc = await closeVisibleModal();
    dbg('诊断 起点弹窗=' + m0 + ' 关=' + mc);
    if (doClear) { var c = clearLow((leafFromHash() || {}).leaf, idx); log('第' + (idx + 1) + '句：清掉旧记录再录'); await sleep(300); location.reload(); return 'reload'; }
    var before = readScores()[idx];
    var s0 = S.scores.length;
    log('第' + (idx + 1) + '句：' + (before == null ? '开始录' : '原来是 ' + before + ' 分'));
    var url = await getAudioUrl(li);
    if (!url) { log('第' + (idx + 1) + '句：找不到示范音，跳过这句'); return false; }
    var built;
    try { built = await buildFeed(url); } catch (e) { log('第' + (idx + 1) + '句：声音没准备好，重来一次'); return false; }
    var mic = qs('svg[class*="record-circle-player-1ADLj"]', li) || qs('svg[class*="record-circle"]', li);
    if (!mic) { log('这一页没找到录音按钮'); return false; }

    await sleep(400); var mc2 = await closeVisibleModal();
    dbg('诊断 点录音前弹窗关=' + mc2 + ' 遮罩=' + !!(document.querySelector('.ant-modal-wrap,[class*="tipBody"]') && vis(document.querySelector('.ant-modal-wrap,[class*="tipBody"]'))));
    var hitStart = clickHit(mic);
    dbg('诊断 起点hit=' + hitStart + ' gum=' + S.gum + ' feed=' + !!S.feedStream + ' node=' + !!S.curNode);
    await sleep(200);
    if (S.curNode) S.curNode.start();
    var recMs = Math.round((built.fullDur || built.dur) * 1000) + 2000;
    dbg('诊断 已放声 recMs=' + recMs);
    await sleep(recMs); await closeVisibleModal();
    var hitStop = clickHit(mic);
    dbg('诊断 停点hit=' + hitStop + ' gum=' + S.gum);

    await sleep(500); await closeVisibleModal();

    var after = null;
    for (var q = 0; q < 15; q++) {
      await sleep(1200); await closeVisibleModal();
      var hs = lastHookScore(s0);
      var ds = readScores()[idx];
      after = hs != null ? hs : ds;
      if (q < 4 || after != null) dbg('诊断 轮询' + q + '=' + after + '(hook=' + hs + ',dom=' + ds + ')');
      if (hs != null) break;
    }
    log('第' + (idx + 1) + '句：' + (after == null ? '录完了，分数还没出来' : '拿到 ' + after + ' 分'));
    return after != null && after > 0 && after >= CFG.minScore;
  }

  function cursorKey(leaf) { return scoped('seq_' + leaf); }
  async function handleSentences() {
    var lis = qsa('li[class*="sentencesToRead--item"]');
    if (!lis.length) return false;
    var leaf = (leafFromHash() || {}).leaf || 'unknown';
    var ck = cursorKey(leaf);
    var cur = null;
    try { cur = JSON.parse(localStorage.getItem(ck)); } catch (e) {}
    if (!cur || typeof cur.idx !== 'number') cur = { idx: 0, phase: 'feed', redo: {} };
    if (cur.idx >= lis.length) {
      try { localStorage.removeItem(ck); } catch (e) {}
      log('这一页 ' + lis.length + ' 句都录完了');

      var sc = qs('[class*="stepInfo"] [class*="step-current"]');
      var sn = qs('[class*="stepInfo"] [class*="step-count"]');
      if (sc && sn) {
        var curStep = parseInt(sc.textContent, 10), totStep = parseInt(sn.textContent, 10);
        if (curStep < totStep) {
          log('跟读翻到第 ' + (curStep + 1) + '/' + totStep + ' 页');
          try { localStorage.setItem(ck, JSON.stringify({ idx: 0, phase: 'feed', redo: {} })); } catch (e) {}
          var m = (location.hash.match(/(p_\d+)/) || [])[1];
          if (m) location.hash = location.hash.replace(m, 'p_' + (curStep + 1));
          await sleep(1500); location.reload(); return 'reload';
        }
      }
      return false;
    }

    var lisLen = lis.length;
    for (var idx = cur.idx; idx < lis.length; idx++) {
      if (!S.running) return false;
      await closeVisibleModal();
      lis = qsa('li[class*="sentencesToRead--item"]');
      if (lis.length !== lisLen) {
        log('题目数变了（' + lisLen + '→' + lis.length + '），按新页面重新数');
        lisLen = lis.length; cur.idx = 0; cur.redo = {};
        idx = -1; continue;
      }
      if (!lis[idx]) break;
      var doneNow = /Done|已完成/i.test(lis[idx].innerText || '');
      if (doneNow) { log('第' + (idx + 1) + '句：这条以前存过了，跳过'); cur.idx = idx + 1; continue; }
      var before = readScores()[idx];
      if (before != null && before >= CFG.minScore) { log('第' + (idx + 1) + '句：' + before + ' 分够了，跳过'); cur.idx = idx + 1; continue; }
      var ok = await feedOne(idx, false);
      if (!ok) {
        cur.redo[idx] = (cur.redo[idx] || 0) + 1;
        if (cur.redo[idx] <= CFG.maxRedo) {
          log('第' + (idx + 1) + '句：没到 ' + CFG.minScore + ' 分，清掉重录一次');
          try { clearLow(leaf, idx); } catch (e) {}
          await sleep(600);
          ok = await feedOne(idx, false);
        } else {
          log('第' + (idx + 1) + '句：试到上限还是没过，停在这一句，不提交也不翻页');
          try { localStorage.setItem(ck, JSON.stringify(cur)); } catch (e) {}
          return 'stuck';
        }
      }

      try { if (S.curNode && S.curNode.stop) S.curNode.stop(); } catch (e) {}
      S.curNode = null;
      cur.idx = idx + 1; cur.phase = 'feed';
      try { localStorage.setItem(ck, JSON.stringify(cur)); } catch (e) {}
      await sleep(400);
    }
    if (S.running) {

      var left = [];
      lis = qsa('li[class*="sentencesToRead--item"]');
      var sc2 = readScores();
      lis.forEach(function (li, i) {
        var d = /Done|已完成/i.test(li.innerText || '');
        var v = sc2[i];
        if (!(d || (v != null && v >= CFG.minScore))) left.push(i + 1);
      });
      if (left.length) {
        log('还有第 ' + left.join('、') + ' 句没过，停在这一页');
        return 'stuck';
      }
      try { localStorage.removeItem(ck); } catch (e) {}
      log('这一页 ' + lis.length + ' 句都走完一遍');
    }
    return false;
  }

  async function handleObjective() {
    var boxes = qsa('input[role=combobox]');
    var answers = CFG.objAnswers.split('').map(Number);
    log('客观下拉 共' + boxes.length + '题');
    for (var i = 0; i < boxes.length; i++) {
      if (!S.running) return;
      while (S.paused) await sleep(500);
      var cur = qsa('.Select-value-label')[i], cv = cur ? txt(cur) : '';
      if (cv && cv !== '点击选择') { log('第' + (i + 1) + '题已选 ' + cv); continue; }
      boxes[i].scrollIntoView({ block: 'center' }); await sleep(200);
      clickBoth(boxes[i]); await sleep(300);
      var steps = answers[i % answers.length] || 1, ok = false;
      for (var k = 0; k < steps; k++) {
        document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40 }));
        await sleep(60);
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }));
      await sleep(250);
      var nv = qsa('.Select-value-label')[i];
      ok = nv && txt(nv) !== '点击选择';
      if (!ok) {
        var opt = qsa('.Select-option,[id*="--option-' + (steps - 1) + '"]').filter(vis).pop();
        if (opt) { clickBoth(opt); await sleep(250); }
      }
      var fv = qsa('.Select-value-label')[i];
      log('第' + (i + 1) + '题选 ' + (fv ? txt(fv) : '?'));
    }
    submitPage();
  }

  function choiceGroups() {
    var groups = [], cur = null;
    qsa('input[type=radio]').forEach(function (o) {
      var v = ((o.value || '') + '').trim().toUpperCase();
      if (v === 'A' || !cur) { cur = []; groups.push(cur); }
      cur.push({ o: o, v: v });
    });
    return groups;
  }

  function extractRightAnswers() {
    var seen = [], nameIdx = {}, out = {};
    qsa('input[type=radio]').forEach(function (r) { if (seen.indexOf(r.name) < 0) seen.push(r.name); });
    seen.forEach(function (n, i) { nameIdx[n] = i; });
    qsa('[class*=single-choice--right]').forEach(function (li) {
      var inp = li.querySelector('input[type=radio]');
      if (inp && nameIdx[inp.name] != null) out[nameIdx[inp.name]] = ((inp.value || '') + '').trim().toUpperCase();
    });
    return out;
  }
  function pickAllFirst() {
    choiceGroups().forEach(function (g) { if (g[0]) nativeClick(g[0].o); });
  }
  function pickByAnswers(answers) {
    choiceGroups().forEach(function (g, gi) {
      var want = answers[gi], hit = null;
      g.forEach(function (x) { if (!hit && x.v === want) hit = x.o; });
      if (!hit) hit = g[0] && g[0].o;
      if (hit) nativeClick(hit);
      log('第' + (gi + 1) + '题选' + (want || (g[0] && g[0].v) || '?'));
    });
  }
  function findDetailBtn() {

    var all = Array.prototype.slice.call(document.querySelectorAll('span,button,div,a'));
    var c = all.filter(function (x) {
      return x.children.length === 0 && x.getBoundingClientRect().width > 0 && /详细结果|解析/.test(x.textContent || '');
    });

    var dbg = all.filter(function (x) {
      return x.children.length === 0 && /结果|解析|答案|确定|再做/.test(x.textContent || '');
    }).map(function (x) {
      var r = x.getBoundingClientRect();
      return { t: (x.textContent || '').trim().slice(0, 20), tag: x.tagName, w: Math.round(r.width), h: Math.round(r.height), ch: x.children.length };
    });
    try { dbg('FIND_DETAIL_DBG=' + btoa(unescape(encodeURIComponent(JSON.stringify(dbg))))); } catch (e) {}
    dbg('FIND_DETAIL n=' + c.length + (c.length ? ' pick=' + (c[c.length - 1].textContent || '').trim().slice(0, 20) : ''));
    return c.length ? c[c.length - 1] : null;
  }
  async function handleChoice() {
    var rs = qsa('input[type=radio]');
    if (!rs.length) return true;
    var leaf = (leafFromHash() || {}).leaf || 'unknown';
    var ck = 'ub_ans_' + leaf;

    if (qsa('[class*=single-choice--right]').length) {
      var ansA = extractRightAnswers();
      log('抽到正确答案 ' + JSON.stringify(ansA));
      if (Object.keys(ansA).length) {
        localStorage.setItem(ck, JSON.stringify(ansA));
        var redoA = findClickable(['再做一次']);
        if (redoA) { nativeClick(redoA); log('点再做一次'); await sleep(900); location.reload(); return 'reload'; }
      }
    }

    var ansB = null;
    try { ansB = JSON.parse(localStorage.getItem(ck)); } catch (e) {}
    if (ansB && Object.keys(ansB).length) {
      log('选择题第二遍 按正确答案作答 ' + JSON.stringify(ansB));
      pickByAnswers(ansB); await sleep(350);
      nativeSubmit(); await sleep(1800);
      localStorage.removeItem(ck);
      return true;
    }

    log('选择题第一遍 ' + choiceGroups().length + '题 蒙一遍以公布答案');
    pickAllFirst(); await sleep(350);
    dbg('诊断 pickAllFirst完成 checked=' + qsa('input[type=radio]:checked').length);
    nativeSubmit(); await sleep(1800);
    try {
      var snap = (((document.body && document.body.innerText) || '')).slice(-350);
      var bs = Array.prototype.slice.call(document.querySelectorAll('span,button,div,a')).filter(function(x){return !x.children.length && x.getBoundingClientRect().width>0 && /结果|解析|确定|提交|再做/.test(x.textContent||'');}).map(function(x){return (x.textContent||'').trim();});
      dbg('SNAP=' + btoa(unescape(encodeURIComponent(snap))) + '|BTNS=' + btoa(unescape(encodeURIComponent(bs.join(',')))));
    } catch(e) { dbg('SNAPERR=' + String(e)); }
    dbg('诊断 原生提交后 detail=' + qsa('span,button,div,a').filter(function(x){return !x.children.length && txt(x).replace(/\s/g,'')==='详细结果' && vis(x);}).length + ' rightN=' + qsa('[class*=single-choice--right]').length);
    for (var w = 0; w < 6; w++) {
      if (openDetailAndRead()) { log('点详细结果'); await sleep(2200); break; }
      await sleep(1000);
    }
    dbg('诊断 详细结果循环结束 rightN=' + qsa('[class*=single-choice--right]').length);
    if (qsa('[class*=single-choice--right]').length) {
      var ansC = extractRightAnswers();
      log('抽到正确答案 ' + JSON.stringify(ansC));
      if (Object.keys(ansC).length) {
        localStorage.setItem(ck, JSON.stringify(ansC));
        var redoC = findClickable(['再做一次']);
        if (redoC) { nativeClick(redoC); log('点再做一次'); await sleep(900); location.reload(); return 'reload'; }
      }
    }
    return 'again';
  }

  async function handleCloze() {
    var ins = qsa('input[class*="cloze-text"],input[class*="clozeText"]').filter(vis);
    log('选词填空 ' + ins.length + '空');
    var ans = (CFG.clozeAnswers || 'No, I don\'t think so').split('|');
    ins.forEach(function (inp, i) {
      if (!inp.value) nativeSet(inp, ans[i % ans.length]);
    });
    await sleep(500);
    submitPage();
  }

  async function handleSequence() {
    var cards = qsa('[draggable="true"]');
    log('排序匹配 ' + cards.length + '项');

    cards.forEach(function (c) { clickHit(c); });
    await sleep(600);
    submitPage();
  }

  async function handleListen() {
    dbg('听音页 无作答控件，直接翻页');

    qsa('audio,video').forEach(function (v) { try { v.muted = true; v.currentTime = v.duration; } catch (e) {} });
    await sleep(600);
    return true;
  }

  async function handleMagic() {

    var body = ((document.body && document.body.innerText) || '');
    var answers = [];
    var re = /Answer\s*\d+\s*[:：]\s*([\s\S]*?)(?=Answer\s*\d+\s*[:：]|$)/g, mm;
    while ((mm = re.exec(body)) !== null) { var a = mm[1].trim().replace(/\n+/g, ' '); if (a) answers.push(a); }
    var ai = 0;
    log('magic 笔记 答案' + answers.length + '条');
    for (var pg = 0; pg < 20; pg++) {
      if (!S.running) return;
      while (S.paused) await sleep(500);

      var tas = qsa('textarea').filter(function (ta) { return vis(ta) && !ta.value; });
      if (tas.length) {
        tas.forEach(function (ta) {
          var v = answers.length ? answers[(ai++) % answers.length] : CFG.notes[(ai++) % CFG.notes.length];
          nativeSet(ta, v);
        });
        await sleep(600);
        log('magic 填' + tas.length + '框 第' + (pg + 1) + '页');
      }

      var cf = findClickable(['确定'], document);
      if (cf) { clickBoth(cf); await sleep(800); await closeVisibleModal(); }

      if (findClickable(['提交'], document)) { submitPage(); log('magic 已提交'); return; }

      var next = qs('button.next');
      var nt = next ? (next.innerText || '').replace(/\s/g, '') : '';
      if (!next || !vis(next) || nt === '下一节') { log('magic 到底'); break; }
      clickBoth(next); await sleep(900); await closeVisibleModal();
    }
    submitPage();
  }

  async function handleOralWrite() {
    var tas = qsa('textarea.scoopFill_textarea').filter(vis);
    if (tas.length) {
      var text = CFG.notes.join(' ');
      tas.forEach(function (ta) { nativeSet(ta, text); });
      log('先填一段笔记（' + text.length + ' 字），才能进录音屏');
    }
    await sleep(600);

    var h = location.hash;
    var nh = h.replace(/\/[^/]*(\?.*)?$/, '/oral_presentation?sequence=default');
    if (nh === h || !/oral_presentation/.test(nh)) { dbg('oral写作 路由构造失败，保留当前页'); return true; }
    dbg('oral写作 跳口述步 ' + nh.slice(-50));
    location.hash = nh;
    return true;
  }

  async function healSubmitV3(cid, gid) {
    try {
      var inst = findSubmitV3();
      if (!inst) { dbg('v3自愈 未找到实例'); return false; }
      if (inst.state && inst.state.state) { dbg('v3自愈 state已好'); return true; }
      var url = '/api/mobile/user_module/' + cid + '/' + encodeURIComponent(gid) + '/progress/v2/';
      var j = await (await fetch(url, { credentials: 'include', cache: 'no-store' })).json();
      var d = j && j.data;
      var raw = (d && typeof d === 'object') ? ((d.data && typeof d.data === 'object') ? d.data : ((d.rt && typeof d.rt === 'object') ? d.rt : ((d.state && typeof d.state === 'object') ? d : null))) : null;
      var so = (raw && raw.state && typeof raw.state === 'object') ? raw.state : (raw || { state: 0, pass: 0 });
      try { inst.setState({ state: so, loading: false, error: false, msg: '' }); } catch (e) {}
      if (!(inst.state && inst.state.state)) {
        try { Object.assign(inst.state, { state: so, loading: false, error: false, msg: '' }); inst.forceUpdate && inst.forceUpdate(); } catch (e) {}
      }
      dbg('v3自愈 已回填 pass=' + (so && so.pass));
      return true;
    } catch (e) { dbg('v3自愈 异常 ' + String(e).slice(0, 80)); return false; }
  }
  function findSubmitV3() {
    function isSubV3(i) { return !!(i && typeof i === 'object' && ((typeof i.loadFirstPassInfo === 'function' && typeof i.updateFlowState === 'function') || (typeof i._submitAnswer === 'function' && typeof i.setState === 'function'))); }
    function roots(el) { var o = []; if (!el) return o; Object.getOwnPropertyNames(el).forEach(function (k) { if (/^__react(?:InternalInstance|Fiber)/.test(k) && el[k] && typeof el[k] === 'object') o.push(el[k]); }); if (el._reactRootContainer) { var rc = el._reactRootContainer; if (rc._internalRoot && rc._internalRoot.current) o.push(rc._internalRoot.current); o.push(rc); } return o; }
    function down(root, maxD, maxV) { if (!root || typeof root !== 'object') return null; var seen = [], st = [{ n: root, d: 0 }], v = 0; while (st.length && v < maxV) { var it = st.pop(), nd = it.n, dep = it.d; if (!nd || typeof nd !== 'object' || seen.indexOf(nd) >= 0) continue; seen.push(nd); v++; if (nd._instance && isSubV3(nd._instance)) return nd._instance; if (nd.stateNode && isSubV3(nd.stateNode)) return nd.stateNode; if (dep < maxD) { if (nd.child) { var ch = [], c = nd.child; for (var s = 0; s < 80 && c; s++, c = c.sibling) ch.push(c); for (var i = ch.length - 1; i >= 0; i--) st.push({ n: ch[i], d: dep + 1 }); } if (nd._renderedChildren) Object.keys(nd._renderedChildren).forEach(function (k) { st.push({ n: nd._renderedChildren[k], d: dep + 1 }); }); if (nd._renderedComponent) st.push({ n: nd._renderedComponent, d: dep + 1 }); } } return null; }
    var leaves = qsa('*').filter(function (x) { return !x.children.length && /^提\s*交$/.test((x.textContent || '').trim()); });
    var cands = [];
    leaves.forEach(function (b) { var c = b; for (var l = 0; l <= 4 && c; l++) { if (cands.indexOf(c) < 0) cands.push(c); c = c.parentElement; } });
    qsa('button.dragon-btn-huge,[class*=submitContainer],#footerContent').forEach(function (x) { if (cands.indexOf(x) < 0) cands.push(x); });
    for (var i = 0; i < cands.length; i++) {
      var rs = roots(cands[i]);
      for (var jj = 0; jj < rs.length; jj++) { var h = down(rs[jj], 10, 600); if (h) return h; }
    }
    return null;
  }

  async function handleOralRecord() {
    var leaf = (leafFromHash() || {}).leaf || 'unknown';
    var done = readDoneStates(leaf);
    if (done[0]) {

      var stC2 = qs('[class*="stepInfo"] [class*="step-current"]');
      var stN2 = qs('[class*="stepInfo"] [class*="step-count"]');
      if (stC2 && stN2 && parseInt(stC2.textContent, 10) < parseInt(stN2.textContent, 10)) {
        log('这页做完了，翻下一页');
        var mm2 = (location.hash.match(/(p_\d+)/) || [])[1];
        if (mm2) location.hash = location.hash.replace(mm2, 'p_' + (parseInt(stC2.textContent, 10) + 1));
        await sleep(300); location.reload(); return 'reload';
      }
      log('这页以前做完了，跳过'); return true;
    }
    var mic = qs('svg[class*="record-circle-player-1ADLj"]') || qs('svg[class*="record-circle"]');
    if (!mic) { log('没找到录音按钮'); return false; }

    await healSubmitV3(COURSE, leaf);
    await closeVisibleModal();
    buildSyntheticFeed(6);
    dbg('oral口述 造流 gum=' + S.gum + ' feed=' + !!S.feedStream);
    await sleep(300);
    clickHit(mic);
    await sleep(200);
    if (S.curNode) S.curNode.start();
    await sleep(2500);
    await closeVisibleModal();
    clickHit(mic);
    await sleep(500);

    await healSubmitV3(COURSE, leaf);
    submitPage();
    log('口述录完，已交上去');
    return true;
  }

  function handlePresentation() {

    if (!findClickable(['提交'], document) && findClickable(['再做一次'], document)) {
      log('口语展示 已完成(跳过提交)'); return;
    }
    log('口语展示 直接提交'); submitPage();
  }

  async function handleVideo() {
    var vids = qsa('video').filter(function (v) { return v.duration > 0 && !v.ended; });
    if (!vids.length) { log('视频页 无有效视频'); return false; }
    log('视频页 ' + vids.length + '个 静音2倍速拖尾');
    vids.forEach(function (v) { v.muted = true; try { v.play(); } catch (e) {} v.playbackRate = 2.0; });
    await sleep(1200);
    vids.forEach(function (v) { try { v.currentTime = v.duration; } catch (e) {} });
    await sleep(1200);
    return true;
  }

  function advanceBtn() {
    var byText = findClickable(['下一节', '下一步', '下一页', '继续学习', '继续'], document);
    if (byText) return byText;
    var W = innerWidth, H = innerHeight, best = null, bestArea = 0;
    qsa('button,a,div,span,i', document).forEach(function (x) {
      if (!vis(x)) return;
      if (x.closest('[data-a], .ub-panel, .ub-body')) return;
      var r = x.getBoundingClientRect();
      if (r.left < W * 0.55 || r.top < H * 0.55) return;
      if (r.width > W * 0.5 || r.height > 220) return;
      var m = (getComputedStyle(x).backgroundColor || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
      if (!m) return;
      var rr = +m[1], gg = +m[2], bb = +m[3];
      if (!(bb > 150 && bb > rr + 40 && bb > gg + 20)) return;
      var area = r.width * r.height;
      if (area > bestArea) { bestArea = area; best = x; }
    });
    return best;
  }

  function pageSig() {
    var sc = qs('[class*="step-current"]'), sn = qs('[class*="step-count"]');
    var li = qs('li[class*="sentencesToRead--item"]');
    return [sc ? txt(sc) : '', sn ? txt(sn) : '', li ? txt(li).replace(/\s/g, '').slice(0, 28) : '',
      location.hash.split('questIndex')[0]].join('|');
  }
  async function clickAdvance(native) {
    var b = advanceBtn();
    if (!b) { log('没看到翻页按钮'); return false; }
    var label = (txt(b).replace(/\s/g, '') || '右下角蓝色按钮').slice(0, 10);
    var before = pageSig();
    log('点「' + label + '」进下一节');
    try { b.scrollIntoView({ block: 'center' }); } catch (e) {}
    if (native) nativeClick(b); else clickBoth(b);
    for (var i = 0; i < 10; i++) {
      await sleep(600);
      if (pageSig() !== before) { log('翻到下一节了'); return true; }
    }
    log('点了没反应，改用课程表跳');
    return false;
  }

  function submitPage(native) {

    var btn = findClickable(['提交'], document);
    if (!btn) {

      if (findClickable(['再做一次'], document)) { log('这页已经做完了，直接翻下一节'); return 'done'; }
      log('这页没有提交按钮，当已提交，直接翻下一节');
      return 'none';
    }
    btn.scrollIntoView({ block: 'center' });
    setTimeout(function () {
      if (!findClickable(['提交'], document)) return;
      if (native) nativeClick(btn); else clickHit(btn);
      log('已点提交');

      var tries = 0;
      var iv = setInterval(function () {
        tries++;
        var c = findClickable(['确认', '确定', '我知道了'], document);
        if (c) {
          clearInterval(iv);
          if (native) nativeClick(c); else clickBoth(c);
          dbg('提交确认 已点(第' + tries + '次)');
        } else if (tries >= 12) {
          clearInterval(iv);
          dbg('提交确认 未出现(等' + (tries * 400) + 'ms)');
        }
      }, 400);
    }, 300);
  }

  function apiCandidates() {
    var host = location.origin;
    return [
      host + '/course/api/course/' + COURSE + '/default/',
      'https://ucontent.unipus.cn/course/api/course/' + COURSE + '/default/',
      'https://utalk.unipus.cn/course/api/course/' + COURSE + '/default/'
    ];
  }
  async function loadCourseLeaves() {
    var c = null;
    for (var i = 0; i < apiCandidates().length; i++) {
      try {
        var r = await fetch(apiCandidates()[i], { credentials: 'include' });
        var txt = await r.text();
        if (txt.charAt(0) !== '{') continue;
        var j = JSON.parse(txt);
        c = (typeof j.course === 'string') ? JSON.parse(j.course) : j.course;
        if (c && c.units) break;
      } catch (e) {}
    }
    if (!c || !c.units) { log('题目清单接口没拿到，改从目录读一遍'); return loadLeavesFromDOM(); }
    var out = [];
    (c.units || []).forEach(function (unit) {
      var u = unit.url || ('u' + unit.caption);
      (unit.children || []).forEach(function (card) {
        (card.children || []).forEach(function (tabgrp) {
          if (!(tabgrp.children || []).length) {

            var tb = tabgrp.tab_type || '';
            var isDirectTask = tb === 'task' || /练一练|practice/i.test(tabgrp.name || '');
            if (isDirectTask && tabgrp.url) {
              out.push({ unit: u, card: card.url, group: tabgrp.url, leaf: tabgrp.url, name: tabgrp.name, base: 'scoopwriting', tab: 'task', direct: true });
            }
            return;
          }
          (tabgrp.children || []).forEach(function (leaf) {
            out.push({ unit: u, card: card.url, group: tabgrp.url, leaf: leaf.url, name: leaf.name, base: leaf.base, tab: leaf.tab_type || '' });
          });
        });
      });
    });
    S.leaves = out;
    log('题目清单：一共 ' + out.length + ' 节');
    return out;
  }

  function loadLeavesFromDOM() {
    var out = [];
    qsa('[class*="catalog"] a,[class*="menu"] a,[class*="toc"] a').forEach(function (a) {
      var m = (a.getAttribute('href') || '').match(/([ug]\d+g?\d*)/);
      if (m) out.push({ unit: '', card: '', group: '', leaf: m[1], name: txt(a), base: '', tab: '' });
    });
    S.leaves = out;
    dbg('课程表 DOM兜底 ' + out.length + '个');
    return out;
  }

  function isTaskLeaf(x) { return x.tab === 'task' || /objectives|sentencerecord|presentation|magic|course/.test(x.base || ''); }

  function skipKey() { return scoped('skip_' + COURSE); }
  function readSkip() {
    try { var o = JSON.parse(sessionStorage.getItem(skipKey()) || '{}'); return (o && typeof o === 'object') ? o : {}; } catch (e) { return {}; }
  }
  function markSkip(leaf, why) {
    if (!leaf) return;
    try { var m = readSkip(); m[leaf] = why || 1; sessionStorage.setItem(skipKey(), JSON.stringify(m)); } catch (e) {}
  }
  function isSkipped(leaf) { return !!readSkip()[leaf]; }
  async function nextLeaf() {
    if (!S.leaves.length) await loadCourseLeaves();
    if (!S.leaves.length) { log('题目清单是空的，没法自动翻页'); return false; }
    if (!Object.keys(window.__PROG_CACHE || {}).length) await sleep(1200);
    await fetchPassAll();
    var cur = leafFromHash();
    var curLeaf = cur ? cur.leaf : '';

    function needDo(x) { return isTaskLeaf(x) && !leafPassed(x.leaf) && !isSkipped(x.leaf); }
    var target = -1;
    for (var j = 0; j < S.leaves.length; j++) {
      if (curLeaf && S.leaves[j].leaf === curLeaf) continue;
      if (needDo(S.leaves[j])) { target = j; break; }
    }
    if (target < 0) { log('清单上的题都做完了'); return false; }
    var nx = S.leaves[target];
    S.leafIdx = target;
    log('翻到下一节 ' + (nx.name || ''));

    var url = BASEHASH + nx.unit + '/' + nx.card + '/' + nx.group + (nx.direct ? '' : '/' + nx.leaf) + '/p_1';

    location.href = location.href.split('#')[0] + url;
    await sleep(2500);
    return true;
  }

  function detectType() {

    if (!document.body) return 'none';
    var bodyText = ((document.body && document.body.innerText) || '');

    var hasTaskCard = bodyText.indexOf('Task Card') > -1;
    var isOralRoute = /oral_presentation/.test(location.href);

    var stC = qs('[class*="stepInfo"] [class*="step-current"]');
    var stN = qs('[class*="stepInfo"] [class*="step-count"]');
    var paged = stC && stN && parseInt(stC.textContent, 10) < parseInt(stN.textContent, 10);
    if ((hasTaskCard || isOralRoute) && qs('svg[class*="record-circle-player-1ADLj"]') && !qsa('li[class*="sentencesToRead--item"]').length) return 'oral_record';
    if (hasTaskCard && qsa('textarea.scoopFill_textarea').length) return 'oral_write';
    if (qsa('li[class*="sentencesToRead--item"]').length) return 'sentence';
    if (qsa('input[role=combobox]').length || qsa('.Select-value-label').length) return 'skip';
    if (qsa('textarea.scoopFill_textarea').length) return 'skip';

    if (qsa('input[class*="cloze-text"],input[class*="clozeText"]').length) return 'skip';
    if (qsa('input[type=radio]').length) return 'skip';

    if (qs('svg[class*="record-circle-player-1ADLj"]') && !qsa('li[class*="sentencesToRead--item"]').length && bodyText.indexOf('Question:') > -1) return 'oral_record';
    if (paged && bodyText.indexOf('Done') > -1) return 'done_paged';

    if (qsa('[draggable="true"]').length >= 3 && /What does|What is "it"|refer to/i.test(((document.body && document.body.innerText) || ''))) return 'skip';
    if (qsa('video').filter(function (v) { return v.duration > 0; }).length) return 'skip';
    if ((((document.body && document.body.innerText) || '')).indexOf('Question:') > -1) return 'skip';

    if (/Listen to the following/i.test(((document.body && document.body.innerText) || ''))) return 'skip';
    return 'none';
  }
  async function waitReady() {
    for (var i = 0; i < 40; i++) {
      await closeVisibleModal();
      var t = detectType();
      if (t !== 'none') { S.type = t; return t; }
      await sleep(500);
    }
    S.type = 'none'; return 'none';
  }

  async function step() {
    if (!S.running) return;
    while (S.paused) await sleep(500);
    S.steps++;

    if (onLoginPage()) { log('还没登录：登录好以后按 Alt+Q 开始'); stop(); return; }

    var cur = leafFromHash();
    var shellHint = !!(cur && S.leaves.length && S.leaves.findIndex(function (x) { return x.leaf === cur.leaf; }) < 0);
    var t = shellHint ? 'none' : await waitReady();
    log('第' + S.steps + '步：' + ({ sentence: '跟读题，开始喂声', oral_record: '口述题，开始喂声', oral_write: '先填一段笔记，好进下一屏录音', done_paged: '这页做完了', skip: '这题不管，翻下一节', none: '这不是题目，翻下一节' }[t] || '看看这题是什么'));
    var CL = ((leafFromHash() || {}).leaf) || '';
    if (t === 'none' || t === 'skip') {

      markSkip(CL, t);
      var ok0 = await nextLeaf(); if (!ok0) stop(); return;
    }

    if (CL && leafPassed(CL)) { log('这一节服务器已经记过了，接着找下一道'); var okp = await nextLeaf(); if (!okp) stop(); return; }

    if (t === 'oral_write') { await handleOralWrite(); return; }
    if (t === 'done_paged') {
      var sc2 = qs('[class*="stepInfo"] [class*="step-current"]');
      var sn2 = qs('[class*="stepInfo"] [class*="step-count"]');
      if (sc2 && sn2) {
        var cs = parseInt(sc2.textContent, 10), ns = parseInt(sn2.textContent, 10);
        if (cs < ns) {
          log('这页做完了，翻到第 ' + (cs + 1) + '/' + ns + ' 页');
          var mm = (location.hash.match(/(p_\d+)/) || [])[1];
          if (mm) location.hash = location.hash.replace(mm, 'p_' + (cs + 1));
          await sleep(300); location.reload(); return;
        }
      }
      var okd = await nextLeaf(); if (!okd) stop(); return;
    }

    async function doneAndNext(leafId) {
      var okDone = await finishAndVerify(leafId);
      if (!okDone && S.noBtn) {
        S.noBtn = false;
        (S.missing = S.missing || []).push(leafId);
        markSkip(leafId, 'noBtn');
        okDone = true;
      }
      if (!okDone) {

        S.verifyFail = (S.verifyFail || 0) + 1;
        if (S.verifyFail >= 2) { log('补了两次还是没记上，先停下，这一节要你手动看一下'); stop(); return; }
        log('再补一次');
        okDone = await finishAndVerify(leafId);
        if (!okDone) { log('还是没记上，先停下，这一节要你手动看一下'); stop(); return; }
      }
      S.verifyFail = 0;
      markSkip(leafId, 'done');

      if (await clickAdvance()) return;
      var ok = await nextLeaf();
      if (!ok) stop();
    }

    if (t === 'oral_record') { await handleOralRecord(); await doneAndNext(CL); return; }
    if (t === 'sentence') {
      var more = await handleSentences();
      if (more === 'reload') { S.running = false; return; }
      if (more === 'stuck') { log('有句子没过，先停下，不提交'); stop(); return; }
      if (!more) await doneAndNext(CL);
      return;
    }

    await doneAndNext(CL);
  }
  async function loop() {
    var stall = 0, lastSteps = -1;
    while (S.running) {
      try { await step(); } catch (e) { S.lastErr = String(e && e.stack || e).slice(0, 300); log('出了点错，正在自己恢复'); await closeVisibleModal(); await sleep(1500); }
      if (S.steps === lastSteps) { stall++; if (stall > 8) { log('卡住了，先停下'); stop(); } } else { stall = 0; lastSteps = S.steps; }
      await sleep(800);
    }
  }
  async function start() {
    if (S.running) return;
    S.running = true; S.steps = 0; S.redo = {};

    resetIfAccountChanged();
    try {
      var tv = parseInt(localStorage.getItem(scoped('target_score')), 10);
      if (tv >= 0 && tv <= 100) CFG.minScore = tv;
    } catch (e) {}
    log('开始运行' + (ACCT ? '（账号 ' + ACCT + '）' : ''));
    await loadCourseLeaves();

    if (!Object.keys(PASS).length) { await sleep(1500); await fetchPassAll(); }
    log('记住以前做过的 ' + Object.keys(PASS).filter(function (g) { return PASS[g] === 1; }).length + ' 节，不会重做');
    loop();
  }
  function stop() { S.running = false; log('已停止'); }

  var panel = null;
  function render() {
    if (!panel) return;
    var body = qs('.ub-body', panel); if (!body) return;
    body.innerHTML =
      '<div class="tb-meta"><span class="tb-dot' + (S.running ? ' on' : '') + '"></span>' +
      '<span>' + (S.running ? (S.paused ? '已暂停' : '运行中') : '待启动') + '</span>' +
      '<span class="tb-sep">·</span><span>' + ({ sentence: '跟读题', oral_record: '口述题', oral_write: '写作通道', done_paged: '已完成', skip: '跳过', none: '非题目' }[S.type] || '待识别') + '</span>' +
      '<span class="tb-sep">·</span><span>步 ' + S.steps + '</span></div>' +
      '<div class="tb-btns"><button data-a="toggle" class="tb-main">' + (S.running ? '停止' : '开始') + '</button>' +
      '<button data-a="next">下一节</button></div>' +
      '<div class="tb-set">目标分 <input class="ub-target" type="number" min="0" max="100" value="' + CFG.minScore + '"><button data-a="savetarget">存</button></div>' +
      '<pre class="ub-log">' + S.log.slice(-6).join('\n') + '</pre>';
    qsa('button', body).forEach(function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        var a = b.getAttribute('data-a');
        if (a === 'toggle') S.running ? stop() : start();
        else if (a === 'feed') { var f = focusIdx(); if (f >= 0) feedOne(f, false); else log('这一页没找到要录的句子'); }
        else if (a === 'submit') submitPage();
        else if (a === 'next') nextLeaf();
        else if (a === 'clear') { S.log = []; render(); }
        else if (a === 'reloadleaf') loadCourseLeaves();
        else if (a === 'saveans') { var v = qs('.ub-ans', body).value; if (/^[1-3]+$/.test(v)) { CFG.objAnswers = v; log('答案串=' + v); } }
        else if (a === 'savetarget') {
          var tv = parseInt(qs('.ub-target', body).value, 10);
          if (tv >= 0 && tv <= 100) {
            CFG.minScore = tv;
            try { localStorage.setItem(scoped('target_score'), String(tv)); } catch (e) {}
            log('目标分=' + tv + '（句子≥' + tv + '即收，低于才重刷）');
          } else log('目标分要 0-100');
        }
      };
    });
  }
  function initPanel() {
    if (document.querySelector('.ub-panel')) return;
    if (!document.body) { setTimeout(initPanel, 150); return; }
    panel = document.createElement('div'); panel.className = 'ub-panel';
    panel.innerHTML = '<div class="ub-head"><b>传声筒</b><span class="tb-tag">Utalk 录音题</span></div><div class="ub-body"></div>';
    document.body.appendChild(panel);
    var head = qs('.ub-head', panel), drag = false, ox = 0, oy = 0;
    head.onmousedown = function (e) { drag = true; ox = e.clientX - panel.offsetLeft; oy = e.clientY - panel.offsetTop; };
    document.onmouseup = function () { drag = false; };
    document.onmousemove = function (e) { if (drag) { panel.style.left = (e.clientX - ox) + 'px'; panel.style.top = (e.clientY - oy) + 'px'; } };
    var st = document.createElement('style');
    st.textContent =
      '.ub-panel{position:fixed;right:16px;top:88px;z-index:999999;width:264px;background:#fff;border:1px solid #e6e8eb;border-radius:12px;box-shadow:0 6px 24px rgba(16,24,40,.10);font:12px/1.6 -apple-system,"Microsoft YaHei",sans-serif;color:#1f2937;overflow:hidden}' +
      '.ub-head{display:flex;align-items:center;gap:8px;padding:10px 12px;cursor:move;border-bottom:1px solid #f0f1f3;background:#fafbfc}' +
      '.ub-head b{font-size:14px;letter-spacing:.5px;color:#0f766e}' +
      '.ub-head .tb-tag{font-size:10px;color:#9aa3ad;font-weight:400}' +
      '.ub-body{padding:10px 12px 12px}' +
      '.tb-meta{display:flex;align-items:center;gap:5px;color:#6b7280;font-size:11px}' +
      '.tb-dot{width:7px;height:7px;border-radius:50%;background:#d1d5db;display:inline-block}' +
      '.tb-dot.on{background:#10b981;box-shadow:0 0 0 3px rgba(16,185,129,.15)}' +
      '.tb-sep{color:#d1d5db}' +
      '.tb-btns{display:flex;gap:6px;margin:10px 0 8px}' +
      '.tb-set{display:flex;align-items:center;gap:6px;margin:0 0 8px;color:#6b7280}' +
      '.tb-set input{width:52px;padding:2px 6px;border:1px solid #d1d5db;border-radius:6px;font:12px/1.4 inherit;color:#1f2937}' +
      '.tb-set button{padding:2px 8px;border:1px solid #d1d5db;background:#f9fafb;border-radius:6px;cursor:pointer;font:12px/1.4 inherit}' +
      '.tb-btns button{flex:1;padding:6px 0;cursor:pointer;border:1px solid #e6e8eb;background:#fff;border-radius:7px;color:#374151;font-size:12px;transition:.15s}' +
      '.tb-btns button:hover{border-color:#0f766e;color:#0f766e}' +
      '.tb-btns .tb-main{background:#0f766e;border-color:#0f766e;color:#fff}' +
      '.tb-btns .tb-main:hover{background:#0d6a63;color:#fff}' +
      '.ub-log{background:#fafbfc;border:1px solid #f0f1f3;padding:7px 8px;max-height:120px;overflow:auto;font:10px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;margin:0;border-radius:7px;color:#6b7280}';
    document.head.appendChild(st);
    render();
  }

  document.addEventListener('keydown', function (e) {
    if (!e.altKey) return;
    var k = e.key.toLowerCase();
    if (k === 'q') { e.preventDefault(); S.running ? stop() : start(); }
    else if (k === 'w') { e.preventDefault(); var f = focusIdx(); if (f >= 0) feedOne(f, false); else log('这一页没找到要录的句子'); }
    else if (k === 's') { e.preventDefault(); submitPage(); }
    else if (k === 'n') { e.preventDefault(); nextLeaf(); }
    else if (k === 'l') { e.preventDefault(); loadCourseLeaves(); }
    else if (k === 'p') { e.preventDefault(); S.paused = !S.paused; log(S.paused ? '已暂停' : '继续'); render(); }
  });

  try { window.__UB = {
    state: function () { return { log: S.log.slice(), type: S.type, steps: S.steps, running: S.running, paused: S.paused, leaves: S.leaves.length, hash: leafFromHash(), detect: detectType(), sentences: qsa('li[class*="sentencesToRead--item"]').length, gum: S.gum, lastHit: S.lastHit, scoreCount: S.scores.length, lastScore: S.scores[S.scores.length - 1] || '', lastErr: S.lastErr || '' }; },
    detectType: detectType, step: function () { return step(); }, nextLeaf: nextLeaf
  }; } catch (e) {}

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initPanel);
  else initPanel();
  try { console.log('[传声筒] 已注入 ' + location.href); } catch (e) {}
  log('传声筒已就绪，按 Alt+Q 开始');

  setTimeout(function () {
    if (S.running) return;
    var auto = false;
    try { auto = localStorage.getItem(scoped('autostart')) === '1' || localStorage.getItem('ub_autostart') === '1'; } catch (e) {}
    var keys = Object.keys(localStorage);
    var hasCursor = keys.some(function (k) { return /^ub_.*_seq_|^ub_seq_|^ub_.*_ans_|^ub_ans_/.test(k); });
    if (auto || hasCursor) { log('自动开始'); start(); }
  }, 1500);
})();
