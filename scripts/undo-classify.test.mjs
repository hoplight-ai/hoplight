#!/usr/bin/env node
// Tests for The Undo List (hoplight.ai/undo): the placement rules in src/lib/undo/classify.ts, the
// Federal Register mapper in src/lib/undo/federal-register.ts, and the copy rules the two curated
// data files must obey. Pure: no network, no server. Run: `node --test scripts/undo-classify.test.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isCeremonial, isJustIn } from '../src/lib/undo/sections.ts';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyRulings,
  rulingMatches,
  bucketForInstrument,
  countByBucket,
  howForInstrument,
  statusFromDisposition,
  whyForInstrument,
} from '../src/lib/undo/classify.ts';
import { rowsFromFederalRegister } from '../src/lib/undo/federal-register.ts';
import { COPY, copyStrings } from '../src/lib/undo/copy.ts';
import { longDate, orderText } from '../src/lib/undo/order-text.ts';
import {
  countLocked,
  countPenInForce,
  groupByInstrument,
  groupPen,
  footnoteOf,
  howOf,
  isAlreadyDone,
  isLeave,
  isPenInForce,
  matchesQuery,
  tagOf,
  slimRow,
  whyOf,
} from '../src/lib/undo/sections.ts';
import { BUCKETS, INSTRUMENT_LABEL } from '../src/lib/undo/types.ts';
import { ISSUES, ISSUE_KEYS, ISSUE_BY_KEY } from '../src/lib/undo/issues.ts';
import { applyIssues, groupByIssue, MAX_ISSUES_PER_ROW } from '../src/lib/undo/issues-merge.ts';
import { forwardOrderText, forwardOrderView, resolveOrderItems } from '../src/lib/undo/forward-text.ts';
import { issueBars } from '../src/lib/undo/progress.ts';
import { cellAt, fieldBlocks, nameLines, squarify, treeLayout, TREE_DESKTOP, TREE_PHONE } from '../src/lib/undo/field.ts';
import { greyOf, SIGNED, SIGNED_EDGE, SIGNED_TINT, THEMES, THEME_BY_KEY, themeOfIssue, themeOfRow, tintOf } from '../src/lib/undo/themes.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));

test('bucketForInstrument places every instrument', () => {
  const expected = {
    executive_order: 'pen',
    memorandum: 'pen',
    proclamation: 'pen',
    personnel: 'pen',
    treaty: 'pen',
    tariff: 'pen',
    other: 'pen',
    rule: 'pen-process',
    statute: 'sixty',
    cra: 'locked',
    judge: 'locked',
    pardon: 'locked',
    court: 'locked',
  };
  assert.deepEqual(Object.keys(expected).sort(), Object.keys(INSTRUMENT_LABEL).sort(), 'every instrument is covered');
  for (const [instrument, bucket] of Object.entries(expected)) {
    assert.equal(bucketForInstrument(instrument), bucket, instrument);
  }
});

test('statusFromDisposition reads the Federal Register disposition text', () => {
  assert.equal(statusFromDisposition('Revoked by EO 14148'), 'revoked');
  assert.equal(statusFromDisposition('Superseded by EO 14200'), 'revoked');
  assert.equal(statusFromDisposition(''), 'in-force');
  assert.equal(statusFromDisposition(null), 'in-force');
  assert.equal(statusFromDisposition(undefined), 'in-force');
});

const FIXTURE = {
  count: 2,
  total_pages: 1,
  next_page_url: null,
  results: [
    {
      document_number: '2025-01234',
      title: 'Initial Rescissions of Harmful Executive Orders and Actions',
      executive_order_number: 14148,
      signing_date: '2025-01-20',
      publication_date: '2025-01-28',
      html_url: 'https://www.federalregister.gov/documents/2025/01/28/2025-01234/initial-rescissions',
      disposition_notes: 'Revoked by EO 14999',
      topics: ['Executive orders'],
    },
    {
      document_number: '2025-05678',
      title: 'Another Order With No Signing Date',
      executive_order_number: '14200',
      signing_date: null,
      publication_date: '2025-03-05',
      html_url: 'https://www.federalregister.gov/documents/2025/03/05/2025-05678/another-order',
      disposition_notes: null,
    },
  ],
};

test('rowsFromFederalRegister maps a two-item fixture', () => {
  const rows = rowsFromFederalRegister(FIXTURE, 'executive_order');
  assert.equal(rows.length, 2);
  const [a, b] = rows;
  assert.equal(a.id, '2025-01234');
  assert.equal(a.number, 'EO 14148');
  assert.equal(a.date, '2025-01-20');
  assert.equal(a.bucket, 'pen');
  assert.equal(a.status, 'revoked');
  assert.equal(a.reviewed, false);
  assert.deepEqual(a.sources, [{ label: 'Federal Register', url: FIXTURE.results[0].html_url }]);
  assert.equal(b.number, 'EO 14200', 'a string executive_order_number is accepted');
  assert.equal(b.date, '2025-03-05', 'signing_date falls back to publication_date');
  assert.equal(b.status, 'in-force');
  assert.equal(b.sources[0].url, FIXTURE.results[1].html_url);
});

test('rowsFromFederalRegister numbers proclamations, leaves memoranda unnumbered, and skips junk', () => {
  const proc = rowsFromFederalRegister(
    { results: [{ document_number: 'p1', title: 'A proclamation', proclamation_number: 10886, signing_date: '2025-02-01' }] },
    'proclamation',
  );
  assert.equal(proc[0].number, 'Proclamation 10886');
  const memo = rowsFromFederalRegister(
    { results: [{ document_number: 'm1', title: 'A memorandum', signing_date: '2025-02-02' }] },
    'memorandum',
  );
  assert.equal(memo[0].number, undefined);
  assert.deepEqual(rowsFromFederalRegister(null, 'executive_order'), []);
  assert.deepEqual(rowsFromFederalRegister({ results: 'nope' }, 'executive_order'), []);
  assert.deepEqual(rowsFromFederalRegister({ results: [null, 3, { title: 'no id' }] }, 'executive_order'), []);
});

test('applyRulings overrides a matching row, appends a row ruling, marks reviewed, sorts newest first', () => {
  const auto = rowsFromFederalRegister(FIXTURE, 'executive_order');
  const rulings = [
    {
      match: { eo: 14148 },
      bucket: 'locked',
      how: 'Nothing.',
      why: 'Test override.',
      sources: [{ label: 'Test', url: 'https://example.com/ruling' }],
    },
    {
      row: { id: 'test-statute', title: 'A statute', instrument: 'statute', date: '2025-07-04', number: 'Pub. L. 119-21' },
      bucket: 'majority',
      how: 'Reconciliation.',
      why: 'Has a price tag.',
      sources: [{ label: 'Congress.gov', url: 'https://example.com/statute' }],
    },
  ];
  const out = applyRulings(auto, rulings);
  assert.equal(out.length, 3);
  assert.deepEqual(
    out.map((r) => r.id),
    ['test-statute', '2025-05678', '2025-01234'],
    'newest first',
  );
  const overridden = out.find((r) => r.id === '2025-01234');
  assert.equal(overridden.bucket, 'locked');
  assert.equal(overridden.how, 'Nothing.');
  assert.equal(overridden.reviewed, true);
  assert.equal(overridden.sources[0].url, 'https://example.com/ruling', 'ruling sources come first');
  assert.equal(overridden.sources.length, 2, 'the Federal Register source is kept');
  const added = out.find((r) => r.id === 'test-statute');
  assert.equal(added.bucket, 'majority');
  assert.equal(added.status, 'in-force');
  assert.equal(added.reviewed, true);
  const untouched = out.find((r) => r.id === '2025-05678');
  assert.equal(untouched.reviewed, false);
  assert.equal(untouched.bucket, 'pen');
});

test('countByBucket sums to the number of rows', () => {
  const auto = rowsFromFederalRegister(FIXTURE, 'executive_order');
  const out = applyRulings(auto, [
    { row: { id: 'x', title: 'X', instrument: 'judge', date: '2025-05-01' }, bucket: 'locked', how: 'h', why: 'w', sources: [] },
  ]);
  const counts = countByBucket(out);
  assert.deepEqual(Object.keys(counts).sort(), Object.keys(BUCKETS).sort());
  assert.equal(
    Object.values(counts).reduce((a, b) => a + b, 0),
    out.length,
  );
  assert.equal(counts.pen, 2);
  assert.equal(counts.locked, 1);
});

