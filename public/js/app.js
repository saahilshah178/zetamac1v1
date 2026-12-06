import { DEFAULT_SETTINGS, normalizeSettings, renderSettingsForm, runGame } from './game.js';
import * as net from './net.js';

const app = document.getElementById('app');
const SESSION_KEY = 'zm-session';
const NAME_KEY = 'zm-name';
const SOLO_SETTINGS_KEY = 'zm-solo-settings';

// ---------- tiny DOM helper ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// Two cleanup scopes: the current view, and the current party (subscription).
let viewCleanup = [];
let partyCleanup = [];
function runAll(list) {
  for (const fn of list.splice(0)) {
    try {
      fn();
    } catch (e) {
      console.error(e);
    }
  }
}
function setView(...nodes) {
  runAll(viewCleanup);
  app.replaceChildren(...nodes);
}
function leavePartyScope() {
  runAll(viewCleanup);
  runAll(partyCleanup);
}

function loadSession() {
  try {
    return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
  } catch {
    return null;
  }
}
function saveSession(s) {
  if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
  else sessionStorage.removeItem(SESSION_KEY);
}
function savedName() {
  return localStorage.getItem(NAME_KEY) || '';
}
function shareUrl(code) {
  return `${location.origin}/p/${code}`;
}
function errMsg(e) {
  return (e && e.message) || String(e);
}

// ---------- home ----------
function showHome({ code = '', error = '' } = {}) {
  leavePartyScope();
  if (location.pathname !== '/' && !code) history.replaceState(null, '', '/');

  const nameInput = h('input', {
    class: 'name',
    maxlength: 20,
    placeholder: 'Your name',
    value: savedName(),
  });
  const codeInput = h('input', { class: 'code', maxlength: 4, placeholder: 'ABCD', value: code });
  const errEl = h('p', { class: 'error' }, error);
  const createBtn = h('button', { type: 'button' }, 'Create party');
  const joinBtn = h('button', { type: 'button' }, 'Join');

  function getName() {
    const name = nameInput.value.trim().slice(0, 20);
    if (!name) {
      errEl.textContent = 'Enter a name first.';
      nameInput.focus();
      return null;
    }
    localStorage.setItem(NAME_KEY, name);
    return name;
  }
  function busy(on) {
    createBtn.disabled = joinBtn.disabled = on;
  }

  createBtn.addEventListener('click', async () => {
    const name = getName();
    if (!name) return;
    busy(true);
    errEl.textContent = '';
    try {
      const s = await net.createParty(name);
      enterParty({ ...s, name });
    } catch (e) {
      errEl.textContent = errMsg(e);
      busy(false);
    }
  });

  async function join() {
    const name = getName();
    if (!name) return;
    const c = codeInput.value.trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(c)) {
      errEl.textContent = 'Party codes are 4 letters.';
      codeInput.focus();
      return;
    }
    busy(true);
    errEl.textContent = '';
    try {
      const s = await net.joinParty(c, name);
      enterParty({ ...s, name });
    } catch (e) {
      errEl.textContent = errMsg(e);
      busy(false);
    }
  }
  joinBtn.addEventListener('click', join);
  codeInput.addEventListener('keydown', (e) => e.key === 'Enter' && join());
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') (codeInput.value.trim() ? join() : createBtn.click());
  });

  setView(
    h(
      'div',
      { class: 'panel' },
      h('h1', {}, 'Zetamac 1v1'),
      h(
        'p',
        {},
        'The Arithmetic Game, head to head. Create a party, send your friends the code, and race 1v1 or with up to 8 players. You only see their scores, live, not their problems.',
      ),
      h('div', { class: 'row' }, h('label', {}, 'Name:'), nameInput),
      h('div', { class: 'row' }, h('label', {}, ''), createBtn),
      h('div', { class: 'row' }, h('label', {}, 'Party code:'), codeInput, joinBtn),
      errEl,
      h(
        'p',
        { class: 'footer muted' },
        'Just warming up? ',
        h('a', { href: '#', onclick: (e) => (e.preventDefault(), showSoloSettings()) }, 'Practice solo'),
        '.',
      ),
    ),
  );
  (code ? nameInput.value ? codeInput : nameInput : nameInput).focus();
}

// ---------- solo practice ----------
function loadSoloSettings() {
  try {
    return normalizeSettings(JSON.parse(localStorage.getItem(SOLO_SETTINGS_KEY)) || DEFAULT_SETTINGS);
  } catch {
    return normalizeSettings(DEFAULT_SETTINGS);
  }
}

