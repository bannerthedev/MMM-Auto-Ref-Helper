# Railway setup — cloud bot + local PC agent

`index.js` is the cloud bot. It runs on Railway, receives `/autoref`, and stores the latest command behind an authenticated endpoint.

`agent.js` is the local PC agent. It runs on the Windows PC with Gorilla Tag, polls Railway, launches Gorilla Tag through Steam when a JOIN needs the game opened, serves the AutoRef plugin on `127.0.0.1:38471`, and re-stamps startup JOIN commands.

## 1. Deploy the cloud bot to Railway

Use this folder (`MMM Auto Ref Helper`) as the Railway service root. Railway runs `npm start` automatically.

Set these Railway variables:

- `DISCORD_TOKEN` — the Discord bot token.
- `GUILD_ID` — the Discord server ID for instant `/autoref` registration (optional, but recommended).
- `AGENT_TOKEN` — a long random secret shared with the PC agent.
- `DISCORD_CLIENT_ID` — OAuth2 client ID (`1578572263429505185` for MMM Auto Ref Helper).
- `DISCORD_CLIENT_SECRET` — optional. Website sign-in uses OAuth2 PKCE, so no client secret is required; set it only if you want the older secret-based fallback.
- `DISCORD_REDIRECT_URI` — default website redirect (`https://monkeleague.netlify.app/`).
- `ALLOWED_ORIGINS` — comma-separated site origins allowed to call the API directly (`https://monkeleague.netlify.app,http://localhost:4173`).

## Website API

The same Railway service also serves the MMM League website API:

- `GET /health` — bot + league health check
- `GET /public/season`, `/public/teams`, `/public/standings`, `/public/bracket`, `/public/champions`, `/public/league`
- `GET /public/player-stats` — verified player stats (no Discord IDs in the public feed)
- `POST /auth/discord`, `POST /auth/verify`, `GET /player/me` — Discord sign-in with bot DM verification
- `GET /privacy` — privacy policy
- `GET /admin/player-stats`, `PUT /admin/player-stats`, `DELETE /admin/player-stats/:discordId` — staff stats sync, authenticated with `x-api-key` (or `Authorization: Bearer`) matching `BOT_API_KEY` or `AGENT_TOKEN`
- `POST /autoref/player-stats` — Auto Ref agent sync endpoint, authenticated with `Authorization: Bearer <AGENT_TOKEN>`

League data comes from `data/league.json` (Season X, 28 teams, standings, bracket, champions, plus the retired team list used to derive retired captains' team history). The Discord bot reads the same file for `/autoref league` and the season rules line in `/autoref code`.

### Player stats sync

Player records live in `data/player-stats.json` (override with `PLAYER_STATS_FILE`). The seeded record for `banner1234` includes the retired **Freaks (FRKS)** team with **Captain** status.

Supported record fields: `discordId`, `name`, `username`, `currentTeam`, `teamHistory` (strings or objects with `name`, `tag`, `role`, `captain`, `retired`), `season`, `rank`, `wins`, `losses`, `averageRunSeconds`, `totalTags`, `longestRunSeconds`, `timeCaps`, `seedingPosition`, `bracketPosition`.

Team names and tags in `teamHistory` are canonicalized against `data/league.json` (so `"FRKS"` resolves to **Freaks · FRKS · Retired**), and any retired team in `data/league.json` whose `captain` matches the player's username is attached automatically with **Captain · Retired** status.

Example sync:

```powershell
$headers = @{ 'Content-Type' = 'application/json'; 'x-api-key' = $env:AGENT_TOKEN }
$body = @{
  player = @{
    discordId = '1101643714033623120'
    totalTags = 12
    longestRunSeconds = 125
    timeCaps = 3
    wins = 4
    losses = 2
  }
} | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Put -Uri 'https://mmm-auto-ref-helper-production.up.railway.app/admin/player-stats' -Headers $headers -Body $body
```

On Railway's ephemeral filesystem, attach a persistent volume and set `PLAYER_STATS_FILE` to a file on that volume so live updates survive redeploys. `data/player-stats.json` in the repo is loaded as the baseline seed.

Generate an agent token:

```powershell
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

Do not set `PORT`; Railway supplies it and the bot binds `0.0.0.0:$PORT`.

Railway can healthcheck `GET /`. Approve the generated public domain and use it as `RAILWAY_URL` on the PC.

## 2. Run the agent on the gaming PC

Copy this folder to the PC, or at least:

- `agent.js`
- `game-control.js`
- `command-state.js`
- `package.json`
- `package-lock.json`

Run `npm ci` once in the folder. Create `.env` on the PC with:

```dotenv
RAILWAY_URL=https://your-service.up.railway.app
AGENT_TOKEN=the-same-token-as-railway
LOCAL_PORT=38471
```

Start it:

```powershell
node agent.js
```

Keep `agent.js` running. It serves the BepInEx plugin at `http://127.0.0.1:38471/command`; the plugin already points there.

Do **not** run `index.js` on the PC while the Railway bot is online — two Discord gateways with the same token fight each other.

## Flow

1. Admin runs `/autoref code ...` in Discord.
2. Railway bot stores the `JOIN` command.
3. PC agent polls Railway every second.
4. If Gorilla Tag is closed, the agent launches `steam://rungameid/1533390`.
5. The plugin polls the local agent; the agent re-stamps the JOIN for the fresh game startup.
6. AutoRef queues the JOIN, retries until the game is ready, and enters the room code.