// Copy rules: CLAUDE.md (no clock words on any surface that measures people against time) and the
// house style (no em dashes). Walks every `how`, `why` and `line` string wherever it appears.
const BANNED_WORDS = [
  /days since/i,
  /overdue/i,
  /\bstale\b/i,
  /countdown/i,
  /\bdays (until|to go|left|remaining)\b/i,
  /!/,
];
const EM_DASH = '—';

function collectCopy(node, path, out) {
  if (Array.isArray(node)) {
    node.forEach((v, i) => collectCopy(v, `${path}[${i}]`, out));
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string' && (k === 'how' || k === 'why' || k === 'line')) out.push([`${path}.${k}`, v]);
      else collectCopy(v, `${path}.${k}`, out);
    }
  }
}

function assertCleanCopy(entries, where) {
  for (const [path, text] of entries) {
    assert.ok(!text.includes(EM_DASH), `${where} ${path} contains an em dash`);
    for (const re of BANNED_WORDS) assert.ok(!re.test(text), `${where} ${path} matches ${re}`);
  }
}

test('BUCKETS and the instrument defaults carry no em dash and no clock word', () => {
  const entries = [];
  collectCopy(BUCKETS, 'BUCKETS', entries);
  for (const [bucket, b] of Object.entries(BUCKETS)) entries.push([`BUCKETS.${bucket}.label`, b.label]);
  for (const instrument of Object.keys(INSTRUMENT_LABEL)) {
    entries.push([`howForInstrument(${instrument})`, howForInstrument(instrument)]);
    entries.push([`whyForInstrument(${instrument})`, whyForInstrument(instrument)]);
    entries.push([`INSTRUMENT_LABEL.${instrument}`, INSTRUMENT_LABEL[instrument]]);
  }
  assert.ok(entries.length > 30);
  assertCleanCopy(entries, '');
});

for (const file of ['src/data/undo/rulings.json', 'src/data/undo/curated.json']) {
  test(`${file} is an array of rulings with clean copy`, () => {
    const data = readJson(file);
    assert.ok(Array.isArray(data), 'top level is an array');
    for (const [i, r] of data.entries()) {
      assert.ok(r.match || r.row, `entry ${i} has a match or a row`);
      assert.ok(Object.hasOwn(BUCKETS, r.bucket), `entry ${i} has a known bucket`);
      assert.ok(Array.isArray(r.sources), `entry ${i} has a sources array`);
    }
    const entries = [];
    collectCopy(data, file, entries);
    assertCleanCopy(entries, file);
  });
}

test('orderText writes the whole document for an order, a proclamation and a memorandum', () => {
  assert.equal(
    orderText({ instrument: 'executive_order', title: 'Initial Rescissions of Harmful Executive Orders and Actions', date: '2025-01-20', number: 'EO 14148' }),
    'Executive Order 14148 of January 20, 2025 (Initial Rescissions of Harmful Executive Orders and Actions) is hereby revoked.',
  );
  assert.equal(
    orderText({ instrument: 'proclamation', title: 'Adjusting Imports of Steel', date: '2025-02-10', number: 'Proclamation 10896' }),
    'Proclamation 10896 of February 10, 2025 (Adjusting Imports of Steel) is hereby rescinded.',
  );
  assert.equal(
    orderText({ instrument: 'memorandum', title: 'Restoring Merit', date: '2025-12-01' }),
    'The Presidential Memorandum of December 1, 2025 (Restoring Merit) is hereby withdrawn.',
  );
});

test('orderText returns null for anything a pen alone does not finish, and tolerates a missing number', () => {
  for (const instrument of ['statute', 'rule', 'cra', 'judge', 'treaty', 'tariff', 'personnel', 'pardon', 'court', 'other']) {
    assert.equal(orderText({ instrument, title: 'T', date: '2025-05-01', number: 'EO 1' }), null, instrument);
  }
  assert.equal(
    orderText({ instrument: 'executive_order', title: 'T', date: '2025-05-01' }),
    'Executive Order of May 1, 2025 (T) is hereby revoked.',
  );
  assert.equal(longDate('2025-09-30'), 'September 30, 2025');
  assert.equal(longDate('not a date'), 'not a date');
});

const R = (over) => ({
  id: 'x', title: 'T', instrument: 'executive_order', date: '2025-01-20', bucket: 'pen', how: 'h', why: 'w',
  status: 'in-force', reviewed: true, sources: [{ label: 'a', url: 'https://example.com/a' }, { label: 'b', url: 'https://example.com/b' }], ...over,
});

test('the hero numbers: penInForce counts pen rows in force, pending or enjoined, locked counts every locked row', () => {
  const rows = [
    R({ id: '1' }),
    R({ id: '2', status: 'pending' }),
    R({ id: '3', status: 'revoked' }),
    R({ id: '4', status: 'enjoined' }),
    R({ id: '5', bucket: 'pen-process' }),
    R({ id: '6', bucket: 'locked', instrument: 'judge' }),
    R({ id: '7', bucket: 'locked', instrument: 'pardon', status: 'in-force' }),
  ];
  assert.equal(countPenInForce(rows), 3);
  assert.equal(countLocked(rows), 2);
  assert.deepEqual(rows.filter(isAlreadyDone).map((r) => r.id), ['3']);
});

test('groupPen follows the owner order, sends unnamed instruments to the last group, drops empty groups', () => {
  const rows = ['personnel', 'executive_order', 'treaty', 'rule', 'tariff', 'other', 'memorandum', 'proclamation'].map((instrument) => R({ id: instrument, instrument }));
  const groups = groupPen(rows);
  assert.deepEqual(groups.map((g) => g.label), ['Executive orders', 'Proclamations', 'Memoranda', 'Tariffs', 'Things America quit', 'Appointments and agency moves']);
  assert.deepEqual(groups[5].rows.map((r) => r.id).sort(), ['other', 'personnel', 'rule']);
  assert.equal(groups.reduce((n, g) => n + g.rows.length, 0), rows.length, 'no row falls out');
  assert.deepEqual(groupPen([R({ instrument: 'tariff' })]).map((g) => g.key), ['tariff']);
  const locked = groupByInstrument([R({ instrument: 'pardon' }), R({ instrument: 'judge' }), R({ instrument: 'judge' })], INSTRUMENT_LABEL);
  assert.deepEqual(locked.map((g) => [g.key, g.rows.length]), [['judge', 2], ['pardon', 1]]);
});

test('matchesQuery reads title or number, ignoring case and space', () => {
  assert.ok(matchesQuery({ title: 'Tariff on steel' }, ' TARIFF '));
  assert.ok(matchesQuery({ title: 'x', number: 'EO 14148' }, 'eo 14148'));
  assert.ok(!matchesQuery({ title: 'x' }, 'zzz'));
  assert.ok(matchesQuery({ title: 'x' }, ''));
});

test('slimRow drops boilerplate from unreviewed rows and the client rebuilds it exactly', () => {
  const auto = rowsFromFederalRegister(FIXTURE, 'executive_order')[0];
  auto.agency = 'Agency';
  auto.topics = ['t'];
  const slim = slimRow(auto);
  assert.equal(slim.how, undefined);
  assert.equal(slim.why, undefined);
  assert.equal(howOf(slim), auto.how);
  assert.equal(whyOf(slim), auto.why);
  assert.ok(!('agency' in slim) && !('topics' in slim));
  assert.equal(slim.sources.length, 1);
  // A reviewed row keeps its own words, even when they equal the default.
  const kept = slimRow(R({ how: 'Sign an order revoking it.' }));
  assert.equal(howOf(kept), 'Sign an order revoking it.');
  assert.equal(whyOf(kept), 'w');
  // An unreviewed row whose text was changed keeps it.
  const edited = slimRow({ ...auto, how: 'Something else.' });
  assert.equal(howOf(edited), 'Something else.');
});

