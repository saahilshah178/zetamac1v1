// Zetamac-style arithmetic game engine and UI.
// Plain ES module: no dependencies, no build step. Pure functions (settings,
// RNG, problem generation) are safe to import in Node; DOM functions are only
// touched when called.

export const DURATIONS = [30, 60, 120, 300, 600];

export const DEFAULT_SETTINGS = Object.freeze({
  add: true, add_left_min: 2, add_left_max: 100, add_right_min: 2, add_right_max: 100,
  sub: true,
  mul: true, mul_left_min: 2, mul_left_max: 12, mul_right_min: 2, mul_right_max: 100,
  div: true,
  duration: 120,
});

const OPS = ['add', 'sub', 'mul', 'div'];
const RANGE_PAIRS = [
  ['add_left_min', 'add_left_max'],
  ['add_right_min', 'add_right_max'],
  ['mul_left_min', 'mul_left_max'],
  ['mul_right_min', 'mul_right_max'],
];
const NUM_MIN = 0;
const NUM_MAX = 99999;

function toBool(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1' || v === 'on' || v === 'yes') return true;
    if (v === 'false' || v === '0' || v === 'off' || v === 'no' || v === '') return false;
    return fallback;
  }
  return Boolean(value);
}

function toInt(value, fallback) {
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value.trim());
  else return fallback;
  if (!Number.isFinite(n)) return fallback;
  n = Math.trunc(n);
  return Math.min(NUM_MAX, Math.max(NUM_MIN, n));
}

/**
 * Coerce arbitrary input into a valid Settings object.
 * - numeric fields become integers in [0, 99999], falling back to defaults
 * - each range has min <= max (swapped if reversed)
 * - duration is one of DURATIONS (default otherwise)
 * - at least one operation is enabled (all four if none, matching the server)
 */
export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const s = {};
  for (const op of OPS) s[op] = toBool(src[op], DEFAULT_SETTINGS[op]);
  for (const [lo, hi] of RANGE_PAIRS) {
    let a = toInt(src[lo], DEFAULT_SETTINGS[lo]);
    let b = toInt(src[hi], DEFAULT_SETTINGS[hi]);
    if (a > b) [a, b] = [b, a];
    s[lo] = a;
    s[hi] = b;
  }
  const d = toInt(src.duration, DEFAULT_SETTINGS.duration);
  s.duration = DURATIONS.includes(d) ? d : DEFAULT_SETTINGS.duration;

  // Division needs a nonzero divisor; with a left range of exactly [0, 0] it
  // can never produce a problem.
  if (s.div && s.mul_left_max === 0) s.div = false;
  if (!OPS.some((op) => s[op])) for (const op of OPS) s[op] = true;

  // Return keys in the canonical DEFAULT_SETTINGS order.
  const out = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) out[key] = s[key];
  return out;
}

