# Module contracts (shared between parallel workstreams)

All frontend code is plain ES modules in `public/js/`, no build step, no dependencies.

## public/js/game.js  (game engine + Zetamac UI)
```js
export const DURATIONS = [30, 60, 120, 300, 600];
export const DEFAULT_SETTINGS = {
  add: true, add_left_min: 2, add_left_max: 100, add_right_min: 2, add_right_max: 100,
  sub: true,
  mul: true, mul_left_min: 2, mul_left_max: 12, mul_right_min: 2, mul_right_max: 100,
  div: true,
  duration: 120,
};
export function normalizeSettings(raw): Settings   // coerce ints, fall back to defaults, ensure duration in DURATIONS, min<=max, >=1 op enabled
export function createRng(seed: number): () => number   // deterministic [0,1)
export function createProblemGenerator(settings, seed): { next(): { text: string, answer: number } }
   // same seed + settings => same problem sequence for every player (fairness)
   // Generation identical to Zetamac: add a+b; sub (a+b)-a; mul a*b; div (a*b)/a, a!=0; op chosen uniformly among enabled
   // pretty text uses ' + ', ' – ', ' × ', ' ÷ '
export function renderSettingsForm(container: HTMLElement, settings, { editable: boolean, onChange(settings) }): { setSettings(s), destroy() }
   // Zetamac's form markup/labels: checkbox + Range: (min to max) + (min to max), "Addition problems in reverse.", etc. Duration <select>. No Start button (caller adds it).
export function runGame(container: HTMLElement, { settings, seed, startAt /* local epoch ms when timer starts */, onScore(score), onEnd(finalScore) }): { destroy() }
   // Renders Zetamac game UI: "Seconds left: N" top-left, "Score: N" top-right, grey banner with "<problem> = [input]".
   // Before startAt shows a countdown in the banner (3, 2, 1). Answer auto-accepted when input.trim() === String(answer) (no Enter). On end: input disabled, banner shows "Score: N".
```

## public/js/net.js  (API client)
```js
export async function createParty(name): { code, playerId, token }
export async function joinParty(code, name): { code, playerId, token }
export async function updateSettings(session, settings)   // host only
export async function startRound(session)                  // host only; server sets seed, startAt = now+3500ms, endsAt = startAt + duration*1000
export async function reportScore(session, round, score)
export async function leaveParty(session)
export async function getState(code): PartyState
export function subscribe(code, onState(state), intervalMs = 400): () => void  // polling; state.clockOffset = serverNow - Date.now() estimate (use RTT/2)
// session = { code, playerId, token }
PartyState = {
  code, hostId, status: 'lobby' | 'playing', round: number, seed: number,
  startAt: number|null, endsAt: number|null,   // server epoch ms
  serverNow: number, settings: Settings,
  players: [{ id, name, score, isHost, connected }],  // score = score in current/last round
  clockOffset?: number,  // added client-side by subscribe()
}
```
Status flips back to 'lobby' implicitly: when serverNow > endsAt + 1500, server reports status 'lobby' (round results still visible as players[].score).

## api/party.js  (single Vercel Node function, `export default async function handler(req, res)`)
POST /api/party with JSON `{ action, ... }`, GET /api/party?code=XXXX for state.
Actions: create {name} | join {code,name} | settings {code,playerId,token,settings} | start {code,playerId,token} | score {code,playerId,token,round,score} | leave {code,playerId,token}
Party codes: 4 uppercase letters (no ambiguous chars). Max 8 players. TTL 2h. Redis keys prefixed `zm:`.
Errors: `{ error: string }` with 4xx status.