test('the page copy carries no em dash, clock word or exclamation mark', () => {
  const entries = copyStrings();
  assert.ok(entries.length > 25, `only ${entries.length} strings found`);
  assertCleanCopy(entries, '');
  assert.equal(COPY.hero.lead.length, 2);
  assert.ok(COPY.cta.mailto.startsWith('mailto:whit@hoplight.ai'));
});

test('a commemorative proclamation is kept off the to-do list; a substantive one stays on it', () => {
  const P = (title) => ({ instrument: 'proclamation', title });
  for (const t of [
    'National Manufacturing Day, 2026',
    "Gold Star Mother's and Family's Day, 2026",
    'Patriot Day 2026, the 25th Anniversary of the September 11 Terrorist Attacks',
    'Honoring the Memory of Charlie Kirk',
    'Martin Luther King, Jr., Federal Holiday, 2026',
    'Days of Remembrance of Victims of the Holocaust, 2025',
    'National Fallen Firefighters Memorial Weekend, 2025',
    'Death of Senator Lindsey Graham',
  ]) assert.equal(isCeremonial(P(t)), true, t);
  for (const t of [
    'Adjusting Imports of Copper Into the United States',
    'Modifying the Bears Ears National Monument',
    'Restricting the Entry of Foreign Nationals To Protect the United States From Foreign Terrorists and Other National Security and Public Safety Threats',
    'Granting Pardons for Certain Offenses Related to the 2020 Presidential Election',
    'Ratepayer Protection Pledge',
    'Establishing Project Homecoming',
  ]) assert.equal(isCeremonial(P(t)), false, t);
  assert.equal(isCeremonial({ instrument: 'executive_order', title: 'National Manufacturing Day, 2026' }), false);
});

// ---- Headlines: our own line for every row (2026-10-09) -------------------------------------------

const HEADLINE_DIR = join(ROOT, 'src/data/undo/headlines');
const STATUSES = ['in-force', 'enjoined', 'vacated', 'revoked', 'expired', 'struck', 'pending'];
const VERDICTS = ['undo', 'leave'];
const MATCH_KEYS = ['eo', 'proclamation', 'document_number', 'title', 'id'];
const MIDDLE_DOT = '\u00b7';

const HEADLINE_RULING = {
  match: { eo: 14148 },
  headline: 'Cancelled dozens of Biden-era protections in one stroke',
  how: 'Restore the protections it cancelled.',
  why: 'An order that cancels other orders is only an order.',
  bucket: 'pen',
  status: 'in-force',
  verdict: 'undo',
  sources: [{ label: 'Headline source', url: 'https://example.com/headline' }],
};
const OFFICIAL = 'Initial Rescissions of Harmful Executive Orders and Actions';

test('rulingMatches reads an exact title, trimmed and case-blind, and a row id', () => {
  const [row] = rowsFromFederalRegister(FIXTURE, 'executive_order');
  assert.ok(rulingMatches({ match: { title: `  ${OFFICIAL.toUpperCase()} ` } }, row));
  assert.ok(!rulingMatches({ match: { title: 'Initial Rescissions' } }, row), 'a partial title does not match');
  assert.ok(rulingMatches({ match: { id: '2025-01234' } }, row));
  assert.ok(!rulingMatches({ match: { id: '2025-0123' } }, row));
  assert.ok(!rulingMatches({ bucket: 'pen' }, row), 'no match key, no match');
});

test('a headline ruling puts our line in title and the official title in official', () => {
  const auto = rowsFromFederalRegister(FIXTURE, 'executive_order');
  const out = applyRulings(auto, [HEADLINE_RULING]);
  const row = out.find((r) => r.id === '2025-01234');
  assert.equal(row.title, HEADLINE_RULING.headline);
  assert.equal(row.official, OFFICIAL);
  assert.equal(row.verdict, 'undo');
  assert.equal(row.unsure, undefined);
  assert.equal(row.reviewed, true);
  assert.equal(row.how, HEADLINE_RULING.how);
  assert.equal(row.sources[0].url, 'https://example.com/headline');
  const untouched = out.find((r) => r.id === '2025-05678');
  assert.equal(untouched.official, undefined);
  assert.equal(untouched.title, 'Another Order With No Signing Date');
});

test('a later ruling overrides an earlier one, and official keeps the first title', () => {
  const auto = rowsFromFederalRegister(FIXTURE, 'executive_order');
  const plain = { match: { eo: 14148 }, bucket: 'locked', how: 'Nothing.', why: 'Plain ruling.', sources: [{ label: 'p', url: 'https://example.com/plain' }] };
  const later = { ...HEADLINE_RULING, match: { title: OFFICIAL }, verdict: 'leave', unsure: true };
  const evenLater = { ...HEADLINE_RULING, match: { eo: 14148 }, headline: 'A second, surer line', unsure: undefined };
  let row = applyRulings(auto, [plain, later]).find((r) => r.id === '2025-01234');
  assert.equal(row.bucket, 'pen', 'the headline ruling written after the plain one wins');
  assert.equal(row.title, later.headline);
  assert.equal(row.verdict, 'leave');
  assert.equal(row.unsure, true);
  assert.equal(row.sources.length, 3, 'headline source, plain source, Federal Register source');
  row = applyRulings(auto, [later, plain]).find((r) => r.id === '2025-01234');
  assert.equal(row.bucket, 'locked', 'the plain ruling written last wins on the fields it sets');
  assert.equal(row.title, later.headline, 'and leaves the headline alone');
  assert.equal(row.verdict, 'leave', 'a ruling that does not name a verdict keeps the earlier one');
  row = applyRulings(auto, [later, evenLater]).find((r) => r.id === '2025-01234');
  assert.equal(row.title, 'A second, surer line');
  assert.equal(row.official, OFFICIAL, 'official is the administration title, not the first headline');
  assert.equal(row.unsure, undefined, 'a later headline ruling clears unsure');
  assert.equal(row.sources.filter((x) => x.url === 'https://example.com/headline').length, 1, 'sources are not doubled');
});

test('a row ruling can be re-worded by a later id ruling, wherever it sits in the array', () => {
  const rowRuling = {
    row: { id: 'cur-1', title: 'CRA repeal: Test rule', instrument: 'cra', date: '2025-03-14', number: 'Pub. L. 119-2' },
    bucket: 'locked', how: 'Only Congress.', why: 'CRA.', sources: [{ label: 'c', url: 'https://example.com/c' }],
  };
  const idRuling = { match: { id: 'cur-1' }, headline: 'Let polluters off the hook', bucket: 'locked', how: 'Only Congress restores it.', why: 'CRA.', verdict: 'undo', sources: [] };
  for (const order of [[rowRuling, idRuling], [idRuling, rowRuling]]) {
    const out = applyRulings([], order);
    assert.equal(out.length, 1);
    assert.equal(out[0].title, 'Let polluters off the hook');
    assert.equal(out[0].official, undefined, 'a curated row has no official title: its old title was ours');
    assert.equal(out[0].how, 'Only Congress restores it.');
    assert.equal(out[0].sources.length, 1, 'an empty sources list keeps the row sources');
  }
});

test('isLeave pulls a row out of Before lunch, the hero number and the locked number', () => {
  const rows = [
    R({ id: 'a' }),
    R({ id: 'b', verdict: 'leave' }),
    R({ id: 'c', verdict: 'undo' }),
    R({ id: 'd', bucket: 'locked', instrument: 'judge' }),
    R({ id: 'e', bucket: 'locked', instrument: 'judge', verdict: 'leave' }),
    R({ id: 'f', status: 'revoked', verdict: 'leave' }),
  ];
  assert.equal(isLeave(rows[1]), true);
  assert.equal(isLeave(rows[0]), false);
  assert.equal(isLeave({}), false);
  assert.deepEqual(rows.filter(isPenInForce).map((r) => r.id), ['a', 'c']);
  assert.equal(countPenInForce(rows), 2);
  assert.equal(countLocked(rows), 1);
  assert.deepEqual(rows.filter(isAlreadyDone).map((r) => r.id), [], 'a leave row is not also "already done"');
});