function showSoloSettings() {
  leavePartyScope();
  let settings = loadSoloSettings();
  const formHost = h('div');
  const startBtn = h('button', { type: 'button', class: 'right' }, 'Start');
  const panel = h(
    'div',
    { class: 'panel clearfix' },
    h('h1', {}, 'Practice'),
    formHost,
    startBtn,
    h('p', { class: 'muted' }, h('a', { href: '#', onclick: (e) => (e.preventDefault(), showHome()) }, '← Back')),
  );
  setView(panel);
  const form = renderSettingsForm(formHost, settings, {
    editable: true,
    onChange(s) {
      settings = s;
      localStorage.setItem(SOLO_SETTINGS_KEY, JSON.stringify(s));
    },
  });
  viewCleanup.push(() => form.destroy());
  startBtn.addEventListener('click', () => showSoloGame(settings));
}

function showSoloGame(settings) {
  const gameEl = h('div');
  const footer = h('div', { class: 'game-footer' });
  setView(h('div', { class: 'game-wrap' }, gameEl, footer));
  const game = runGame(gameEl, {
    settings,
    seed: (Math.random() * 2 ** 32) >>> 0,
    startAt: Date.now(),
    onScore() {},
    onEnd() {
      footer.replaceChildren(
        h('a', { href: '#', onclick: (e) => (e.preventDefault(), showSoloGame(settings)) }, 'Try again'),
        ' or ',
        h('a', { href: '#', onclick: (e) => (e.preventDefault(), showSoloSettings()) }, 'change settings'),
        '.',
      );
    },
  });
  viewCleanup.push(() => game.destroy());
}

// ---------- party ----------
function enterParty(session) {
  leavePartyScope();
  saveSession(session);
  history.replaceState(null, '', `/p/${session.code}`);

  const me = session.playerId;
  let view = null; // 'lobby' | 'game' | 'spectate'
  let viewRound = null;
  let viewApi = null;
  let firstState = true;

  setView(h('div', { class: 'panel' }, h('p', {}, `Connecting to party ${session.code}…`)));

  const unsubscribe = net.subscribe(
    session.code,
    (state) => {
      if (state.error) {
        saveSession(null);
        showHome({ error: state.error === 'Party not found' ? 'That party has ended.' : state.error });
        return;
      }
      if (!state.players.some((p) => p.id === me)) {
        saveSession(null);
        showHome({ error: 'You are no longer in that party.' });
        return;
      }
      const playing = state.status === 'playing';
      if (playing) {
        if (view === 'lobby' || view === null || viewRound !== state.round) {
          // Late arrival (joined or reloaded mid-round): watch instead of play.
          const late = firstState && state.serverNow > state.startAt + 1000;
          viewApi = late ? showSpectate(session, state) : showPartyGame(session, state);
          view = late ? 'spectate' : 'game';
          viewRound = state.round;
        }
      } else if (view !== 'lobby') {
        viewApi = showLobby(session, state);
        view = 'lobby';
        viewRound = state.round;
      }
      firstState = false;
      viewApi?.update(state);
    },
    400,
    me,
  );
  partyCleanup.push(unsubscribe);
}

async function leave(session) {
  leavePartyScope();
  saveSession(null);
  try {
    await net.leaveParty(session);
  } catch {
    /* ignore */
  }
  showHome();
}

function playerTag(p, me) {
  return [
    p.id === me ? h('span', { class: 'tag' }, 'you') : null,
    p.isHost ? h('span', { class: 'tag' }, 'host') : null,
    !p.connected ? h('span', { class: 'tag' }, 'away') : null,
  ];
}

function resultsTable(state, me) {
  const ranked = [...state.players].sort((a, b) => b.score - a.score);
  const top = ranked[0]?.score ?? 0;
  const winners = ranked.filter((p) => p.score === top);
  let headline;
  if (ranked.length < 2) headline = `You scored ${top}.`;
  else if (winners.length > 1) headline = `Tie at ${top}: ${winners.map((p) => p.name).join(' & ')}`;
  else headline = `🏆 ${winners[0].id === me ? 'You win' : `${winners[0].name} wins`} with ${top}!`;

  let rank = 0;
  let prev = null;
  const rows = ranked.map((p, i) => {
    if (p.score !== prev) rank = i + 1;
    prev = p.score;
    return h(
      'tr',
      { class: p.id === me ? 'me' : '' },
      h('td', {}, rank),
      h('td', {}, p.name, ...playerTag(p, me)),
      h('td', { class: 'num' }, p.score),
    );
  });
  return h(
    'div',
    {},
    h('h2', {}, `Round ${state.round} results`),
    h('p', {}, headline),
    h(
      'table',
      { class: 'results' },
      h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Player'), h('th', { class: 'num' }, 'Score'))),
      h('tbody', {}, rows),
    ),
  );
}

