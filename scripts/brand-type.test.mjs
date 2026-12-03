// The lockup word "Hoplight" is Albert Sans at weight 600 (round four of the design system,
// 2026-10-15; src/lib/brand/marks.ts). The site loads that one Albert Sans weight only, so a rule that
// asks the lockup for another weight still draws 600 today, by accident, and would change the word the
// day a second weight is loaded. This test reads globals.css, finds every rule that reaches the footer
// and header lockups, settles the cascade by specificity and source order, and asks for 600 from the
// rule that wins (FOOTWEIGHT1, the footer lockup asks for Albert Sans at 600, 2026-12-02).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');

// ---- parse: flat list of style rules, at-rule blocks opened and their rules kept in source order ----
function parseRules(text) {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length));
  const rules = [];
  let order = 0;
  function walk(start, end, inAt) {
    let i = start;
    let preludeStart = start;
    while (i < end) {
      const ch = src[i];
      if (ch === ';') { preludeStart = i + 1; i += 1; continue; }
      if (ch === '{') {
        const prelude = src.slice(preludeStart, i).trim();
        let depth = 1;
        let j = i + 1;
        while (j < end && depth > 0) {
          if (src[j] === '{') depth += 1;
          else if (src[j] === '}') depth -= 1;
          j += 1;
        }
        const body = src.slice(i + 1, j - 1);
        if (prelude.startsWith('@')) {
          const keep = /^@(media|supports|layer)\b/.test(prelude);
          if (keep) walk(i + 1, j - 1, prelude);
        } else {
          rules.push({ selector: prelude, body, at: inAt, order: order++ });
        }
        i = j;
        preludeStart = j;
        continue;
      }
      i += 1;
    }
  }
  walk(0, src.length, null);
  return rules;
}

function declaration(body, prop) {
  let found = null;
  for (const part of body.split(';')) {
    const k = part.indexOf(':');
    if (k < 0) continue;
    if (part.slice(0, k).trim().toLowerCase() === prop) {
      const raw = part.slice(k + 1).trim();
      found = { value: raw.replace(/!important/i, '').trim(), important: /!important/i.test(raw) };
    }
  }
  return found;
}