test('orderText names the order by its official title when we re-worded it', () => {
  assert.equal(
    orderText({ instrument: 'executive_order', title: 'Cancelled dozens of protections', official: OFFICIAL, date: '2025-01-20', number: 'EO 14148' }),
    `Executive Order 14148 of January 20, 2025 (${OFFICIAL}) is hereby revoked.`,
  );
  assert.equal(
    orderText({ instrument: 'memorandum', title: 'Our line', official: 'Their line', date: '2025-12-01' }),
    'The Presidential Memorandum of December 1, 2025 (Their line) is hereby withdrawn.',
  );
});

test('footnoteOf joins number, date and the official title with middle dots', () => {
  assert.equal(footnoteOf({ number: 'EO 14148', date: '2025-01-20', official: OFFICIAL }), `EO 14148 ${MIDDLE_DOT} 2025-01-20 ${MIDDLE_DOT} Officially: ${OFFICIAL}`);
  assert.equal(footnoteOf({ number: 'EO 14148', date: '2025-01-20' }), `EO 14148 ${MIDDLE_DOT} 2025-01-20`);
  assert.equal(footnoteOf({ date: '2025-01-20', official: 'X' }), `2025-01-20 ${MIDDLE_DOT} Officially: X`);
  assert.ok(!footnoteOf({ number: 'EO 1', date: '2025-01-20', official: 'X' }).includes('-- '));
});

test('mechanism tags: one signature, a new rule, 51 votes, 60 votes, nothing for locked', () => {
  assert.equal(tagOf('pen'), 'one signature');
  assert.equal(tagOf('pen-process'), 'a new rule');
  assert.equal(tagOf('majority'), '51 votes');
  assert.equal(tagOf('sixty'), '60 votes');
  assert.equal(tagOf('locked'), null);
});

test('slimRow ships official, verdict and unsure, and search finds the official title', () => {
  const slim = slimRow(R({ official: 'Their title', verdict: 'leave', unsure: true }));
  assert.equal(slim.official, 'Their title');
  assert.equal(slim.verdict, 'leave');
  assert.equal(slim.unsure, true);
  const plain = slimRow(R());
  assert.ok(!('official' in plain) && !('verdict' in plain) && !('unsure' in plain));
  assert.ok(matchesQuery({ title: 'Our line', official: 'Protecting The Meaning Of Citizenship' }, 'meaning of citizenship'));
  assert.ok(!matchesQuery({ title: 'Our line' }, 'meaning'));
});

test('the "Worth keeping" and mechanism-tag copy follows the house rules', () => {
  assert.equal(COPY.groups.leave, 'Worth keeping');
  assert.equal(
    COPY.leave.intro,
    'Orders a Democratic president would keep or that change nothing worth the ink. Listed so the count is honest.',
  );
  assert.deepEqual(Object.values(COPY.tags).sort(), ['51 votes', '60 votes', 'a new rule', 'one signature']);
});

// The headline files other lanes write. Whatever exists is walked; the folder may be empty.
const headlineFiles = existsSync(HEADLINE_DIR) ? readdirSync(HEADLINE_DIR).filter((f) => f.endsWith('.json')).sort() : [];
const curatedIds = new Set(readJson('src/data/undo/curated.json').map((r) => r.row?.id).filter(Boolean));

test('every headline file is imported by headlines/index.ts, so a gap is a build error', () => {
  const index = readFileSync(join(HEADLINE_DIR, 'index.ts'), 'utf8');
  for (const f of headlineFiles) assert.ok(index.includes(`'./${f}'`), `${f} is not imported in src/data/undo/headlines/index.ts`);
});