function showLobby(session, initial) {
  const me = session.playerId;
  const codeEl = h('div', { class: 'party-code' }, session.code);
  const linkInput = h('input', { readonly: true, value: shareUrl(session.code), style: 'width: 230px' });
  const copyBtn = h('button', { type: 'button' }, 'Copy link');
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(linkInput.value);
    } catch {
      linkInput.select();
      document.execCommand('copy');
    }
    copyBtn.textContent = 'Copied!';
    setTimeout(() => (copyBtn.textContent = 'Copy link'), 1500);
  });

  const resultsEl = h('div');
  const playersEl = h('ul', { class: 'players' });
  const playersHead = h('h2', {});
  const settingsHead = h('h2', {});
  const formHost = h('div', { class: 'settings-box' });
  const actionEl = h('div', { class: 'clearfix', style: 'margin-top: 12px' });
  const errEl = h('p', { class: 'error' });

  setView(
    h(
      'div',
      { class: 'panel' },
      h('h1', {}, 'Zetamac 1v1'),
      h('div', { class: 'row' }, h('span', {}, 'Party code:'), codeEl),
      h('div', { class: 'row' }, linkInput, copyBtn),
      resultsEl,
      playersHead,
      playersEl,
      settingsHead,
      formHost,
      actionEl,
      errEl,
      h(
        'p',
        { class: 'footer muted' },
        h('a', { href: '#', onclick: (e) => (e.preventDefault(), leave(session)) }, 'Leave party'),
      ),
    ),
  );

  let isHost = null;
  let form = null;
  let settings = initial.settings;
  let lastServerSettings = '';
  let pushTimer = null;
  let pushing = Promise.resolve();
  let resultsRound = -1;
  let lastPlayersKey = '';

  function pushSettings() {
    clearTimeout(pushTimer);
    pushTimer = null;
    const s = settings;
    pushing = pushing
      .then(() => net.updateSettings(session, s))
      .then(() => (errEl.textContent = ''))
      .catch((e) => (errEl.textContent = errMsg(e)));
    return pushing;
  }

  function buildForm(state) {
    form?.destroy();
    formHost.replaceChildren();
    settings = state.settings;
    lastServerSettings = JSON.stringify(state.settings);
    form = renderSettingsForm(formHost, settings, {
      editable: isHost,
      onChange(s) {
        settings = s;
        clearTimeout(pushTimer);
        pushTimer = setTimeout(pushSettings, 250);
      },
    });
    settingsHead.textContent = isHost ? 'Settings (you pick)' : 'Settings (host picks)';

    if (isHost) {
      const startBtn = h('button', { type: 'button', class: 'right' }, 'Start');
      startBtn.addEventListener('click', async () => {
        startBtn.disabled = true;
        errEl.textContent = '';
        try {
          if (pushTimer) await pushSettings();
          else await pushing;
          await net.startRound(session);
        } catch (e) {
          errEl.textContent = errMsg(e);
          startBtn.disabled = false;
        }
      });
      actionEl.replaceChildren(
        h('span', { class: 'muted' }, 'Everyone starts together when you hit Start.'),
        startBtn,
      );
    } else {
      actionEl.replaceChildren(h('span', { class: 'muted' }, 'Waiting for the host to start…'));
    }
  }

  viewCleanup.push(() => {
    form?.destroy();
    if (pushTimer) pushSettings();
  });

  return {
    update(state) {
      const amHost = state.hostId === me;
      if (amHost !== isHost) {
        isHost = amHost;
        buildForm(state);
      } else if (!isHost) {
        const key = JSON.stringify(state.settings);
        if (key !== lastServerSettings) {
          lastServerSettings = key;
          settings = state.settings;
          form.setSettings(state.settings);
        }
      }

      if (state.round > 0 && state.round !== resultsRound) {
        resultsRound = state.round;
        resultsEl.replaceChildren(resultsTable(state, me));
      }

      const playersKey = JSON.stringify(state.players.map((p) => [p.id, p.name, p.isHost, p.connected]));
      if (playersKey !== lastPlayersKey) {
        lastPlayersKey = playersKey;
        playersHead.textContent = `Players (${state.players.length})`;
        playersEl.replaceChildren(
          ...state.players.map((p) =>
            h(
              'li',
              { class: [p.id === me ? 'me' : '', p.connected ? '' : 'away'].join(' ') },
              h('span', {}, p.name, ...playerTag(p, me)),
            ),
          ),
        );
        if (state.round > 0) resultsEl.replaceChildren(resultsTable(state, me));
      }
    },
  };
}

