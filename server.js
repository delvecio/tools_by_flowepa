const express = require('express');
const path = require('path');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── 1. XML → XSD schema generation ──────────────────────────────────────────
app.post('/api/xml-to-xsd', (req, res) => {
  try {
    const { xml } = req.body;
    if (!xml) return res.status(400).json({ error: 'No XML provided' });
    const xsd = generateXSD(xml.trim());
    res.json({ result: xsd });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── 2. JSON → XML conversion ──────────────────────────────────────────────────
app.post('/api/json-to-xml', (req, res) => {
  try {
    const { json } = req.body;
    if (!json) return res.status(400).json({ error: 'No JSON provided' });
    const obj = JSON.parse(json);
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' + jsonToXml(obj, 'root', 0);
    res.json({ result: xml });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── 3. XML → JSON conversion ──────────────────────────────────────────────────
app.post('/api/xml-to-json', (req, res) => {
  try {
    const { xml } = req.body;
    if (!xml) return res.status(400).json({ error: 'No XML provided' });
    const tree = parseXmlTree(xml.trim());
    // The document root has children; if there's one root element use that, else wrap all
    const roots = tree.children;
    let obj;
    if (roots.length === 1) {
      obj = nodeToJson(roots[0]);
    } else {
      obj = {};
      roots.forEach(r => { obj[r.name] = nodeToJson(r)[r.name]; });
    }
    res.json({ result: JSON.stringify(obj, null, 2) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── 4. XPath evaluation ───────────────────────────────────────────────────────
app.post('/api/xpath', (req, res) => {
  try {
    const { xml, xpath } = req.body;
    if (!xml || !xpath) return res.status(400).json({ error: 'XML and XPath required' });
    const result = evaluateXPath(xml.trim(), xpath.trim());
    res.json({ result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Helpers
// ════════════════════════════════════════════════════════════════════════════

function generateXSD(xmlStr) {
  const elementMap = {};

  function ensureEl(name) {
    if (!elementMap[name]) elementMap[name] = { attrs: new Set(), children: new Set(), hasText: false };
    return elementMap[name];
  }

  const tagRe = /<\/?([a-zA-Z_][\w.-]*)((?:\s+[^>]*)?)\s*\/?>/g;
  const stack = [];
  let m;

  while ((m = tagRe.exec(xmlStr)) !== null) {
    const fullTag = m[0];
    const name = m[1];
    const attrsStr = m[2] || '';
    const selfClose = fullTag.endsWith('/>');
    const closing = fullTag.startsWith('</');

    if (closing) { stack.pop(); continue; }

    const el = ensureEl(name);
    const attrRe = /([a-zA-Z_][\w.-]*)=['"][^'"]*['"]/g;
    let am;
    while ((am = attrRe.exec(attrsStr)) !== null) el.attrs.add(am[1]);

    if (stack.length) elementMap[stack[stack.length - 1]].children.add(name);
    if (!selfClose) stack.push(name);
  }

  const textRe = />([^<]+)</g;
  let tm;
  while ((tm = textRe.exec(xmlStr)) !== null) {
    const text = tm[1].trim();
    if (!text) continue;
    const before = xmlStr.substring(0, tm.index);
    const lastOpen = before.match(/<([a-zA-Z_][\w.-]*)(?:\s[^>]*)?>(?![\s\S]*<([a-zA-Z_][\w.-]*))/);
    if (lastOpen && elementMap[lastOpen[1]]) elementMap[lastOpen[1]].hasText = true;
  }

  const indent = (n) => '  '.repeat(n);
  const lines = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">');
  lines.push('');

  for (const [name, info] of Object.entries(elementMap)) {
    const hasChildren = info.children.size > 0;
    const hasAttrs = info.attrs.size > 0;
    const complex = hasChildren || hasAttrs;

    if (!complex && !info.hasText) {
      lines.push(`${indent(1)}<xs:element name="${name}" type="xs:string"/>`);
    } else {
      lines.push(`${indent(1)}<xs:element name="${name}">`);
      lines.push(`${indent(2)}<xs:complexType${info.hasText && !hasChildren ? ' mixed="true"' : ''}>`);
      if (hasChildren) {
        lines.push(`${indent(3)}<xs:sequence>`);
        for (const child of info.children)
          lines.push(`${indent(4)}<xs:element ref="${child}" minOccurs="0" maxOccurs="unbounded"/>`);
        lines.push(`${indent(3)}</xs:sequence>`);
      }
      for (const attr of info.attrs)
        lines.push(`${indent(3)}<xs:attribute name="${attr}" type="xs:string"/>`);
      lines.push(`${indent(2)}</xs:complexType>`);
      lines.push(`${indent(1)}</xs:element>`);
    }
    lines.push('');
  }

  lines.push('</xs:schema>');
  return lines.join('\n');
}

function jsonToXml(value, tag, depth) {
  const ind = '  '.repeat(depth);
  const safe = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  if (value === null || value === undefined) return `${ind}<${tag}/>\n`;
  if (Array.isArray(value)) return value.map(item => jsonToXml(item, tag, depth)).join('');
  if (typeof value === 'object') {
    let xml = `${ind}<${tag}>\n`;
    for (const [k, v] of Object.entries(value)) {
      const safeKey = k.replace(/[^a-zA-Z0-9_.-]/g, '_') || '_item';
      xml += jsonToXml(v, safeKey, depth + 1);
    }
    xml += `${ind}</${tag}>\n`;
    return xml;
  }
  return `${ind}<${tag}>${safe(value)}</${tag}>\n`;
}

function nodeToJson(node) {
  const result = {};
  const inner = {};

  // Attributes → prefixed with @
  if (node.attrs && Object.keys(node.attrs).length > 0) {
    for (const [k, v] of Object.entries(node.attrs)) inner[`@${k}`] = v;
  }

  // Children
  if (node.children && node.children.length > 0) {
    const childNames = node.children.map(c => c.name);
    const counts = {};
    childNames.forEach(n => { counts[n] = (counts[n] || 0) + 1; });

    const seen = {};
    for (const child of node.children) {
      const childJson = nodeToJson(child)[child.name];
      if (counts[child.name] > 1) {
        if (!seen[child.name]) { seen[child.name] = true; inner[child.name] = []; }
        inner[child.name].push(childJson);
      } else {
        inner[child.name] = childJson;
      }
    }
  }

  // Text content
  const text = (node.text || '').trim();
  if (text) {
    if (Object.keys(inner).length > 0) {
      inner['#text'] = text;
    } else {
      result[node.name] = text;
      return result;
    }
  }

  result[node.name] = Object.keys(inner).length > 0 ? inner : null;
  return result;
}

function parseXmlTree(xmlStr) {
  const stack = [];
  const root = { name: '#document', children: [], attrs: {}, text: '' };
  let current = root;

  xmlStr = xmlStr.replace(/<\?[^?]*\?>/g, '').replace(/<!--[\s\S]*?-->/g, '').trim();

  const re = /(<\/?[^>]+>|[^<]+)/g;
  let m;
  while ((m = re.exec(xmlStr)) !== null) {
    const token = m[1];
    if (token.startsWith('</')) {
      current = stack.pop() || root;
    } else if (token.startsWith('<')) {
      const selfClose = token.endsWith('/>');
      const inner = token.slice(1, selfClose ? -2 : -1).trim();
      const spaceIdx = inner.search(/\s/);
      const tagName = spaceIdx === -1 ? inner : inner.slice(0, spaceIdx);
      const attrsStr = spaceIdx === -1 ? '' : inner.slice(spaceIdx);

      const attrs = {};
      const ar = /([a-zA-Z_][\w.-]*)=['"]([^'"]*)['"]/g;
      let am;
      while ((am = ar.exec(attrsStr)) !== null) attrs[am[1]] = am[2];

      const node = { name: tagName, children: [], attrs, text: '', parent: current };
      current.children.push(node);
      if (!selfClose) { stack.push(current); current = node; }
    } else {
      const text = token;
      if (text.trim()) current.text += text;
    }
  }
  return root;
}

function evaluateXPath(xmlStr, xpathExpr) {
  const tree = parseXmlTree(xmlStr);
  const nodes = xpathSelect(tree, xpathExpr);
  if (nodes.length === 0) return '(geen resultaat)';
  return nodes.map(n => (typeof n === 'string' ? n : serializeNode(n))).join('\n---\n');
}

function xpathSelect(tree, expr) {
  expr = expr.trim();
  const parts = tokenizeXPath(expr);
  let context = [tree];

  for (const part of parts) {
    if (part === '') continue;
    let next = [];
    if (part === '..') { context = context.map(n => n.parent).filter(Boolean); continue; }

    const descend = part.startsWith('//');
    const selector = descend ? part.slice(2) : part;
    const predMatch = selector.match(/^([^[]+)\[([^\]]+)\]$/);
    const tagExpr = predMatch ? predMatch[1] : selector;
    const predicate = predMatch ? predMatch[2] : null;

    for (const node of context) {
      let candidates = descend ? getAllDescendants(node) : (node.children || []);

      if (tagExpr === 'text()') {
        candidates.forEach(c => { if (c.text && c.text.trim()) next.push(c.text.trim()); });
        continue;
      }
      if (tagExpr.startsWith('@')) {
        const attrName = tagExpr.slice(1);
        candidates.forEach(c => { if (c.attrs && attrName in c.attrs) next.push(c.attrs[attrName]); });
        if (node.attrs && attrName in node.attrs) next.push(node.attrs[attrName]);
        continue;
      }

      let matched = tagExpr === '*' ? candidates : candidates.filter(c => c.name === tagExpr);

      if (predicate) {
        const idx = parseInt(predicate, 10);
        if (!isNaN(idx)) {
          matched = matched[idx - 1] ? [matched[idx - 1]] : [];
        } else if (predicate.startsWith('@')) {
          const [attrK, attrV] = predicate.slice(1).split('=');
          matched = matched.filter(c => {
            const val = c.attrs?.[attrK.trim()];
            if (attrV === undefined) return val !== undefined;
            return val === attrV.trim().replace(/^['"]|['"]$/g, '');
          });
        }
      }
      next.push(...matched);
    }
    context = next;
  }
  return context;
}

function tokenizeXPath(expr) {
  const result = [];
  let i = 0, cur = '';
  while (i < expr.length) {
    if (expr[i] === '/' && expr[i + 1] === '/') {
      if (cur) result.push(cur);
      cur = '//'; i += 2;
    } else if (expr[i] === '/') {
      if (cur) result.push(cur);
      cur = ''; i++;
    } else { cur += expr[i]; i++; }
  }
  if (cur) result.push(cur);
  return result;
}

function getAllDescendants(node) {
  const result = [];
  function walk(n) { (n.children || []).forEach(c => { result.push(c); walk(c); }); }
  walk(node);
  return result;
}

function serializeNode(node) {
  if (!node.name || node.name === '#document') return node.children.map(serializeNode).join('');
  const attrs = Object.entries(node.attrs || {}).map(([k, v]) => ` ${k}="${v}"`).join('');
  const children = (node.children || []).map(serializeNode).join('');
  const text = node.text || '';
  if (!children && !text) return `<${node.name}${attrs}/>`;
  return `<${node.name}${attrs}>${text}${children}</${node.name}>`;
}

// ════════════════════════════════════════════════════════════════════════════
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Tools by flowepa running on port ${PORT}`));
