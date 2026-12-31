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
- `DISCORD_REDIRECT_URI` — default website redirect (`https://mmmleague.org/`).
- `PLAYER_SESSIONS_FILE` — optional path for saved player sign-ins (defaults to `player-sessions.json` beside `PLAYER_STATS_FILE`).
- `SESSION_SECRET` — optional secret used to sign persistent player session tokens (falls back to the existing Discord/bot secrets).
- `ALLOWED_ORIGINS` — comma-separated site origins allowed to call the API directly, or `*` to allow any origin (`https://mmmleague.org,https://www.mmmleague.org,http://localhost:4173`, or `*`). Auth uses bearer tokens instead of cookies, so reflecting any origin is safe; the API reflects the caller's `Origin` for CORS.

## Roster, bans and the match result webhook

- `CHEAT_WEBHOOK_URL` - optional Discord webhook URL for automatic cheating evidence clips (server-side only; never returned by the API or health check). When set, AutoRef posts the clip with the exact message `@admin Do you guys think this is cheating?`.
- `MATCH_WEBHOOK_URL` - optional Discord webhook URL for completed match results. Can also be set in Discord with `/autoref webhook url:<url>`.
- `BRACKET_POINTS_CHANNEL_ID` - optional Discord channel ID where the bot auto-posts the bracket-points group tables after each completed match. If unset, the tables are posted through the match result webhook (same channel as the match result).
- `SCRIM_CHANNEL_ID` - optional channel ID for the new-room notice; defaults to the guild's `#scrims` channel.
- `AUTOREF_BANS_FILE` / `AUTOREF_SETTINGS_FILE` - optional paths for `data/autoref-bans.json` and `data/autoref-settings.json`.

Bans are managed with `/autoref ban`, `/autoref unban` and `/autoref bans`. A team name that matches a live Discord role is accepted as a real team by `/autoref code` even if it is not in `data/league.json` yet (the active-team warning only appears when neither matches). The AutoRef plugin reads the two teams' Discord role rosters plus the ban list through the agent; a banned or off-roster player is warned, then AutoRef creates a new `MMM...` room code and the helper DMs the matched players (never the removed player) and posts the new code in the scrim channel. Match types are selected on `/autoref code` (`Seeding` default or `Bracket`) and completed matches post:

```
**Bracket Match**
**Team 1 vs Team 2**
5-0
||FATE wins!||
```

On Railway's ephemeral filesystem, bans/settings set with Discord commands last until redeploy unless you attach a persistent volume and point `AUTOREF_BANS_FILE`/`AUTOREF_SETTINGS_FILE` at it (or use the env variables).

## Website API

The same Railway service also serves the MMM League website API:

- `GET /health` — bot + league health check (includes `discordOnline`, `botOnline`, and `discordTag`, e.g. `MMM Auto Ref Helper#9997`)
- `GET /public/season`, `/public/teams`, `/public/standings`, `/public/bracket`, `/public/champions`, `/public/league`
- `GET /public/player-stats` — verified player stats (no Discord IDs in the public feed)
- `POST /auth/discord`, `GET /player/me`, `POST /auth/logout` — Discord OAuth sign-in; the session token is issued directly (no DM verification code). Sessions never expire: the token is kept in the browser's `localStorage` (plus a cached profile so the portal still shows the signed-in player while the helper is briefly unreachable) and saved server-side to `PLAYER_SESSIONS_FILE` (defaults to `player-sessions.json` next to `PLAYER_STATS_FILE`, i.e. `/data/player-sessions.json` on Railway). Tokens are also HMAC-signed with `SESSION_SECRET` (falling back to `DISCORD_CLIENT_SECRET`, `DISCORD_TOKEN`, `BOT_API_KEY` or `AGENT_TOKEN`), so a player stays signed in across browser restarts, helper restarts/redeploys and even if the session file is lost. Only the explicit **Log out** button revokes a token.
- `GET /privacy` — privacy policy
- `GET /admin/player-stats`, `PUT /admin/player-stats`, `DELETE /admin/player-stats/:discordId` — staff stats sync, authenticated with `x-api-key` (or `Authorization: Bearer`) matching `BOT_API_KEY` or `AGENT_TOKEN`
- `POST /autoref/player-stats` — Auto Ref agent sync endpoint, authenticated with `Authorization: Bearer <AGENT_TOKEN>`
- `POST /autoref/match-report` — verified AutoRef match report (posted by the local PC agent), authenticated with `Authorization: Bearer <AGENT_TOKEN>`