function createScoreboard(me) {
  const rowsEl = h('div');
  const el = h('div', { class: 'scoreboard' }, h('h3', {}, 'Live scores'), rowsEl);
  const rowMap = new Map();
  return {
    el,
    render(players, myScore) {
      const list = players.map((p) => ({
        ...p,
        score: p.id === me && myScore != null ? Math.max(myScore, p.score) : p.score,
      }));
      list.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
      const top = Math.max(1, ...list.map((p) => p.score));
      const seen = new Set();
      let rank = 0;
      let prev = null;
      list.forEach((p, i) => {
        if (p.score !== prev) rank = i + 1;
        prev = p.score;
        seen.add(p.id);
        let row = rowMap.get(p.id);
        if (!row) {
          const bar = h('span');
          row = {
            el: h(
              'div',
              { class: `sb-row${p.id === me ? ' me' : ''}` },
              h('span', { class: 'rank' }),
              h('span', { class: 'who' }),
              h('div', { class: 'bar' }, bar),
              h('span', { class: 'pts' }),
            ),
          };
          row.bar = bar;
          rowMap.set(p.id, row);
        }
        const [rankEl, whoEl, , ptsEl] = row.el.children;
        rankEl.textContent = rank;
        whoEl.textContent = p.id === me ? `${p.name} (you)` : p.connected ? p.name : `${p.name} (away)`;
        row.bar.style.width = `${(p.score / top) * 100}%`;
        ptsEl.textContent = p.score;
        rowsEl.append(row.el); // re-appending keeps rows in sorted order
      });
      for (const [id, row] of rowMap) {
        if (!seen.has(id)) {
          row.el.remove();
          rowMap.delete(id);
        }
      }
    },
  };
}

function showPartyGame(session, state) {
  const me = session.playerId;
  const round = state.round;
  const gameEl = h('div');
  const board = createScoreboard(me);
  const footer = h(
    'div',
    { class: 'game-footer muted' },
    h('a', { href: '#', onclick: (e) => (e.preventDefault(), confirm('Leave the party?') && leave(session)) }, 'Leave party'),
  );
  setView(h('div', { class: 'game-wrap' }, gameEl, board.el, footer));

  let myScore = 0;
  let players = state.players;

  // Send scores without overlapping requests; always deliver the latest value.
  let sending = false;
  let pending = null;
  async function report(score) {
    pending = score;
    if (sending) return;
    sending = true;
    while (pending != null) {
      const v = pending;
      pending = null;
      try {
        await net.reportScore(session, round, v);
      } catch {
        /* next poll / next answer retries */
      }
    }
    sending = false;
  }

  const offset = state.clockOffset || 0; // serverNow - localNow
  const game = runGame(gameEl, {
    settings: state.settings,
    seed: state.seed,
    startAt: state.startAt - offset,
    onScore(score) {
      myScore = score;
      board.render(players, myScore);
      report(score);
    },
    onEnd(score) {
      myScore = score;
      report(score);
      footer.prepend(h('span', {}, 'Time! Waiting for final scores… '));
    },
  });
  viewCleanup.push(() => game.destroy());
  board.render(players, myScore);

  return {
    update(s) {
      players = s.players;
      board.render(players, myScore);
    },
  };
}

function showSpectate(session, state) {
  const me = session.playerId;
  const board = createScoreboard(me);
  const timerEl = h('p', { class: 'muted' });
  setView(
    h(
      'div',
      { class: 'game-wrap' },
      h(
        'div',
        { class: 'panel' },
        h('h1', {}, `Round ${state.round} in progress`),
        h('p', {}, "You'll be in the next round. Watching the live scores:"),
        timerEl,
        h('a', { href: '#', onclick: (e) => (e.preventDefault(), leave(session)) }, 'Leave party'),
      ),
      board.el,
    ),
  );
  let endsAtLocal = state.endsAt - (state.clockOffset || 0);
  const tick = () => {
    const left = Math.max(0, Math.ceil((endsAtLocal - Date.now()) / 1000));
    timerEl.textContent = `Seconds left: ${left}`;
  };
  tick();
  const iv = setInterval(tick, 250);
  viewCleanup.push(() => clearInterval(iv));
  return {
    update(s) {
      endsAtLocal = s.endsAt - (s.clockOffset || 0);
      board.render(s.players, null);
    },
  };
}

// ---------- boot ----------
function boot() {
  const m = location.pathname.match(/^\/p\/([A-Za-z]{4})\/?$/);
  const code = m ? m[1].toUpperCase() : '';
  const session = loadSession();
  if (session && (!code || session.code === code)) {
    enterParty(session);
  } else {
    showHome({ code });
  }
}

boot();