/** Deterministic PRNG (mulberry32) returning floats in [0, 1). */
export function createRng(seed) {
  let state = (Math.floor(Number(seed)) || 0) >>> 0;
  return function rng() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Problem generator matching Zetamac's rules. Same settings + seed produce the
 * same sequence of problems.
 */
export function createProblemGenerator(settings, seed) {
  const s = normalizeSettings(settings);
  const rng = createRng(seed);
  const ops = OPS.filter((op) => s[op]);
  const randInt = (min, max) => min + Math.floor(rng() * (max - min + 1));

  const makers = {
    add() {
      const a = randInt(s.add_left_min, s.add_left_max);
      const b = randInt(s.add_right_min, s.add_right_max);
      return { text: `${a} + ${b}`, answer: a + b };
    },
    sub() {
      const first = randInt(s.add_left_min, s.add_left_max);
      const second = randInt(s.add_right_min, s.add_right_max);
      return { text: `${first + second} – ${first}`, answer: second };
    },
    mul() {
      const a = randInt(s.mul_left_min, s.mul_left_max);
      const b = randInt(s.mul_right_min, s.mul_right_max);
      return { text: `${a} × ${b}`, answer: a * b };
    },
    div() {
      for (;;) {
        const first = randInt(s.mul_left_min, s.mul_left_max);
        const second = randInt(s.mul_right_min, s.mul_right_max);
        if (first !== 0) return { text: `${first * second} ÷ ${first}`, answer: second };
      }
    },
  };

  return {
    next() {
      const op = ops[Math.floor(rng() * ops.length)];
      return makers[op]();
    },
  };
}

// ---------------------------------------------------------------------------
// DOM / styling

const STYLE_ID = 'zm-style';
const STYLE_CSS = `
.zm-settings, .zm-game {
  font: 14px 'Helvetica Neue', Arial, Helvetica, sans-serif;
  color: #000;
}
.zm-settings dl { margin: 0; }
.zm-settings dt { margin: 0; }
.zm-settings dd { margin: 0 0 10px 25px; }
.zm-settings input[type=text] {
  width: 34px;
  text-align: right;
  font: inherit;
}
.zm-settings select { font: inherit; }
.zm-settings .zm-duration { margin-top: 10px; }
.zm-game {
  position: relative;
  display: flow-root;
  min-height: 300px;
}
.zm-game .zm-left,
.zm-game .zm-right {
  position: absolute;
  top: 20px;
  font-size: 18px;
}
.zm-game .zm-left { left: 20px; }
.zm-game .zm-right { right: 20px; }
.zm-game .zm-banner {
  background: #dddddd;
  text-align: center;
  font-size: 36px;
  line-height: 54px;
  margin-top: 120px;
}
.zm-game .zm-answer {
  font: inherit;
  font-size: 36px;
  width: 180px;
}
`;

function injectStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = STYLE_CSS;
  document.head.appendChild(style);
}

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v);
    }
  }
  for (const child of children) {
    node.append(child);
  }
  return node;
}

/**
 * Render Zetamac's settings form. No Start button (caller adds one).
 * Returns { setSettings(s), destroy() }.
 */
export function renderSettingsForm(container, settings, { editable = true, onChange } = {}) {
  injectStyle();
  let current = normalizeSettings(settings);

  const checkboxes = {};
  const numbers = {};

  const checkbox = (op, label) => {
    const input = el('input', { type: 'checkbox', name: op });
    checkboxes[op] = input;
    return el('dt', null, el('label', null, input, ` ${label}`));
  };
  const num = (key) => {
    const input = el('input', { type: 'text', name: key, size: '3', autocomplete: 'off' });
    numbers[key] = input;
    return input;
  };
  const range = (prefix, sym) =>
    el('dd', null,
      'Range: (', num(`${prefix}_left_min`), ' to ', num(`${prefix}_left_max`), `) ${sym} (`,
      num(`${prefix}_right_min`), ' to ', num(`${prefix}_right_max`), ')');

  const select = el('select', { name: 'duration' });
  for (const d of DURATIONS) select.append(el('option', { value: String(d), text: `${d} seconds` }));

  const root = el('div', { className: 'zm-settings' },
    el('dl', null,
      checkbox('add', 'Addition'), range('add', '+'),
      checkbox('sub', 'Subtraction'), el('dd', { text: 'Addition problems in reverse.' }),
      checkbox('mul', 'Multiplication'), range('mul', '×'),
      checkbox('div', 'Division'), el('dd', { text: 'Multiplication problems in reverse.' }),
    ),
    el('div', { className: 'zm-duration' }, 'Duration: ', select),
  );

  const fill = () => {
    for (const op of OPS) checkboxes[op].checked = current[op];
    for (const key of Object.keys(numbers)) numbers[key].value = String(current[key]);
    select.value = String(current.duration);
  };

  const setEditable = (on) => {
    for (const input of root.querySelectorAll('input, select')) input.disabled = !on;
  };

  const read = () => {
    const raw = { duration: select.value };
    for (const op of OPS) raw[op] = checkboxes[op].checked;
    for (const key of Object.keys(numbers)) raw[key] = numbers[key].value;
    return normalizeSettings(raw);
  };

  const handler = () => {
    if (!editable) return;
    current = read();
    if (typeof onChange === 'function') onChange(current);
  };

  fill();
  setEditable(editable);
  root.addEventListener('input', handler);
  root.addEventListener('change', handler);
  container.replaceChildren(root);

  return {
    setSettings(s) {
      current = normalizeSettings(s);
      fill();
    },
    destroy() {
      root.removeEventListener('input', handler);
      root.removeEventListener('change', handler);
      root.remove();
    },
  };
}