- `GET /autoref/rules?team1=...&team2=...&caster=0|1` - roster + ban rules for the AutoRef plugin (agent auth)
- `POST /autoref/room-switch` - new `MMM...` room notice: DMs matched players and posts to the scrim channel (agent auth)
- `POST /autoref/match-report` - also posts the completed result to the configured match webhook
- `POST /autoref/cheat-clip` - receives an encoded cheating clip from the local agent (base64 MP4 + metadata, max 12 MB body; GIF uploads are rejected), validates it and posts `@admin Do you guys think this is cheating?` with the clip attachment to `CHEAT_WEBHOOK_URL` (agent auth)

### Automatic cheating detection and clips

The AutoRef plugin watches remote rigs at ~10 Hz (`[Cheat] DetectCheating = true`, `CooldownSeconds = 60`) and raises a conservative finding for impossible movement: under-map, flying, repeated large or blink teleports, impossible horizontal speed, impossible upward launch, fast vertical ascent (wall-glide / Rec Rooming), grounded PSAing / surface gliding (`surface_speed`), repeated crouch-jump / boosted launches (`high_jump`), stretched arms or abnormal scale. Every rule requires a grace period plus sustained or repeated evidence so normal sliding, crouch jumps, low-Hz jumps and platform movement are not flagged. PSAing uses a rolling evidence window with trimmed speed/hand percentiles that tolerates 10 Hz jitter, short sample dropouts and brief clearance misses but still ignores turning, airborne, low-Hz and unknown-clearance/hand feeds. Crouch-jump detection fits gravity-compensated launches from recent ground contact with quiet tracked hands and requires repeated boosted launches; moving/climbing hands, single launches, missing hand data and scaled legitimate avatars stay clean.

When a finding fires, the plugin first asks the local agent for an OBS Replay Buffer clip via `POST http://127.0.0.1:38471/autoref/cheat-alert` (metadata only). If OBS saves the replay, the agent accepts, the plugin skips its own camera capture, and the agent transcodes the OBS MP4 with FFmpeg to H.264 (video only, no audio) under the 8 MiB Discord/cloud limit and forwards it to `POST /autoref/cheat-clip` with `Authorization: Bearer <AGENT_TOKEN>`. Adaptive attempts lower CRF/resolution until the file fits. If OBS is not configured/running, the Replay Buffer is inactive, FFmpeg is missing, or the save fails, the agent returns `accepted:false` and the plugin falls back to its own 8-second 640x360 RGB565 camera clip at 10 fps aimed at the suspect (the hidden local camera is not used), written to `%TEMP%\AutoRefCheatClips` and POSTed to the local agent at `http://127.0.0.1:38471/autoref/cheat-clip`. Pending fallback clips retry until uploaded and are capped at 3 files. That path encodes with `-preset medium -crf 18 -profile:v high -pix_fmt yuv420p`. **MP4 is required:** there is no animated GIF fallback, and the cloud rejects GIF uploads.

