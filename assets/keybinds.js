// assets/keybinds.js — custom keybinds for la.playa.
//
// two halves, one file:
// (1) the registry: the default key map + the stored map in
// localStorage (player:keybinds). the keydown handler in
// assets/index-player.js dispatches through window.__keybinds
// .actionFor(ev); with no stored map it returns the defaults below,
// so a fresh device behaves exactly like the hardcoded shortcuts.
// (2) the settings editor: renders the op list into #keybind-list
// on /settings/ and lets oz rebind / add / remove / reset keys.
//
// a bind is {key: 'k'} for a key, or {code: 'Numpad5'} for a physical
// key — numpad needs code, because event.key changes with numlock
// ('4' vs 'arrowleft') while code doesn't. arrows are {key:
// 'ArrowLeft'} etc. escape is fixed (it closes things) and is not
// an op — it can't be rebound.
//
// the open-filter op joins when the filter branch lands (ctrl/cmd+shift+f
// is that branch's); the visualizer op (default v) joins with the
// lyrics-stage / visualizer wiring. neither exists in the player yet.
(function () {
  var LS_KEY = 'player:keybinds';
  var OPS = [
    { id: 'toggle', label: 'play / pause', def: [{ key: ' ' }, { key: 'k' }, { code: 'Numpad5' }] },
    { id: 'stop', label: 'stop', def: [{ code: 'Numpad0' }] },
    { id: 'prev', label: 'previous track', def: [{ key: 'j' }, { code: 'Numpad4' }] },
    { id: 'next', label: 'next track', def: [{ key: 'l' }, { code: 'Numpad6' }] },
    { id: 'shuffle', label: 'shuffle', def: [{ code: 'NumpadMultiply' }] },
    { id: 'repeat', label: 'repeat', def: [{ code: 'NumpadAdd' }] },
    { id: 'seekBack', label: 'seek back 5 seconds', def: [{ key: 'ArrowLeft' }] },
    { id: 'seekFwd', label: 'seek forward 5 seconds', def: [{ key: 'ArrowRight' }] },
    { id: 'volDown', label: 'volume down', def: [{ key: 'ArrowDown' }] },
    { id: 'volUp', label: 'volume up', def: [{ key: 'ArrowUp' }] },
    { id: 'mute', label: 'mute', def: [{ key: 'm' }] },
    { id: 'toggleQueue', label: 'toggle queue', def: [{ key: 'q' }] },
    { id: 'toggleFS', label: 'toggle full-screen player', def: [{ key: 'f' }] },
  ];
  var OP_BY_ID = {};
  OPS.forEach(function (op) { OP_BY_ID[op.id] = op; });
  function cloneBind(b) { return b.code ? { code: b.code } : { key: b.key }; }
  function cloneMap(map) {
    var out = {};
    OPS.forEach(function (op) {
      out[op.id] = (map[op.id] || op.def).map(cloneBind);
    });
    return out;
  }
  function defaults() { return cloneMap({}); }
  function validBind(b) {
    if (!b || typeof b !== 'object') return false;
    if (typeof b.code === 'string' && b.code) return true;
    return typeof b.key === 'string' && b.key.length > 0;
  }
  var memMap = null; // set when localStorage is unavailable (private mode)
  function load() {
    if (memMap) return cloneMap(memMap);
    var map = defaults();
    try {
      var raw = window.localStorage.getItem(LS_KEY);
      if (!raw) return map;
      var stored = JSON.parse(raw);
      if (!stored || typeof stored !== 'object') return map;
      OPS.forEach(function (op) {
        var list = stored[op.id];
        if (Array.isArray(list)) {
          // an op may legitimately have no keys (all removed) — a
          // stored [] stays [], it doesn't fall back to defaults.
          map[op.id] = list.filter(validBind).map(cloneBind);
        }
      });
    } catch (e) { /* corrupt or private mode: defaults */ }
    return map;
  }
  function save(map) {
    try {
      window.localStorage.setItem(LS_KEY, JSON.stringify(map));
      memMap = null;
    } catch (e) { memMap = cloneMap(map); }
  }
  function normKey(ev) {
    var k = ev.key;
    if (k && k.length === 1) return k.toLowerCase();
    return k;
  }
  function sameBind(a, b) {
    if (a.code || b.code) return a.code === b.code;
    return a.key === b.key;
  }
  function bindMatches(bind, ev) {
    if (bind.code) return (ev.code || '') === bind.code;
    return normKey(ev) === bind.key;
  }
  function actionFor(ev) {
    var map = load();
    for (var i = 0; i < OPS.length; i++) {
      var binds = map[OPS[i].id] || [];
      for (var j = 0; j < binds.length; j++) {
        if (bindMatches(binds[j], ev)) return OPS[i].id;
      }
    }
    return null;
  }
  // which op (other than exceptId) already uses this bind, if any.
  function findOp(bind, exceptId) {
    var map = load();
    for (var i = 0; i < OPS.length; i++) {
      if (OPS[i].id === exceptId) continue;
      var binds = map[OPS[i].id] || [];
      for (var j = 0; j < binds.length; j++) {
        if (sameBind(binds[j], bind)) return OPS[i].id;
      }
    }
    return null;
  }
  function bindFromEvent(ev) {
    var c = ev.code || '';
    if (c.indexOf('Numpad') === 0) return { code: c };
    var k = normKey(ev);
    if (!k) return null;
    return { key: k };
  }
  function bindLabel(bind) {
    if (bind.code) {
      var rest = bind.code.slice('Numpad'.length);
      if (rest === 'Multiply') return 'numpad *';
      if (rest === 'Add') return 'numpad +';
      if (rest === 'Subtract') return 'numpad -';
      if (rest === 'Divide') return 'numpad /';
      if (rest === 'Decimal') return 'numpad .';
      return 'numpad ' + rest.toLowerCase();
    }
    if (bind.key === ' ') return 'space';
    if (bind.key === 'ArrowLeft') return '←';
    if (bind.key === 'ArrowRight') return '→';
    if (bind.key === 'ArrowUp') return '↑';
    if (bind.key === 'ArrowDown') return '↓';
    return bind.key;
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  window.__keybinds = {
    OPS: OPS, DEFAULTS: defaults(), LS_KEY: LS_KEY,
    load: load, save: save, actionFor: actionFor,
    findOp: findOp, bindLabel: bindLabel, bindFromEvent: bindFromEvent,
    normKey: normKey, sameBind: sameBind,
  };

  // ---- settings editor ---------------------------------------------
  // renders the op list into #keybind-list on /settings/ (init is
  // called from assets/settings.js, which runs on load and on spa
  // nav to /settings/). one delegated click listener on the section,
  // so re-renders never double-bind. capture mode grabs the next
  // plain keypress on document (capture phase) and stopPropagations
  // it, so the key being bound never also fires as a command.
  var editor = {
    section: null, list: null, wired: false, capHandler: null,
    capturing: null, // {opId, idx} — idx -1 means "add new"
    pending: null, // {bind, opId, idx, otherId} — conflict awaiting a call
    init: function () {
      var sec = document.getElementById('keybinds');
      if (!sec) return;
      this.section = sec;
      this.list = document.getElementById('keybind-list');
      if (!this.list) return;
      if (!this.wired) {
        this.wired = true;
        var self = this;
        this.capHandler = function (ev) { self.onCaptureKey(ev); };
        sec.addEventListener('click', function (ev) { self.onClick(ev); });
      }
      this.render();
    },
    render: function () {
      var map = load();
      var self = this;
      var h = '';
      OPS.forEach(function (op) {
        var binds = map[op.id] || [];
        h += '<div class="kb-row" data-op="' + op.id + '"><span class="kb-label">' + esc(op.label) + '</span><span class="kb-binds">';
        binds.forEach(function (b, idx) {
          var cap = self.capturing && self.capturing.opId === op.id && self.capturing.idx === idx;
          h += '<span class="kb-chip' + (cap ? ' kb-capturing' : '') + '"><button type="button" class="kb-rebind" data-kb="rebind" data-op="' + op.id + '" data-idx="' + idx + '">' + (cap ? 'press a key…' : esc(bindLabel(b))) + '</button><button type="button" class="kb-del" data-kb="del" data-op="' + op.id + '" data-idx="' + idx + '" aria-label="remove ' + esc(bindLabel(b)) + '">×</button></span>';
        });
        if (self.capturing && self.capturing.opId === op.id && self.capturing.idx === -1) {
          h += '<span class="kb-chip kb-capturing"><button type="button" class="kb-rebind" disabled>press a key…</button></span>';
        }
        h += '</span><button type="button" class="kb-add" data-kb="add" data-op="' + op.id + '">+ add</button><button type="button" class="kb-reset" data-kb="reset" data-op="' + op.id + '">reset</button></div>';
      });
      h += '<div class="kb-row kb-fixed"><span class="kb-label">escape</span><span class="kb-binds"><span class="kb-fixed-note">close menus / player — fixed, can’t be rebound</span></span></div>';
      if (self.pending) {
        var other = OP_BY_ID[self.pending.otherId];
        h += '<p class="kb-warn">“' + esc(bindLabel(self.pending.bind)) + '” is already bound to ' + esc(other ? other.label : self.pending.otherId) + '. <button type="button" data-kb="move">move it here</button><button type="button" data-kb="cancel">keep it where it is</button></p>';
      }
      h += '<p><button type="button" class="kb-reset-all" data-kb="reset-all">reset all keybinds</button></p>';
      self.list.innerHTML = h;
    },
    onClick: function (ev) {
      var t = ev.target && ev.target.closest ? ev.target.closest('[data-kb]') : null;
      if (!t || !this.section.contains(t)) return;
      var kind = t.getAttribute('data-kb');
      var opId = t.getAttribute('data-op');
      var idx = parseInt(t.getAttribute('data-idx') || '-1', 10);
      var map;
      if (kind === 'rebind' || kind === 'add') {
        this.pending = null;
        this.capturing = { opId: opId, idx: kind === 'rebind' ? idx : -1 };
        // blur the clicked button: a space/enter keyup on a focused
        // button would re-click it and restart capture after the
        // keydown already applied the bind.
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        document.addEventListener('keydown', this.capHandler, true);
        this.render();
      } else if (kind === 'del') {
        map = load();
        map[opId].splice(idx, 1);
        save(map);
        this.render();
      } else if (kind === 'reset') {
        map = load();
        map[opId] = defaults()[opId];
        save(map);
        this.render();
      } else if (kind === 'reset-all') {
        save(defaults());
        this.pending = null;
        this.capturing = null;
        this.render();
      } else if (kind === 'move') {
        var p = this.pending;
        if (!p) return;
        map = load();
        map[p.otherId] = (map[p.otherId] || []).filter(function (b) { return !sameBind(b, p.bind); });
        if (p.idx >= 0) map[p.opId][p.idx] = p.bind;
        else map[p.opId].push(p.bind);
        save(map);
        this.pending = null;
        this.capturing = null;
        this.render();
      } else if (kind === 'cancel') {
        this.pending = null;
        this.capturing = null;
        this.render();
      }
    },
    endCapture: function () {
      if (this.capHandler) document.removeEventListener('keydown', this.capHandler, true);
    },
    onCaptureKey: function (ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        this.capturing = null;
        this.pending = null;
        this.endCapture();
        this.render();
        return;
      }
      // plain keys only: a modifier bind could never fire (the shell
      // handler ignores ctrl/cmd/alt combos), so don't capture one.
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      var bind = bindFromEvent(ev);
      if (!bind) return;
      ev.preventDefault();
      ev.stopPropagation();
      var cap = this.capturing;
      if (!cap) { this.endCapture(); return; }
      var other = findOp(bind, cap.opId);
      if (other) {
        this.pending = { bind: bind, opId: cap.opId, idx: cap.idx, otherId: other };
        this.capturing = null;
        this.endCapture();
        this.render();
        return;
      }
      var map = load();
      if (cap.idx >= 0) map[cap.opId][cap.idx] = bind;
      else map[cap.opId].push(bind);
      save(map);
      this.capturing = null;
      this.pending = null;
      this.endCapture();
      this.render();
    },
  };
  window.__keybindsEditor = editor;
})();
