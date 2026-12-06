import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DURATIONS,
  DEFAULT_SETTINGS,
  normalizeSettings,
  createRng,
  createProblemGenerator,
} from '../public/js/game.js';

const OPS = ['add', 'sub', 'mul', 'div'];

function parse(text) {
  const m = /^(\d+) ([+–×÷]) (\d+)$/.exec(text);
  assert.ok(m, `unexpected problem text: ${JSON.stringify(text)}`);
  return { left: Number(m[1]), sym: m[2], right: Number(m[3]) };
}

test('normalizeSettings: empty input yields defaults', () => {
  assert.deepEqual(normalizeSettings(undefined), { ...DEFAULT_SETTINGS });
  assert.deepEqual(normalizeSettings({}), { ...DEFAULT_SETTINGS });
  assert.deepEqual(normalizeSettings(DEFAULT_SETTINGS), { ...DEFAULT_SETTINGS });
});

test('normalizeSettings: coerces strings to ints and booleans', () => {
  const s = normalizeSettings({
    add: 'true', sub: 'false', mul: 1, div: 0,
    add_left_min: '5', add_left_max: ' 50 ', add_right_min: '7.9', add_right_max: 'abc',
    duration: '60',
  });
  assert.equal(s.add, true);
  assert.equal(s.sub, false);
  assert.equal(s.mul, true);
  assert.equal(s.div, false);
  assert.equal(s.add_left_min, 5);
  assert.equal(s.add_left_max, 50);
  assert.equal(s.add_right_min, 7);
  assert.equal(s.add_right_max, DEFAULT_SETTINGS.add_right_max);
  assert.equal(s.duration, 60);
});

test('normalizeSettings: duration must be one of DURATIONS', () => {
  for (const d of DURATIONS) assert.equal(normalizeSettings({ duration: d }).duration, d);
  assert.equal(normalizeSettings({ duration: 45 }).duration, DEFAULT_SETTINGS.duration);
  assert.equal(normalizeSettings({ duration: 'x' }).duration, DEFAULT_SETTINGS.duration);
});

test('normalizeSettings: min <= max', () => {
  const s = normalizeSettings({ mul_left_min: 20, mul_left_max: 3, add_right_min: 9, add_right_max: 9 });
  assert.equal(s.mul_left_min, 3);
  assert.equal(s.mul_left_max, 20);
  assert.equal(s.add_right_min, 9);
  assert.equal(s.add_right_max, 9);
});

test('normalizeSettings: at least one op enabled', () => {
  const s = normalizeSettings({ add: false, sub: false, mul: false, div: false });
  assert.ok(OPS.some((op) => s[op]));
});

test('createRng: deterministic and in [0, 1)', () => {
  const a = createRng(42);
  const b = createRng(42);
  const c = createRng(43);
  const seqA = Array.from({ length: 1000 }, a);
  const seqB = Array.from({ length: 1000 }, b);
  const seqC = Array.from({ length: 1000 }, c);
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
  for (const x of seqA) assert.ok(x >= 0 && x < 1);
});

test('createProblemGenerator: same seed => same sequence', () => {
  const settings = normalizeSettings({});
  const g1 = createProblemGenerator(settings, 123456);
  const g2 = createProblemGenerator({ ...settings }, 123456);
  const g3 = createProblemGenerator(settings, 654321);
  const s1 = Array.from({ length: 500 }, () => g1.next());
  const s2 = Array.from({ length: 500 }, () => g2.next());
  const s3 = Array.from({ length: 500 }, () => g3.next());
  assert.deepEqual(s1, s2);
  assert.notDeepEqual(s1, s3);
});

test('createProblemGenerator: ranges respected and answers correct', () => {
  const settings = normalizeSettings({
    add_left_min: 10, add_left_max: 20, add_right_min: 30, add_right_max: 40,
    mul_left_min: 3, mul_left_max: 7, mul_right_min: 11, mul_right_max: 15,
  });
  const gen = createProblemGenerator(settings, 7);
  const seen = new Set();
  for (let i = 0; i < 4000; i++) {
    const { text, answer } = gen.next();
    const { left, sym, right } = parse(text);
    assert.ok(Number.isInteger(answer));
    seen.add(sym);
    switch (sym) {
      case '+':
        assert.ok(left >= 10 && left <= 20 && right >= 30 && right <= 40, text);
        assert.equal(answer, left + right);
        break;
      case '–': {
        // (first + second) – first = second
        const first = right;
        assert.ok(first >= 10 && first <= 20, text);
        assert.equal(answer, left - right);
        assert.ok(answer >= 30 && answer <= 40, text);
        break;
      }
      case '×':
        assert.ok(left >= 3 && left <= 7 && right >= 11 && right <= 15, text);
        assert.equal(answer, left * right);
        break;
      case '÷': {
        // (first * second) ÷ first = second
        const first = right;
        assert.ok(first >= 3 && first <= 7, text);
        assert.equal(left % first, 0);
        assert.equal(answer, left / first);
        assert.ok(answer >= 11 && answer <= 15, text);
        break;
      }
      default:
        assert.fail(`unknown op ${sym}`);
    }
  }
  assert.deepEqual([...seen].sort(), ['+', '×', '÷', '–'].sort());
});

test('createProblemGenerator: only enabled ops are used, endpoints reachable', () => {
  const gen = createProblemGenerator(
    normalizeSettings({ add: false, sub: true, mul: false, div: false, add_left_min: 2, add_left_max: 4 }),
    99,
  );
  const firsts = new Set();
  for (let i = 0; i < 500; i++) {
    const { text } = gen.next();
    const { sym, right } = parse(text);
    assert.equal(sym, '–');
    firsts.add(right);
  }
  assert.deepEqual([...firsts].sort(), [2, 3, 4]);
});

test('createProblemGenerator: division never divides by zero', () => {
  const gen = createProblemGenerator(
    normalizeSettings({ add: false, sub: false, mul: false, div: true, mul_left_min: 0, mul_left_max: 2 }),
    5,
  );
  for (let i = 0; i < 500; i++) {
    const { text, answer } = gen.next();
    const { left, sym, right } = parse(text);
    assert.equal(sym, '÷');
    assert.notEqual(right, 0);
    assert.equal(answer * right, left);
  }
});