OBS setup (optional, on the host laptop): install OBS and FFmpeg, enable **Tools -> WebSocket Server Settings -> Enable WebSocket server**, set a password, and set `OBS_WEBSOCKET_URL` (default `ws://127.0.0.1:4455`) plus `OBS_WEBSOCKET_PASSWORD` in the helper `.env`. Turn on the Replay Buffer before matches and keep it running (a 15-30 second buffer is a good evidence window). OBS WebSocket credentials stay only in the local `.env`, are never logged or included in the host bundle, and are never sent to the cloud. `setup.ps1` downloads FFmpeg essentials into the helper folder, writes `FFMPEG_PATH` and OBS env keys to `.env` while preserving existing values, and restarts the helper. The local agent root (`http://127.0.0.1:38471/`) shows whether OBS is configured and its last replay result. The cloud never returns the cheating webhook URL in API responses; `/health` only reports `cheatWebhookConfigured`.
League data comes from `data/league.json` (Season X, 28 teams, standings, bracket, champions, plus the retired team list used to derive retired captains' team history). The Discord bot reads the same file for `/autoref league` and the season rules line in `/autoref code`.

### Automatic season and team-applications sync

Sova (`1377076510896291941`) can switch the live season and team-applications status by posting a new Discord message in the official announcement/application channels. The bot listens for new messages only (no historical backfill; messages older than the bot start are ignored), so an old post mentioning a future season never triggers a switch. Season switches only move forward (for example `SZN 11`, `Season 11`, or `Season XI` stores `Season 11`, `seasonNumber: 11`, `seasonRoman: "XI"`) and persist in `TEAM_STATS_FILE` alongside team records. Team-applications messages must mention team applications (caster/staff apps are ignored) and set `applications.status` to `open` or `closed`.

Both values are applied live by `league.buildLive`, so `/public/league`, `/public/season`, `/health`, `/public/teams`, `/public/standings`, `/public/bracket`, `/autoref league`, `/autoref code`, and the website all reflect the override without editing `data/league.json`. `/public/league` includes top-level `season`, `seasonNumber`, `seasonRoman`, and `applications: { status, updatedAt, announcedBy, sourceMessageId }`. The website polls `/public/league` and updates its season labels, page title/meta copy, topbar pill, and team-applications labels automatically. Override the trigger user/channels with `SOVA_USER_ID`, `SEASON_ANNOUNCEMENT_CHANNEL_IDS`, and `APPLICATION_ANNOUNCEMENT_CHANNEL_IDS` if needed.

### Automatic bracket sync (link + native bracket data)

The bot reads the newest message containing a URL in the Discord `game-schedules` channel and uses it as the website's Bracket page source. By default it finds the channel by name; set `GAME_SCHEDULES_CHANNEL_ID` to use a specific channel ID instead (the known MMM channel `1537596487960231946` is used as the final fallback). `GAME_SCHEDULES_CHANNEL_NAME` overrides the default channel name, and `BRACKET_REFRESH_MS` changes the periodic refresh interval (default 5 minutes, minimum 30 seconds). `BRACKET_FETCH_TIMEOUT_MS` controls the Bracket HQ page fetch timeout (default 15 seconds, max 60 seconds).

The bot scans the latest 50 messages on startup (so messages posted while offline are picked up), updates immediately when a new message with a URL arrives, and ignores attachment-only messages. The latest URL and its source message metadata are persisted in `TEAM_STATS_FILE` as `bracketLink`. For Bracket HQ links (`https://brackethq.com/b/...`), the helper also fetches and parses the public bracket page server-side into structured Winners/Losers/Grand Finals rounds and matches, persisted as `bracketData` in `TEAM_STATS_FILE`. The website renders those rounds natively in its Winners, Losers, and Grand Finals tabs; the "Open bracket" link remains as a fallback if the page cannot be parsed yet. Parsed data is refreshed on the same interval and whenever a new link is posted.

`/public/league` exposes top-level `bracketUrl`, `bracketLink`, and `bracketData`, `/public/bracket` exposes `url`/`link`/`data`/`bracket`, `/public/season` includes `bracketUrl`/`bracketLink`/`bracketData`, and `/health` includes `league.bracketUrl`, `league.bracketResolved`, and a compact `league.bracketData` summary. The site's static placeholder bracket remains as a fallback if no URL or parsed bracket data is available.

### Bracket points (group standings)

Group stage tables are ready but stay hidden and do not auto-post until real teams are assigned. Add groups to `data/league.json` (top-level `groups`, array of `{ "name": "Group A", "teams": ["Team One", ...] }`, or an object map such as `{ "Group A": ["Team One", ...] }`):

```json
"groups": [
  { "name": "Group A", "teams": ["Team One", "Team Two"] }
]
```

With `"groups": []` (the current default) team standings and bracket pages keep their existing layout. Once teams are listed, `/public/league` exposes a top-level `groups` array of sorted tables and the website shows the group tables on both Standings and Bracket. Records come from the live team records, so group tables update as AutoRef match reports update W/L, MP, and DIFF. WIN % = Wins / Matches Played × 100, shown with one decimal when needed and `0%*` when no matches have been played.

The bot auto-posts the group tables after every completed match report (separate from, and after, the match result webhook message, which keeps its exact format). By default it posts through the configured match webhook channel; set `BRACKET_POINTS_CHANNEL_ID` to post to a different channel through the bot instead. Example Discord line format:

```
Group A
FATE 4 W - 2 L - 6 MP - **+9 DIFF** - 66.7% WIN
Pure 2 W - 3 L - 5 MP - **-4 DIFF** - 40% WIN
```

`/autoref league view:Bracket points` shows the same tables in Discord.

### Player stats sync

Player records live in `data/player-stats.json` (override with `PLAYER_STATS_FILE`). The repo ships with an empty `players` list; verified players are added by AutoRef match reports or staff sync. The public directory only publishes records with recorded stats/standings, so a profile that only has linked Discord or retired team history (e.g. a retired captain) stays hidden until real match data exists. The example below uses `banner1234`, which inherits the retired **Freaks (FRKS)** team with **Captain** status.

Signed-in players get their current team and active team history from their Discord team role on `/player/me` (Team Roles section, active league teams, live `/autoref code` teams, or a brand-new Discord team role outside the section). Until the first completed AutoRef match report arrives for that account, the Players page shows 0 totals and a note that stats update after the next match; it never invents non-zero stats. Match reports resolve in-game names with the same letter-only alias expansion as roster rules, so for example `TESTBANNER` on team `TEST` matches Discord user `banner1234`.

Supported record fields: `discordId`, `name`, `username`, `currentTeam`, `teamHistory` (strings or objects with `name`, `tag`, `role`, `captain`, `retired`), `season`, `rank`, `wins`, `losses`, `averageRunSeconds`, `runRounds`, `totalTags`, `longestRunSeconds`, `timeCaps`, `seedingPosition`, `bracketPosition`.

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

### AutoRef match reports

AutoRef tracks every player during a match and, when the match ends, writes a report to `%TEMP%\AutoRefReports` and POSTs it to the local agent at `http://127.0.0.1:38471/autoref/match-report` (setting `[Stats] UploadMatchReports = true`, default on). The agent forwards the same JSON to `${RAILWAY_URL}/autoref/match-report` with `Authorization: Bearer <AGENT_TOKEN>`. Pending reports stay queued on the PC and retry until the cloud returns HTTP 200.

Report shape:

```json
{
  "source": "AutoRef",
  "pluginVersion": "3.13.0",
  "matchId": "20261225T001500000Z-ABCD-a1b2c3",
  "roomCode": "ABCD",
  "team1": "Freaks",
  "team2": "Other",
  "winnerTeam": "Freaks",
  "team1Score": 5,
  "team2Score": 2,
  "roundsPlayed": 7,
  "timeCapSeconds": 240,
  "complete": true,
  "players": [
    {
      "gameName": "FRKS banner1234",
      "team": "Freaks",
      "tags": 3,
      "longestRunSeconds": 142.5,
      "runSeconds": 310,
      "runRounds": 4,
      "timeCaps": 1,
      "roundsPlayed": 7,
      "wins": 1,
      "losses": 0
    }
  ],
  "rounds": []
}
```

Stat definitions:

- **Total tags**: times the player tagged an opposing runner.
- **Longest run**: longest survival time in a runner round (time until tagged, or round length when still untagged).
- **Average run time**: `runSeconds / runRounds` across matches; the API keeps a weighted running total using `runRounds`.
- **Time caps**: runner rounds survived to the 4:00 horn.
- **SZN record**: match `wins` / `losses` for the player's team.

The API resolves each `gameName` against Discord guild members (username, display name, server nick) and existing player records, stripping the team prefix/tag first (for example `FRKS banner1234` -> `banner1234`). Matches need a unique `matchId`; retried reports with the same id return `duplicate: true` without counting twice. Unmatched names are returned in `unmatched` for staff review. Matched players get their team history canonicalized against `data/league.json` (including retired teams/captains), and stats are persisted to the stats file.

Response:

```json
{
  "ok": true,
  "matchId": "20261225T001500000Z-ABCD-a1b2c3",
  "matchedCount": 8,
  "updated": 8,
  "matched": [{ "gameName": "FRKS banner1234", "discordId": "1101643714033623120", "name": "banner1234", "score": 112 }],
  "unmatched": ["UNKNOWN player"],
  "saved": true,
  "updatedAt": "2026-12-25T00:15:00.000Z"
}
```

Generate an agent token:

```powershell
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

Do not set `PORT`; Railway supplies it and the bot binds `0.0.0.0:$PORT`.

Railway can healthcheck `GET /`. Approve the generated public domain and use it as `RAILWAY_URL` on the PC.

## 2. Run the agent on the gaming PC

Copy this folder to the PC, or at least:

- `agent.js`
- `clip-encode.js`
- `obs-replay.js`
- `game-control.js`
- `command-state.js`
- `package.json`
- `package-lock.json`

Run `npm ci` once in the folder. Create `.env` on the PC with:

```dotenv
RAILWAY_URL=https://your-service.up.railway.app
AGENT_TOKEN=the-same-token-as-railway
LOCAL_PORT=38471
FFMPEG_PATH=C:/path/to/ffmpeg/bin/ffmpeg.exe
OBS_WEBSOCKET_URL=ws://127.0.0.1:4455
OBS_WEBSOCKET_PASSWORD=your-obs-websocket-password
```

`setup.ps1` / `Setup.bat` installs FFmpeg automatically, fills in `FFMPEG_PATH`, and preserves existing OBS WebSocket values in `.env`; run it again after updating the host files so the helper restarts with the new files. Cheating clips are only uploaded as MP4. OBS Replay Buffer is used when `OBS_WEBSOCKET_PASSWORD` is set and OBS is running with the WebSocket server enabled; otherwise AutoRef uses the in-game camera fallback clip.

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