for (const f of headlineFiles) {
  test(`headlines/${f}: valid entries, plain copy, headline <= 80 chars, how <= 60 chars`, () => {
    const data = readJson(`src/data/undo/headlines/${f}`);
    assert.ok(Array.isArray(data), 'top level is an array');
    for (const [i, e] of data.entries()) {
      const at = `${f}[${i}]`;
      assert.ok(e.match && typeof e.match === 'object', `${at} has a match`);
      const keys = Object.keys(e.match);
      assert.equal(keys.length, 1, `${at} match names exactly one key`);
      assert.ok(MATCH_KEYS.includes(keys[0]), `${at} match key ${keys[0]} is known`);
      if (keys[0] === 'id') assert.ok(curatedIds.has(e.match.id), `${at} id ${e.match.id} is not a curated row id`);
      assert.equal(typeof e.headline, 'string', `${at} has a headline`);
      assert.ok(e.headline.trim().length > 0 && e.headline.length <= 80, `${at} headline is ${e.headline.length} chars`);
      assert.equal(typeof e.how, 'string', `${at} has a how`);
      assert.ok(e.how.trim().length > 0 && e.how.length <= 60, `${at} how is ${e.how.length} chars`);
      assert.equal(typeof e.why, 'string', `${at} has a why`);
      assert.ok(Object.hasOwn(BUCKETS, e.bucket), `${at} bucket ${e.bucket}`);
      assert.ok(STATUSES.includes(e.status), `${at} status ${e.status}`);
      assert.ok(VERDICTS.includes(e.verdict), `${at} verdict ${e.verdict}`);
      assert.ok(Array.isArray(e.sources), `${at} has a sources array`);
      for (const src of e.sources) assert.ok(src.label && /^https?:\/\//.test(src.url), `${at} source has a label and a url`);
      if (e.unsure !== undefined) assert.equal(e.unsure, true, `${at} unsure is true or absent`);
    }
    const entries = [];
    for (const [i, e] of data.entries()) {
      for (const k of ['headline', 'how', 'why']) entries.push([`${f}[${i}].${k}`, e[k] ?? '']);
    }
    assertCleanCopy(entries, `headlines/${f}`);
  });
}

test('a feed row with no headline yet waits in Just in and is out of the pen count', () => {
  const fresh = R({ id: '2026-99999', reviewed: false });
  const written = R({ id: '2026-99998', reviewed: false, title: 'National Manufacturing Day, 2026', instrument: 'proclamation' });
  assert.equal(isJustIn(fresh), true);
  assert.equal(isJustIn(written), false, 'a commemorative proclamation has its own group');
  assert.equal(isJustIn(R({ reviewed: true })), false);
  assert.equal(isJustIn(R({ reviewed: false, bucket: 'locked', instrument: 'judge' })), false);
  assert.equal(countPenInForce([fresh, R({ id: 'ok' })]), 1);
});

// ---- Issues, progress by issue, Forward Orders (2026-10-15) ----------------------------------------

const ISSUE_DIR = join(ROOT, 'src/data/undo/issues');
const issueFiles = existsSync(ISSUE_DIR) ? readdirSync(ISSUE_DIR).filter((f) => f.endsWith('.json')).sort() : [];
const FORWARD_FILE = 'src/data/undo/forward.json';
const forwardData = existsSync(join(ROOT, FORWARD_FILE)) ? readJson(FORWARD_FILE) : [];
const FR_NUMBER = /^\d{4}-\d+$/;
const BANNED_IN_HEADINGS = /\b(reverse|reversal|roll(?:ing)? back|rollback|restor\w*)\b/i;

test('every issue in ISSUES has a key, a label and a one-line description, and none repeats', () => {
  assert.equal(ISSUES.length, 16);
  assert.equal(new Set(ISSUE_KEYS).size, ISSUES.length, 'keys are unique');
  assert.equal(new Set(ISSUES.map((i) => i.label)).size, ISSUES.length, 'labels are unique');
  for (const i of ISSUES) {
    assert.ok(i.key && typeof i.label === 'string' && i.label.trim().length > 0, `${i.key} has a label`);
    assert.ok(typeof i.line === 'string' && i.line.trim().length > 0, `${i.key} has a line`);
    assert.equal(ISSUE_BY_KEY[i.key], i);
  }
  assertCleanCopy(ISSUES.flatMap((i) => [[`${i.key}.label`, i.label], [`${i.key}.line`, i.line]]), 'ISSUES');
});

const ROWS = [
  R({ id: '2025-00001', number: 'EO 14160', title: 'Protecting the Meaning and Value of American Citizenship' }),
  R({ id: '2025-00002', instrument: 'proclamation', number: 'Proclamation 10888', title: 'Adjusting Imports of Steel', date: '2025-02-10' }),
  R({ id: '2025-00003', instrument: 'memorandum', title: 'Restoring Merit in Hiring', official: 'Memorandum on Merit', date: '2025-06-07' }),
  R({ id: 'tariff-canada', instrument: 'tariff', title: 'Tariffs on Canadian goods', date: '2025-03-04' }),
  R({ id: 'other-row', title: 'Untouched' }),
];

test('applyIssues attaches by eo, proclamation, document_number, title and id, and leaves [] otherwise', () => {
  const tags = [
    { match: { eo: 14160 }, issues: ['immigrants'] },
    { match: { proclamation: 10888 }, issues: ['prices', 'farms-rural'] },
    { match: { document_number: '2025-00003' }, issues: ['government-works'] },
    { match: { title: '  tariffs on canadian GOODS ' }, issues: ['prices'] },
    { match: { id: 'tariff-canada' }, issues: ['allies', 'prices'] },
  ];
  const out = applyIssues(ROWS, tags);
  assert.equal(out.length, ROWS.length);
  assert.deepEqual(out[0].issues, ['immigrants']);
  assert.deepEqual(out[1].issues, ['prices', 'farms-rural']);
  assert.deepEqual(out[2].issues, ['government-works']);
  assert.deepEqual(out[3].issues, ['prices', 'allies'], 'two entries hit one row: distinct keys, first entry first');
  assert.deepEqual(out[4].issues, [], 'untagged is an empty list');
  assert.ok(!('issues' in ROWS[0]), 'the input rows are not changed');
  // The memorandum also answers to its official title.
  assert.deepEqual(applyIssues(ROWS, [{ match: { title: 'Memorandum on Merit' }, issues: ['paycheck'] }])[2].issues, ['paycheck']);
  // A row never carries more than three.
  const crowded = applyIssues(ROWS.slice(0, 1), [
    { match: { eo: 14160 }, issues: ['health', 'prices', 'women'] },
    { match: { id: '2025-00001' }, issues: ['schools', 'science'] },
  ]);
  assert.deepEqual(crowded[0].issues, ['health', 'prices', 'women']);
  assert.equal(MAX_ISSUES_PER_ROW, 3);
});

test('slimRow ships issues when a row has them and leaves them out when it has none', () => {
  assert.deepEqual(slimRow(R({ issues: ['health', 'women'] })).issues, ['health', 'women']);
  assert.ok(!('issues' in slimRow(R({ issues: [] }))));
  assert.ok(!('issues' in slimRow(R())));
});

test('groupByIssue puts a row under its first issue only, in table order, untagged last', () => {
  const rows = [
    R({ id: 'a', issues: ['health', 'paycheck', 'women'] }),
    R({ id: 'b', issues: ['paycheck'] }),
    R({ id: 'c' }),
    R({ id: 'd', issues: ['women', 'health'] }),
  ];
  const groups = groupByIssue(rows);
  assert.deepEqual(groups.map((g) => [g.key, g.rows.map((r) => r.id)]), [
    ['paycheck', ['b']],
    ['health', ['a']],
    ['women', ['d']],
    ['none', ['c']],
  ]);
  assert.equal(groups.reduce((n, g) => n + g.rows.length, 0), rows.length, 'nothing doubles or drops');
  assert.deepEqual(groupByIssue([]), []);
});

test('issueBars counts each issue by what it takes, drops leave, commemorative, done and just-in rows', () => {
  const rows = [
    R({ id: 'p1', issues: ['health'] }),
    R({ id: 'p2', issues: ['health', 'women'] }),
    R({ id: 'p3', issues: ['health'], status: 'enjoined' }),
    R({ id: 'pp', issues: ['health'], bucket: 'pen-process', instrument: 'rule' }),
    R({ id: 'm1', issues: ['health'], bucket: 'majority', instrument: 'statute' }),
    R({ id: 's1', issues: ['health'], bucket: 'sixty', instrument: 'statute' }),
    R({ id: 'l1', issues: ['health'], bucket: 'locked', instrument: 'judge' }),
    R({ id: 'x-leave', issues: ['health'], verdict: 'leave' }),
    R({ id: 'x-ceremonial', issues: ['health'], instrument: 'proclamation', title: 'National Health Day, 2026' }),
    R({ id: 'x-done', issues: ['health'], status: 'revoked' }),
    R({ id: 'x-done-rule', issues: ['health'], bucket: 'pen-process', instrument: 'rule', status: 'vacated' }),
    R({ id: 'x-justin', issues: ['health'], reviewed: false }),
    R({ id: 'x-untagged' }),
    R({ id: 'w1', issues: ['women', 'women'] }),
  ];
  const bars = issueBars(rows, new Set(['p1', 'p3', 'x-done', 'not-a-row']));
  assert.deepEqual(bars.map((b) => b.key), ['health', 'women'], 'biggest first, empty issues dropped');
  const health = bars[0];
  assert.deepEqual(
    { total: health.total, pen: health.pen, process: health.process, congress: health.congress, locked: health.locked, signedPen: health.signedPen },
    { total: 7, pen: 3, process: 1, congress: 2, locked: 1, signedPen: 2 },
  );
  assert.equal(health.pen + health.process + health.congress + health.locked, health.total, 'segments add up to the total');
  assert.equal(health.label, 'Your health care');
  assert.deepEqual(
    { total: bars[1].total, pen: bars[1].pen, signedPen: bars[1].signedPen },
    { total: 2, pen: 2, signedPen: 0 },
    'a row listing an issue twice counts once, and women has p2 and w1',
  );
  assert.equal(bars[1].total, 2);
  // Ties keep the order of the table; the hero's pen count agrees with the pen column when every pen row is tagged.
  const tie = issueBars([R({ id: 't1', issues: ['women'] }), R({ id: 't2', issues: ['paycheck'] })]);
  assert.deepEqual(tie.map((b) => b.key), ['paycheck', 'women']);
  assert.deepEqual(issueBars([]), []);
});

const ORDER_ROWS = [
  R({ id: '2025-00001', number: 'EO 14160', date: '2025-01-20', title: 'Protecting the Meaning and Value of American Citizenship' }),
  R({ id: '2025-00002', instrument: 'proclamation', number: 'Proclamation 10888', title: 'Adjusting Imports of Steel', date: '2025-01-20' }),
  R({ id: '2025-00003', instrument: 'memorandum', title: 'Our line', official: 'Restoring Merit in Hiring', date: '2025-06-07' }),
  R({ id: 'tariff-canada', instrument: 'tariff', title: 'Tariffs on Canadian goods', date: '2025-03-04' }),
  R({ id: 'tariff-mexico', instrument: 'tariff', title: 'Tariffs on Mexican goods', date: '2025-03-04' }),
];
const FIXTURE_ORDER = {
  id: 'fx',
  title: 'Fair prices for what families buy',
  purpose: 'This order ends the taxes at the register.',
  issues: ['prices'],
  items: [{ eo: 14160 }, { proclamation: 10888 }, { document_number: '2025-00003' }, { id: 'tariff-canada' }, { id: 'tariff-mexico' }, { id: 'tariff-canada' }, { eo: 99999 }],
};

test('forwardOrderText writes the four sections and lists every item the way a president would name it', () => {
  const text = forwardOrderText(FIXTURE_ORDER, ORDER_ROWS);
  const parts = text.split('\n\n');
  assert.equal(parts[0], 'EXECUTIVE ORDER');
  assert.equal(parts[1], 'FAIR PRICES FOR WHAT FAMILIES BUY');
  assert.equal(parts[2], 'By the authority vested in me as President by the Constitution and the laws of the United States of America, it is hereby ordered:');
  assert.equal(parts[3], 'Section 1. Purpose. This order ends the taxes at the register.');
  assert.equal(
    parts[4],
    'Sec. 2. Revocations. The following are revoked: Executive Order 14160 of January 20, 2025, Proclamation 10888 of January 20, 2025 and the Presidential Memorandum of June 7, 2025 (Restoring Merit in Hiring). ' +
      'The heads of the relevant agencies shall, within 30 days, take all lawful steps to end the following actions: Tariffs on Canadian goods and Tariffs on Mexican goods.',
  );
  assert.ok(parts[5].startsWith('Sec. 3. Implementation. The heads of agencies shall promptly rescind any guidance, policy or rule issued to implement the actions revoked by this order'));
  assert.ok(parts[6].startsWith('Sec. 4. General Provisions. Nothing in this order shall be construed to impair the authority granted by law'));
  assert.ok(parts[6].endsWith('subject to the availability of appropriations.'));
  assert.equal(parts.length, 7);
  assert.ok(!text.includes('Tariffs on Canadian goods, Tariffs on Canadian goods'), 'an item named twice appears once');
});

test('forwardOrderText leaves out the sentence it has nothing for, and an unmatched item is skipped and counted', () => {
  const onlyAgencies = forwardOrderText({ ...FIXTURE_ORDER, items: [{ id: 'tariff-canada' }] }, ORDER_ROWS);
  assert.ok(!onlyAgencies.includes('The following are revoked'));
  assert.ok(onlyAgencies.includes('The heads of the relevant agencies shall, within 30 days'));
  const onlyOrders = forwardOrderText({ ...FIXTURE_ORDER, items: [{ eo: 14160 }] }, ORDER_ROWS);
  assert.ok(onlyOrders.includes('The following are revoked: Executive Order 14160 of January 20, 2025.'));
  assert.ok(!onlyOrders.includes('heads of the relevant agencies shall, within'));
  const resolved = resolveOrderItems(FIXTURE_ORDER, ORDER_ROWS);
  assert.equal(resolved.rows.length, 5);
  assert.equal(resolved.missing, 1, 'eo 99999 matches no row');
  assert.deepEqual(forwardOrderView(FIXTURE_ORDER, ORDER_ROWS).ids, ['2025-00001', '2025-00002', '2025-00003', 'tariff-canada', 'tariff-mexico']);
  // The page hands the browser ids; the text from ids is the text from the original match keys.
  const fromIds = forwardOrderText({ ...FIXTURE_ORDER, items: forwardOrderView(FIXTURE_ORDER, ORDER_ROWS).ids.map((id) => ({ id })) }, ORDER_ROWS);
  assert.equal(fromIds, forwardOrderText(FIXTURE_ORDER, ORDER_ROWS));
});

for (const f of issueFiles) {
  test(`issues/${f}: an array of tags with a known match, valid issue keys, one to three each`, () => {
    const data = readJson(`src/data/undo/issues/${f}`);
    assert.ok(Array.isArray(data), 'top level is an array');
    for (const [i, t] of data.entries()) {
      const at = `${f}[${i}]`;
      assert.ok(t.match && typeof t.match === 'object', `${at} has a match`);
      const keys = Object.keys(t.match);
      assert.equal(keys.length, 1, `${at} match names exactly one key`);
      assert.ok(MATCH_KEYS.includes(keys[0]), `${at} match key ${keys[0]} is known`);
      if (keys[0] === 'id') {
        assert.ok(curatedIds.has(t.match.id) || FR_NUMBER.test(t.match.id), `${at} id ${t.match.id} is neither a curated row id nor a Federal Register number`);
      }
      assert.ok(Array.isArray(t.issues), `${at} has an issues list`);
      assert.ok(t.issues.length >= 1 && t.issues.length <= 3, `${at} has ${t.issues.length} issues`);
      assert.equal(new Set(t.issues).size, t.issues.length, `${at} repeats an issue`);
      for (const k of t.issues) assert.ok(ISSUE_KEYS.includes(k), `${at} issue ${k} is not in ISSUES`);
    }
  });
}

test('every issues file is imported by issues/index.ts, so a gap is a build error', () => {
  const index = readFileSync(join(ISSUE_DIR, 'index.ts'), 'utf8');
  for (const f of issueFiles) assert.ok(index.includes(`'./${f}'`), `${f} is not imported in src/data/undo/issues/index.ts`);
});

test('forward.json: every order has a title, a purpose, one to three issues, real items, and no item is in two orders', () => {
  assert.ok(Array.isArray(forwardData), 'top level is an array');
  const seenIds = new Set();
  const seenItems = new Map();
  for (const [i, o] of forwardData.entries()) {
    const at = `forward.json[${i}]`;
    assert.ok(typeof o.id === 'string' && o.id.length > 0 && !seenIds.has(o.id), `${at} has a unique id`);
    seenIds.add(o.id);
    assert.ok(typeof o.title === 'string' && o.title.trim().length > 0, `${at} has a title`);
    // UNDOTREE1 (2026-11-18): every order carries the frame name its rectangle wears.
    assert.ok(typeof o.frame === 'string' && o.frame.trim().length > 0 && o.frame.length <= 32, `${at} has a frame name of 32 characters or fewer`);
    assert.ok(!BANNED_IN_HEADINGS.test(o.frame), `${at} frame says reverse, roll back or restore`);
    assertCleanCopy([[`${at}.frame`, o.frame]], FORWARD_FILE);
    assert.ok(typeof o.purpose === 'string' && o.purpose.trim().length > 0, `${at} has a purpose`);
    assert.ok(Array.isArray(o.issues) && o.issues.length >= 1 && o.issues.length <= 3, `${at} has one to three issues`);
    for (const k of o.issues) assert.ok(ISSUE_KEYS.includes(k), `${at} issue ${k} is not in ISSUES`);
    assert.ok(Array.isArray(o.items) && o.items.length > 0, `${at} has items`);
    for (const [j, m] of o.items.entries()) {
      const keys = Object.keys(m);
      assert.equal(keys.length, 1, `${at}.items[${j}] names exactly one key`);
      assert.ok(MATCH_KEYS.includes(keys[0]), `${at}.items[${j}] key ${keys[0]} is known`);
      if (keys[0] === 'id') assert.ok(curatedIds.has(m.id) || FR_NUMBER.test(m.id), `${at}.items[${j}] id ${m.id} is not a row id`);
      const sig = `${keys[0]}:${String(m[keys[0]]).trim().toLowerCase()}`;
      assert.ok(!seenItems.has(sig), `${at}.items[${j}] ${sig} is also in order ${seenItems.get(sig)}`);
      seenItems.set(sig, o.id);
    }
    assert.ok(!BANNED_IN_HEADINGS.test(o.title), `${at} title says reverse, roll back or restore`);
    assertCleanCopy([[`${at}.title`, o.title], [`${at}.purpose`, o.purpose]], FORWARD_FILE);
  }
});

test('the order copy left on the page follows the house rules: no reverse, roll back or restore', () => {
  for (const [path, text] of [
    ['forward.draftShow', COPY.forward.draftShow],
    ['forward.sign', COPY.forward.sign],
    ['tree.label', COPY.tree.label],
    ['tree.bundled', COPY.tree.bundled],
  ]) assert.ok(!BANNED_IN_HEADINGS.test(text), `${path} says reverse, roll back or restore`);
  // Round 3 (2026-11-08): the page's one unit is "executive actions", never "items".
  assert.equal(COPY.forward.footnote(41), '41 executive actions, one signature.');
  // UNDOTREE1 (2026-11-18): the issue bars, the order rows and the key by kind left the first page.
  for (const k of ['land', 'key']) assert.ok(!(k in COPY), `COPY.${k} is gone with its section`);
  for (const k of ['title', 'intro', 'open', 'close', 'itemsFor', 'noneFor', 'undoes']) assert.ok(!(k in COPY.forward), `COPY.forward.${k} is gone with the order rows`);
});

test('the tree: every pen item sits in exactly one block, orders first, strays last', () => {
  const orders = [
    { id: 'o1', title: 'One', frame: 'Frame one', issues: ['health'], ids: ['a', 'b', 'c'] },
    { id: 'o2', title: 'Two', issues: ['prices'], ids: ['d', 'x', 'b'] },
    { id: 'o3', title: 'Three', issues: ['allies'], ids: ['x'] },
  ];
  // 'x' is not a pen item (revoked already); 'e' is a pen item no order names; 'b' is named twice.
  const blocks = fieldBlocks(orders, ['a', 'b', 'c', 'd', 'e'], 'Not yet in an order');
  assert.deepEqual(blocks.map((b) => [b.id, b.n, b.frame, b.ids]), [
    ['o1', 1, 'Frame one', ['a', 'b', 'c']],
    ['o2', 2, 'Two', ['d']],
    ['unbundled', 0, 'Not yet in an order', ['e']],
  ]);
  const all = blocks.flatMap((b) => b.ids);
  assert.equal(all.length, new Set(all).size, 'no id twice');
  assert.equal(all.length, 5, 'every pen item drawn');
  assert.deepEqual(fieldBlocks(orders, ['a'], 'x').map((b) => b.id), ['o1'], 'an order with nothing standing draws no block');
});

test('squarify tiles the whole area, largest first, with no box lost', () => {
  const items = [{ k: 'a', v: 6 }, { k: 'b', v: 6 }, { k: 'c', v: 4 }, { k: 'd', v: 3 }, { k: 'e', v: 2 }, { k: 'f', v: 2 }, { k: 'g', v: 1 }];
  const boxes = squarify(items, 0, 0, 600, 400);
  assert.deepEqual(boxes.map((b) => b.k), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  const area = boxes.reduce((s, b) => s + b.w * b.h, 0);
  assert.ok(Math.abs(area - 600 * 400) < 1e-6, 'the boxes fill the area exactly');
  for (const b of boxes) {
    assert.ok(Math.abs(b.w * b.h - (b.v / 24) * 600 * 400) < 1e-6, `${b.k} is sized by its value`);
    assert.ok(b.x >= -1e-9 && b.y >= -1e-9 && b.x + b.w <= 600 + 1e-6 && b.y + b.h <= 400 + 1e-6, `${b.k} stays inside`);
  }
});

test('nameLines wraps by whole words at the estimate width', () => {
  assert.equal(nameLines("America isn't a quitter", 400, 15), 1);
  assert.equal(nameLines("America isn't a quitter", 100, 15), 3);
  assert.equal(nameLines('Rules for Wall Street too', 120, 13), 2);
});

// The real orders' sizes and frames, so the layout is pinned on the shape the page draws.
const REAL = forwardData.map((o, i) => ({ id: o.id, n: i + 1, title: o.title, frame: o.frame, issues: o.issues, ids: Array.from({ length: [25, 13, 18, 29, 35, 81, 13, 7, 10, 16, 11, 6, 11][i] ?? 5 }, (_, k) => `${o.id}-${k}`) }));

for (const [label, width, opts] of [['1440', 1276, TREE_DESKTOP], ['390', 368, TREE_PHONE]]) {
  test(`the tree at ${label}: every square in one rectangle, one size per band, inside its rectangle, no sliver, every name held`, () => {
    const L = treeLayout(REAL, width, opts);
    assert.equal(L.rects.length, REAL.length, 'one rectangle per order');
    const ids = L.rects.flatMap((r) => r.ids);
    assert.equal(ids.length, REAL.reduce((s, b) => s + b.ids.length, 0), 'the squares are the count');
    assert.equal(new Set(ids).size, ids.length, 'no square twice');
    assert.equal(L.cell, opts.cell, 'the base square size');
    // One square size inside a band of tiles, and every band within its scale range of the base
    // (UNDOAREA1: a band's squares settle on the size at which the band fills the width exactly).
    for (const r of L.rects) {
      assert.ok(r.cell >= opts.cell * opts.minScale - 0.01 && r.cell <= opts.cell * opts.maxScale + 0.01, `${r.id}: square ${r.cell.toFixed(1)}px is out of range`);
      for (const q of L.rects) if (Math.abs(q.y - r.y) < 0.01) assert.ok(Math.abs(q.cell - r.cell) < 0.01, `${r.id} and ${q.id} share a band and a square size`);
    }
    for (const r of L.rects) {
      assert.ok(r.x >= -0.5 && r.y >= -0.5 && r.x + r.w <= width + 0.5 && r.y + r.h <= L.height + 0.5, `${r.id} inside the tree`);
      assert.ok(r.w >= opts.minW - 0.5, `${r.id} is ${Math.round(r.w)}px wide, a sliver`);
      assert.ok(Math.max(r.w / r.h, r.h / r.w) <= 4, `${r.id} is ${Math.round(r.w)} by ${Math.round(r.h)}, a sliver`);
      const last = cellAt(r, r.ids.length - 1, opts);
      assert.ok(last.x + r.cell <= r.w - opts.gutter / 2 - opts.pad + 0.5, `${r.id}: squares run past its right edge`);
      assert.ok(last.y + r.cell <= r.h - opts.gutter / 2 - opts.pad + 0.5, `${r.id}: squares run past its bottom edge`);
      assert.ok(r.labelH >= opts.nameLine + opts.countLine, `${r.id} keeps room for its name and count`);
    }
    // Squares never overlap: their positions are unique across the tree.
    const at = new Set(L.rects.flatMap((r) => r.ids.map((_, k) => { const c = cellAt(r, k, opts); return `${Math.round(r.x + c.x)},${Math.round(r.y + c.y)}`; })));
    assert.equal(at.size, ids.length, 'no two squares in one place');
  });
}

// UNDOAREA1 (2026-11-30): a tile's area follows its count. The last design review found the
// smallest orders drawn about 3.7 times too large by area and an empty band at every tile's foot.
// Area share over count share, from the packing itself; a tile may run over only where its name
// needs the room (the ceiling below), and every tile's squares reach its foot.
const AREA_CEILING = { 1440: 1.4, 390: 2.1 };
for (const [label, width, opts] of [['1440', 1276, TREE_DESKTOP], ['390', 368, TREE_PHONE]]) {
  test(`the tree at ${label}: each tile's area follows its count, and its squares reach its foot`, () => {
    const L = treeLayout(REAL, width, opts);
    const total = REAL.reduce((s, b) => s + b.ids.length, 0);
    const area = L.rects.reduce((s, r) => s + r.w * r.h, 0);
    assert.ok(Math.abs(area - L.width * L.height) < 1, 'the tiles fill the tree with no hole');
    const ratios = L.rects.map((r) => ((r.w * r.h) / area) / (r.ids.length / total));
    const worst = Math.max(...ratios.map((q) => Math.max(q, 1 / q)));
    assert.ok(worst <= AREA_CEILING[label], `largest area-share over count-share ratio is ${worst.toFixed(2)}, over ${AREA_CEILING[label]}`);
    for (const r of L.rects) {
      // The lowest square in the tile sits on its inner foot, so no empty band runs under the squares.
      const lowest = Math.max(...r.ids.map((_, k) => cellAt(r, k, opts).y));
      const size = r.cell ?? opts.cell;
      const foot = r.h - opts.gutter / 2 - opts.pad;
      assert.ok(Math.abs(lowest + size - foot) <= 1, `${r.id}: ${Math.round(foot - lowest - size)}px of empty band at its foot`);
    }
    // UNDOAREA1 round 2 (2026-12-01): the reviewer found the empty band moved under the count line,
    // because a band's label height is its longest name and a one-line name beside a two-line one
    // left a line of white. Every tile's own label must fill the band's label height.
    for (const r of L.rects) {
      const inner = r.w - opts.gutter - 2 * opts.pad;
      const lines = r.nameRows ? r.nameRows.length : nameLines(r.frame, inner, opts.nameSize);
      const own = lines * opts.nameLine + opts.countLine + 4;
      assert.ok(Math.abs(own - r.labelH) < 0.5, `${r.id}: ${Math.round(r.labelH - own)}px of white under its count line`);
      if (r.nameRows) {
        assert.equal(r.nameRows.join(' '), r.frame, `${r.id}: the broken name keeps every word in order`);
        for (const row of r.nameRows) assert.equal(nameLines(row, inner, opts.nameSize), 1, `${r.id}: "${row}" fits its line`);
      }
    }
  });
}

test('the five themes: every issue key in exactly one theme, five hues, tints of their own hue', () => {
  assert.equal(THEMES.length, 5);
  const seen = THEMES.flatMap((t) => t.issues);
  assert.deepEqual([...seen].sort(), [...ISSUE_KEYS].sort(), 'every issue key is in a theme and none is in two');
  assert.equal(new Set(seen).size, seen.length);
  assert.deepEqual(THEMES.map((t) => [t.key, t.name, t.hex]), [
    ['world', 'The world', '#20467E'],
    ['money', 'Money and work', '#EDBA42'],
    ['land', 'Health, land and science', '#347E51'],
    ['people', 'Who counts', '#351030'],
    ['gov', 'Government and safety', '#E67F63'],
  ]);
  // Five grey steps (31, 65, 99, 155, 188), at least 33 apart: who counts darkest, then the world,
  // health, government, money. Health and government sit 56 apart (UNDOAREA1, 2026-11-30: they read as one
  // grey in mixed tiles at 41), about 15 more than before, so the other steps close to 33 or 34.
  const greys = ['people', 'world', 'land', 'gov', 'money'].map((k) => greyOf(THEME_BY_KEY[k].hex));
  for (let i = 1; i < greys.length; i++) assert.ok(greys[i] - greys[i - 1] >= 33, `grey steps ${greys.join(', ')} are 33 apart`);
  assert.ok(greyOf(THEME_BY_KEY.gov.hex) - greyOf(THEME_BY_KEY.land.hex) >= 55, 'health and government read apart in grey');
  // A signed square is hollow: white inside, a navy edge. It differs from every theme square by
  // shape, so it survives grayscale and colour blindness; its edge is far from the money gold in grey.
  assert.equal(SIGNED, '#FFFFFF');
  assert.equal(SIGNED_EDGE, '#0F1B2D');
  assert.ok(greyOf(THEME_BY_KEY.money.hex) - greyOf(SIGNED_EDGE) >= 100, 'the signed edge and money read apart in grey');
  for (const k of ISSUE_KEYS) assert.ok(THEME_BY_KEY[themeOfIssue(k)], `${k} has a theme`);
  assert.equal(themeOfRow({ issues: ['veterans', 'allies'] }), 'gov', 'the first issue decides');
  assert.equal(themeOfRow({ issues: [] }, ['prices']), 'money', 'an untagged action takes its order\'s theme');
  assert.equal(themeOfRow({}), 'gov', 'and every action gets one');
  assert.equal(tintOf('#FFFFFF', 0.24), '#FFFFFF');
  // The page's CSS carries each hue and its tint, never a grey.
  const css = readFileSync(join(ROOT, 'src/app/globals.css'), 'utf8');
  assert.deepEqual(greys, [31, 65, 99, 155, 188]);
  // A tile is white, marked by the line-card edge, never a tint (grey is for table rules only).
  assert.ok(/\.undo-rect \{[^}]*\}/.test(css) && !/\.undo-rect \{[^}]*background/.test(css), 'a tile has no ground');
  assert.ok(css.includes('.undo-rect::before { content: ""; position: absolute; inset: 4px; border: 1px solid var(--line-card);'), 'a tile is marked by the line-card edge');
  for (const t of THEMES) {
    assert.ok(css.includes(`.t-${t.key} { background-color: ${t.hex}; }`), `the CSS draws ${t.key} in ${t.hex}`);
    assert.ok(css.includes(`.undo-sq.is-tint.t-${t.key} { background-color: ${t.tint}; }`), `the CSS tints ${t.key} to ${t.tint}`);
  }
  assert.ok(css.includes(`.undo-sq.is-signed { background-color: ${SIGNED}; box-shadow: inset 0 0 0 2px ${SIGNED_EDGE}; }`), 'a signed square is hollow with a navy edge');
  assert.ok(css.includes(`.undo-sq.is-signed.is-tint { background-color: ${SIGNED}; box-shadow: inset 0 0 0 2px ${SIGNED_TINT}; }`), `a signed square steps back to a ${SIGNED_TINT} edge`);
  assert.ok(!/\.undo-sq\.is-signed \{ background-color: var\(--gold\)/.test(css), 'signed squares no longer share the gold');
});

test('the frame names: thirteen, one per order, America isn\'t a quitter kept as Whit wrote it', () => {
  const frames = forwardData.map((o) => o.frame);
  assert.equal(frames.length, 13);
  assert.equal(new Set(frames).size, 13, 'no two orders share a frame');
  assert.equal(forwardData.find((o) => o.id === 'allies-and-aid').frame, "America isn't a quitter");
  // The six the brief kept from the mockups, and no twin of "One law for everyone".
  for (const f of ['No pass to pollute', "Our troops aren't props", 'Born here means American', 'Rules for Wall Street too', 'No tax at the checkout', 'One law for everyone']) {
    assert.ok(frames.includes(f), `${f} is on a rectangle`);
  }
  for (const f of ['No one is above the law', 'A deal is a deal', 'America shows up for work', 'Medicine answers to doctors', 'Every kid gets a seat', 'Help arrives when disaster hits']) {
    assert.ok(!frames.includes(f), `${f} was redrafted`);
  }
});

test('the hero, the tree and the table copy follows the house rules and spells the count', () => {
  assert.equal(COPY.hero.headline(13, 275), 'Thirteen signatures undo 275 executive actions.');
  assert.equal(COPY.hero.headline(21, 1), '21 signatures undo 1 executive action.');
  assert.equal(COPY.hero.cta(13), 'Sign all thirteen');
  assert.equal(COPY.hero.count(3, 287), '3 of 287 signed');
  assert.ok(!('read' in COPY.hero), 'no how-to sentence under the headline');
  assert.equal(COPY.tree.count(81), '81 actions');
  assert.equal(COPY.tree.count(1), '1 action');
  assert.equal(
    COPY.tree.teach('Rejoins the treaties, councils, science panels and aid programs America quit.', 81, true),
    'One signature rejoins the treaties, councils, science panels and aid programs America quit. 81 actions, this one among them.',
  );
  assert.equal(COPY.tree.teach('Ends the pollution exemptions.', 35, false), 'One signature ends the pollution exemptions. 35 actions.');
  assert.equal(COPY.tree.more(77), 'and 77 more');
  assert.equal(COPY.tree.rect('No pass to pollute', 35, 2), 'No pass to pollute: 35 executive actions, 2 signed. Show the order.');
  assert.equal(COPY.table.shown(275), '275 shown');
  assert.equal(COPY.table.showAll(275), 'Show all 275');
  assert.deepEqual(Object.values(COPY.table.cols), ['Action', 'Order', 'Theme', 'Kind', 'Signed', 'Sign']);
  for (const [path, text] of [
    ['hero.headline(13, 275)', COPY.hero.headline(13, 275)],
    ['hero.cta(13)', COPY.hero.cta(13)],
    ['list.title', COPY.list.title],
    ['issues.who', COPY.issues.who],
  ]) assert.ok(!BANNED_IN_HEADINGS.test(text), `${path} says reverse, roll back or restore`);
});

test('no curated row is a twin of a Federal Register row (counted 2026-10-19: 19 twins inflated the hero to 287)', () => {
  const curatedRows = readJson('src/data/undo/curated.json').map((e) => e.row);
  // A curated row that names a Federal Register number as its own number is the same action as
  // the feed row that carries that number, and the page would count it twice.
  for (const r of curatedRows) {
    assert.ok(!/^(EO|Proclamation) \d{5}( and \d{5})*$/.test(r.number ?? ''), `${r.id} carries a feed number as its own: ${r.number}`);
  }
  const ids = curatedRows.map((r) => r.id);
  assert.equal(ids.length, new Set(ids).size, 'no curated id twice');
  // A feed republication (an R1- document) is the same order printed again, never a second row.
  assert.deepEqual(rowsFromFederalRegister({ results: [{ ...FIXTURE.results[0], document_number: 'R1-2025-02005' }] }, 'executive_order'), []);
});

test('the all page link and list copy follows the house rules', () => {
  assert.equal(COPY.all.link(275), 'Open all 275 executive actions');
  assert.equal(COPY.list.showMore(25, 262), 'Show 25 more of 262');
  assert.equal(COPY.list.showMore(12, 12), 'Show the last 12');
  for (const [path, text] of [
    ['all.title', COPY.all.title],
    ['table.caption', COPY.table.caption],
  ]) assert.ok(!BANNED_IN_HEADINGS.test(text), `${path} says reverse, roll back or restore`);
});
