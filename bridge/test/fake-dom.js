'use strict';
// Tiny fake DOM, just enough for snapshot-core.js.
// h('button', {id:'x', 'aria-label':'Go'}, 'text', h(...))

class Node {
  constructor(nodeType) { this.nodeType = nodeType; this.childNodes = []; this.parentNode = null; this.ownerDocument = null; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  appendChild(c) { c.parentNode = this; c._setDoc(this.ownerDocument || this); this.childNodes.push(c); return c; }
  _setDoc(doc) { this.ownerDocument = doc; this.childNodes.forEach((c) => c._setDoc(doc)); }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n.nodeType === 9; }
}

class Text extends Node {
  constructor(v) { super(3); this.nodeValue = v; }
  get textContent() { return this.nodeValue; }
}

class Element extends Node {
  constructor(tag, attrs = {}) {
    super(1);
    this.tagName = tag.toUpperCase();
    this.attrs = {};
    this.hiddenByCss = false;
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'value' || k === 'checked' || k === 'selected' || k === 'disabled' || k === 'multiple') this[k] = v;
      if (k === 'css') { this.hiddenByCss = v === 'hidden'; continue; }
      if (v !== false && v != null) this.attrs[k] = String(v);
    }
  }
  getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
  hasAttribute(n) { return n in this.attrs; }
  get options() { return this.tagName === 'SELECT' ? this.childNodes.flatMap((c) => (c.tagName === 'OPTGROUP' ? c.childNodes : [c])).filter((c) => c.tagName === 'OPTION') : undefined; }
  get labels() {
    if (!this.attrs.id || !this.ownerDocument) return [];
    return this.ownerDocument.all().filter((e) => e.tagName === 'LABEL' && e.attrs.for === this.attrs.id);
  }
  get isContentEditable() { return ['true', '', 'plaintext-only'].includes(this.attrs.contenteditable); }
  attachShadow() { this.shadowRoot = new Fragment(); this.shadowRoot.host = this; this.shadowRoot.ownerDocument = this.ownerDocument; return this.shadowRoot; }
  get form() { let n = this.parentNode; while (n && n.tagName !== 'FORM') n = n.parentNode; return n || null; }
}

class Fragment extends Node {
  constructor() { super(11); }
}

class Document extends Node {
  constructor() { super(9); this.ownerDocument = null; }
  all() {
    const out = [];
    const walk = (n) => { if (n.nodeType === 1) out.push(n); n.childNodes.forEach(walk); };
    walk(this);
    return out;
  }
  getElementById(id) { return this.all().find((e) => e.attrs.id === id) || null; }
}

function h(tag, attrs, ...children) {
  if (typeof attrs !== 'object' || attrs === null || attrs instanceof Node) { children.unshift(attrs); attrs = {}; }
  const el = new Element(tag, attrs);
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.appendChild(typeof c === 'string' ? new Text(c) : c);
  }
  return el;
}

function doc(...children) {
  const d = new Document();
  const body = h('body', {}, ...children);
  const html = h('html', {}, h('head', {}, h('title', {}, 'T')), body);
  d.appendChild(html);
  return d;
}

const isVisible = (el) => !el.hiddenByCss;

function shadow(host, ...children) {
  const root = host.attachShadow();
  for (const c of children.flat()) root.appendChild(typeof c === 'string' ? new Text(c) : c);
  return host;
}

module.exports = { h, doc, isVisible, Text, shadow };
