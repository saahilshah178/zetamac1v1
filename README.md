# Zetamac 1v1

Zetamac-style arithmetic speed drill with party mode: create a party, share the code,
and race 2–4 friends in real time. You see everyone's score live (not their problems).
The host picks the settings, using the same options and defaults as arithmetic.zetamac.com.

## Layout
- `public/` static frontend (`index.html`, `js/app.js` screens, `js/game.js` engine, `js/net.js` API client)
- `api/party.js` Vercel serverless function (party state in Upstash Redis via REST)
- `lib/store.js` Redis REST store with in-memory fallback for local dev
- `scripts/dev-server.js` local dev server: `npm run dev`