// ---- selectors: split a list on top-level commas, a complex selector into compounds ----
function splitTop(s, sep) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(' || ch === '[') depth += 1;
    if (ch === ')' || ch === ']') depth -= 1;
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

function splitComplex(sel) {
  // returns [{compound, combinator}] from left to right; combinator joins to the previous compound
  const parts = [];
  let depth = 0;
  let cur = '';
  let comb = null;
  const flush = (next) => {
    if (cur.trim()) { parts.push({ compound: cur.trim(), combinator: comb }); cur = ''; comb = next; }
    else if (next && next !== ' ') comb = next;
  };
  for (const ch of sel) {
    if (ch === '(' || ch === '[') depth += 1;
    if (ch === ')' || ch === ']') depth -= 1;
    if (depth === 0 && (ch === '>' || ch === '+' || ch === '~')) { flush(ch); continue; }
    if (depth === 0 && /\s/.test(ch)) { if (cur.trim()) flush(' '); continue; }
    cur += ch;
  }
  flush(null);
  return parts;
}

function tokensOf(compound) {
  // type, #id, .class, [attr], :pseudo(arg), ::pseudo-element
  const re = /(::?[a-zA-Z-]+(?:\((?:[^()]|\([^()]*\))*\))?)|(#[\w-]+)|(\.[\w-]+)|(\[[^\]]*\])|(\*|[a-zA-Z][\w-]*)/g;
  const toks = [];
  let m;
  while ((m = re.exec(compound))) toks.push(m[0]);
  return toks;
}

const STATE = new Set([':hover', ':focus', ':focus-visible', ':focus-within', ':active', ':visited',
  ':checked', ':disabled', ':target']);
const ELEMENT_PSEUDO = /^(::|:(before|after|first-line|first-letter|-webkit-))/;

function specificityOf(complex) {
  let a = 0, b = 0, c = 0;
  for (const { compound } of splitComplex(complex)) {
    for (const t of tokensOf(compound)) {
      if (t.startsWith('#')) a += 1;
      else if (t.startsWith('.') || t.startsWith('[')) b += 1;
      else if (ELEMENT_PSEUDO.test(t)) c += 1;
      else if (t.startsWith(':')) {
        const name = t.replace(/\(.*$/s, '');
        const arg = t.includes('(') ? t.slice(t.indexOf('(') + 1, -1) : null;
        if (name === ':where') continue;
        if (name === ':is' || name === ':not' || name === ':has') {
          const best = splitTop(arg, ',').map(specificityOf)
            .sort((x, y) => y[0] - x[0] || y[1] - x[1] || y[2] - x[2])[0];
          a += best[0]; b += best[1]; c += best[2];
        } else b += 1;
      } else if (t !== '*') c += 1;
    }
  }
  return [a, b, c];
}

// ---- the element model: each node carries its tag, classes, attributes and place among siblings ----
function el(tag, classes, attrs, place) {
  return { tag, classes: new Set(classes), attrs, place };
}

function matchesCompound(node, compound) {
  for (const t of tokensOf(compound)) {
    if (ELEMENT_PSEUDO.test(t)) return false; // a ::before box is not the element itself
    if (t === '*') continue;
    if (t.startsWith('#')) { if (node.attrs.id !== t.slice(1)) return false; continue; }
    if (t.startsWith('.')) { if (!node.classes.has(t.slice(1))) return false; continue; }
    if (t.startsWith('[')) {
      const am = /^\[\s*([\w-]+)\s*(?:([~|^$*]?=)\s*["']?([^"'\]]*)["']?)?\s*\]$/.exec(t);
      if (!am) throw new Error(`attribute selector this test cannot read: ${t}`);
      const v = node.attrs[am[1]];
      if (v === undefined) return false;
      const want = am[3];
      if (am[2] === '=' && v !== want) return false;
      if (am[2] === '^=' && !v.startsWith(want)) return false;
      if (am[2] === '$=' && !v.endsWith(want)) return false;
      if (am[2] === '*=' && !v.includes(want)) return false;
      if (am[2] === '~=' && !v.split(/\s+/).includes(want)) return false;
      if (am[2] === '|=') throw new Error(`attribute operator this test cannot read: ${t}`);
      continue;
    }
    if (t.startsWith(':')) {
      const name = t.replace(/\(.*$/s, '');
      const arg = t.includes('(') ? t.slice(t.indexOf('(') + 1, -1) : null;
      if (STATE.has(name)) return false; // the lockup at rest, not hovered or focused
      if (name === ':root') { if (node.tag !== 'html') return false; continue; }
      if (name === ':not') { if (splitTop(arg, ',').some((x) => matchesCompound(node, x))) return false; continue; }
      if (name === ':is' || name === ':where') {
        if (!splitTop(arg, ',').some((x) => matchesComplexAt(node, x))) return false;
        continue;
      }
      const placeKey = name.slice(1) + (arg ? `(${arg.trim()})` : '');
      if (!(placeKey in node.place)) throw new Error(`structural selector this test has no fact for: ${t} on ${node.tag}`);
      if (!node.place[placeKey]) return false;
      continue;
    }
    if (node.tag !== t.toLowerCase()) return false;
  }
  return true;
}

// chain: ancestors first, subject last; each node may carry prev (its earlier siblings)
function matchesComplexAt(chainOrNode, complex) {
  const chain = Array.isArray(chainOrNode) ? chainOrNode : chainOrNode.chain;
  const parts = splitComplex(complex);
  function go(pi, ci) {
    if (!matchesCompound(chain[ci], parts[pi].compound)) return false;
    if (pi === 0) return true;
    const comb = parts[pi].combinator;
    if (comb === '>') return ci > 0 && go(pi - 1, ci - 1);
    if (comb === ' ') { for (let k = ci - 1; k >= 0; k -= 1) if (go(pi - 1, k)) return true; return false; }
    if (comb === '+' || comb === '~') {
      // Only first children are modelled with siblings (none before them); anything else is unknown.
      if (!chain[ci].place['first-child']) throw new Error(`sibling selector this test has no fact for: ${complex}`);
      return false;
    }
    throw new Error(`combinator this test cannot read: ${comb}`);
  }
  return go(parts.length - 1, chain.length - 1);
}

// Each node also knows itself so :is() inside a compound can be tested against the full chain.
function chainFor(nodes) {
  nodes.forEach((n, i) => { n.chain = nodes.slice(0, i + 1); });
  return nodes;
}

const html = el('html', [], {}, { 'first-child': true, 'last-child': true, 'first-of-type': true, 'last-of-type': true });
const body = el('body', [], {}, { 'first-child': false, 'last-child': true, 'first-of-type': true, 'last-of-type': true });

// src/components/Footer.tsx: <footer className="site"><div className="wrap foot"><Link className="brand">
// then a span.meta and a ul.foot-links; the lockup is the div's first child and its only <a> child.
const footerLockup = chainFor([
  html, body,
  el('footer', ['site'], {}, { 'first-child': false, 'last-child': true, 'first-of-type': true, 'last-of-type': true }),
  el('div', ['wrap', 'foot'], {}, { 'first-child': true, 'last-child': true, 'first-of-type': true, 'last-of-type': true }),
  el('a', ['brand'], { href: '/', 'aria-label': 'Hoplight home' }, {
    'first-child': true, 'last-child': false, 'first-of-type': true, 'last-of-type': true,
    'nth-child(1)': true, 'nth-child(2)': false, 'nth-child(3)': false,
  }),
]);

// src/components/Nav.tsx: <header className="site"><div className="wrap nav"><Link className="brand">
const headerLockup = chainFor([
  html, body,
  el('header', ['site'], {}, { 'first-child': true, 'last-child': false, 'first-of-type': true, 'last-of-type': true }),
  el('div', ['wrap', 'nav'], {}, { 'first-child': true, 'last-child': true, 'first-of-type': true, 'last-of-type': true }),
  el('a', ['brand'], { href: '/', 'aria-label': 'Hoplight home' }, {
    'first-child': true, 'last-child': false, 'first-of-type': true, 'last-of-type': false,
    'nth-child(1)': true, 'nth-child(2)': false, 'nth-child(3)': false,
  }),
]);

// The winning declaration of `prop` on the subject at rest, outside any media query, and at every
// media query that also reaches it. Returns { value, selector, specificity, at } or null.
function winner(chain, prop, { includeAt } = {}) {
  const cands = [];
  for (const r of parseRules(css)) {
    if (r.at && !(includeAt && includeAt(r.at))) continue;
    const d = declaration(r.body, prop);
    if (!d) continue;
    for (const sel of splitTop(r.selector, ',')) {
      if (!matchesComplexAt(chain, sel)) continue;
      cands.push({ ...d, selector: sel, specificity: specificityOf(sel), order: r.order, at: r.at });
    }
  }
  cands.sort((x, y) => (Number(x.important) - Number(y.important))
    || x.specificity[0] - y.specificity[0] || x.specificity[1] - y.specificity[1]
    || x.specificity[2] - y.specificity[2] || x.order - y.order);
  return cands.length ? cands[cands.length - 1] : null;
}

const describe = (w) => (w ? `${w.selector} (${w.specificity.join(',')}) asks for ${w.value}` : 'no rule');

test('the specificity reader counts the way the cascade does', () => {
  assert.deepEqual(specificityOf('.brand'), [0, 1, 0]);
  assert.deepEqual(specificityOf('.foot a'), [0, 1, 1]);
  assert.deepEqual(specificityOf('.foot .brand'), [0, 2, 0]);
  assert.deepEqual(specificityOf('footer.site .brand'), [0, 2, 1]);
  assert.deepEqual(specificityOf(':where(.x) a'), [0, 0, 1]);
  assert.deepEqual(specificityOf('a:not(.y)'), [0, 1, 1]);
});

test('the footer lockup asks for Albert Sans at weight 600 by the rule that wins', () => {
  const w = winner(footerLockup, 'font-weight');
  assert.ok(w, 'no rule sets the footer lockup weight');
  assert.equal(w.value, '600', `footer lockup weight: ${describe(w)}`);
});

test('the footer lockup still asks for 600 at every screen width the stylesheet names', () => {
  const w = winner(footerLockup, 'font-weight', { includeAt: (at) => at.startsWith('@media') });
  assert.equal(w.value, '600', `footer lockup weight with media rules: ${describe(w)}`);
});

test('the header lockup asks for 600, unchanged', () => {
  const w = winner(headerLockup, 'font-weight', { includeAt: (at) => at.startsWith('@media') });
  assert.ok(w, 'no rule sets the header lockup weight');
  assert.equal(w.value, '600', `header lockup weight: ${describe(w)}`);
  assert.equal(winner(headerLockup, 'font-family').value, 'var(--font-display)');
});

test('both lockups draw in the display face, the one Albert Sans the site loads', () => {
  for (const chain of [footerLockup, headerLockup]) {
    const w = winner(chain, 'font-family', { includeAt: (at) => at.startsWith('@media') });
    assert.equal(w.value, 'var(--font-display)', describe(w));
  }
  const layout = readFileSync(new URL('../src/app/layout.tsx', import.meta.url), 'utf8');
  assert.match(layout, /Albert_Sans\(\{[\s\S]*?weight:\s*\['600'\]/, 'layout.tsx loads Albert Sans at 600');
});