/**
 * Run one Zetamac round in `container`. The timer is driven by Date.now()
 * against `startAt` (local epoch ms) so every player ends together.
 * Returns { destroy() }.
 */
export function runGame(container, { settings, seed, startAt, onScore, onEnd } = {}) {
  injectStyle();
  const s = normalizeSettings(settings);
  const gen = createProblemGenerator(s, seed);
  const start = Number.isFinite(Number(startAt)) ? Number(startAt) : Date.now();
  const endAt = start + s.duration * 1000;

  const secondsEl = el('span', { text: String(s.duration) });
  const scoreEl = el('span', { text: '0' });
  const problemEl = el('span', { className: 'zm-problem' });
  const answerEl = el('input', {
    className: 'zm-answer', type: 'text', autocomplete: 'off',
    autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', inputmode: 'numeric',
  });
  answerEl.disabled = true;
  const bannerEl = el('div', { className: 'zm-banner' });

  const root = el('div', { className: 'zm-game' },
    el('div', { className: 'zm-left' }, 'Seconds left: ', secondsEl),
    el('div', { className: 'zm-right' }, 'Score: ', scoreEl),
    bannerEl,
  );
  container.replaceChildren(root);

  let phase = 'waiting'; // waiting -> playing -> ended
  let score = 0;
  let problem = null;
  let lastCountdown = null;
  let timer = null;

  const showProblemRow = () => {
    bannerEl.replaceChildren(problemEl, ' = ', answerEl);
  };

  const nextProblem = () => {
    problem = gen.next();
    problemEl.textContent = problem.text;
    answerEl.value = '';
  };

  const onInput = () => {
    if (phase !== 'playing' || !problem) return;
    if (answerEl.value.trim() === String(problem.answer)) {
      score += 1;
      scoreEl.textContent = String(score);
      if (typeof onScore === 'function') onScore(score);
      nextProblem();
    }
  };
  answerEl.addEventListener('input', onInput);

  const finish = () => {
    phase = 'ended';
    if (timer !== null) clearInterval(timer);
    timer = null;
    secondsEl.textContent = '0';
    answerEl.disabled = true;
    answerEl.blur();
    bannerEl.replaceChildren(`Score: ${score}`);
    if (typeof onEnd === 'function') onEnd(score);
  };

  const tick = () => {
    if (phase === 'ended') return;
    const now = Date.now();
    if (now < start) {
      const n = Math.ceil((start - now) / 1000);
      if (n !== lastCountdown) {
        lastCountdown = n;
        bannerEl.replaceChildren(`Starting in ${n}…`);
      }
      secondsEl.textContent = String(s.duration);
      return;
    }
    if (now >= endAt) {
      if (phase === 'waiting') {
        // Joined after the round ended: nothing to play.
        showProblemRow();
      }
      finish();
      return;
    }
    if (phase === 'waiting') {
      phase = 'playing';
      showProblemRow();
      nextProblem();
      answerEl.disabled = false;
      answerEl.focus();
    }
    const left = s.duration - Math.floor((now - start) / 1000);
    secondsEl.textContent = String(Math.max(0, left));
  };

  tick();
  if (phase !== 'ended') timer = setInterval(tick, 100);

  return {
    destroy() {
      if (timer !== null) clearInterval(timer);
      timer = null;
      phase = 'ended';
      answerEl.removeEventListener('input', onInput);
      root.remove();
    },
  };
}
