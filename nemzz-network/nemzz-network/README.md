# NEMZZ NETWORK

**Play together. Connect. Explore.**

Nemzz Network is a browser gaming platform with player accounts, profiles, friends, private messages, community chat, notifications, real multiplayer rooms and an admin dashboard.

```
nemzz-network/
├── frontend/
│   └── index.html            ← the whole website (HTML + CSS + JS in one file)
├── backend/                  ← the server (Render Web Service)
│   ├── package.json
│   ├── .env.example          ← list of settings the server needs
│   ├── migrations/001_init.sql   ← database tables (runs automatically)
│   ├── scripts/migrate.js        ← applies migrations on every start
│   ├── scripts/make-admin.js     ← optional: promote an account from a terminal
│   └── src/                      ← API routes, Socket.IO, security, moderation
├── sdk/
│   ├── nemzz-sdk.js          ← add this to YOUR GAMES to use multiplayer rooms
│   └── demo-game/index.html  ← a small multiplayer test game ("Nemzz Orbs")
├── render.yaml               ← optional one-click Render setup
└── README.md                 ← this guide
```

## How the pieces fit

```
 Player's browser
 ┌──────────────────────────┐   HTTPS (REST API)     ┌──────────────────────────┐     ┌──────────────┐
 │ index.html               │ ─────────────────────▶ │ Render Web Service        │ ──▶ │ Render       │
 │ (Cloudflare Pages)       │ ◀──── Socket.IO ─────▶ │ Node + Express + Socket.IO│     │ PostgreSQL   │
 │   └─ <iframe> game ◀─────┼── postMessage bridge   └──────────────────────────┘     └──────────────┘
 └──────────────────────────┘
 Games are separate HTML5 sites (e.g. Cloudflare Pages) that you add in the admin dashboard.
```

* **Accounts, friends, messages, rooms and everything else are stored in PostgreSQL.** Nothing important lives only in the browser.
* **Real time** (chat, typing, online status, notifications, multiplayer) uses Socket.IO through the Render server, so players on different computers and networks really talk to each other.
* **Games** run inside an iframe. A game only becomes multiplayer if it uses the Nemzz SDK (`sdk/nemzz-sdk.js`). Putting a single-player game in a room does not make it multiplayer.

---

## Deploying, step by step (beginner friendly)

You need free accounts on **GitHub**, **Render** and **Cloudflare**. Budget about 30–45 minutes the first time.

### Step 1 — Put the code on GitHub

1. Go to <https://github.com/new>. Name the repository `nemzz-network`, choose **Private**, and click **Create repository**.
2. On the new empty repository page, click **uploading an existing file**.
3. Unzip the project on your computer. Drag the **contents** of the `nemzz-network` folder (`frontend`, `backend`, `sdk`, `render.yaml`, `README.md`, `.gitignore`) into the page.
   *Tip: `.gitignore` is a hidden file. If you can't see it, show hidden files in your file explorer, or skip it. It only matters if you use Git on your computer later.*
4. Click **Commit changes**.

> Never upload a file named `.env` with real passwords. The settings go into Render's dashboard instead (Step 3).

<details><summary>Prefer the command line?</summary>

```bash
cd nemzz-network
git init
git add .
git commit -m "Nemzz Network"
git branch -M main
git remote add origin https://github.com/YOUR-USERNAME/nemzz-network.git
git push -u origin main
```
</details>

### Step 2 — Create the database on Render

1. Log in at <https://dashboard.render.com> → **New +** → **Postgres**.
2. Name: `nemzz-db`. Pick the region closest to your players (Singapore is closest to the Philippines). Use the same region for everything.
3. Choose a plan and click **Create Database**. Wait until the status is **Available**.
4. On the database page, find **Connections** and copy the **Internal Database URL**. You'll paste it in Step 3.

> Render's free database is fine for testing, but it has limits and expires after a set period. Check Render's pricing page for the current details. Use a paid plan before you invite real players, or you may lose data.

### Step 3 — Create the API server on Render

1. **New +** → **Web Service** → **Build and deploy from a Git repository** → connect GitHub → choose `nemzz-network`.
2. Fill in the following:

   | Setting | Value |
   |---|---|
   | Name | `nemzz-api` (your URL becomes `https://nemzz-api.onrender.com` or similar) |
   | Region | **same region as the database** |
   | Branch | `main` |
   | Root Directory | `backend` |
   | Runtime | Node |
   | Build Command | `npm install` |
   | Start Command | `npm start` |
   | Health Check Path | `/health` (under Advanced) |

3. Under **Environment Variables**, add the following:

   | Key | Value |
   |---|---|
   | `DATABASE_URL` | the Internal Database URL from Step 2 |
   | `SESSION_SECRET` | a long random string, at least 32 characters. Click **Generate** on Render, or mash the keyboard for 50+ characters |
   | `NODE_ENV` | `production` |
   | `CLIENT_ORIGIN` | leave empty for now. You'll set it in Step 5 |
   | `ADMIN_SETUP_CODE` | a secret phrase only you know, 12+ characters (e.g. `purple-dragon-4821-gensan`) |

   You do **not** need to set `PORT`; Render sets it automatically.
4. Click **Create Web Service**. The first deploy takes a few minutes. The log should end with:
   ```
   [migrate] database is up to date.
   [nemzz] API + Socket.IO listening on port 10000 (production)
   ```
5. Open `https://YOUR-API.onrender.com/health` in your browser. You should see `{"ok":true,"db":"up",...}` 🎉

> **Free instances sleep** after about 15 minutes without visitors. The next visitor waits up to a minute while the website shows "Waking up the server…". A sleeping server also drops every live connection, so for real multiplayer use the **Starter** plan (always on).

### Step 4 — Point the website at your API, and publish it on Cloudflare Pages

1. Open `frontend/index.html` in a text editor (Notepad, VS Code, or GitHub's ✏️ edit button).
2. Near the top, find this:
   ```js
   window.NEMZZ_CONFIG = {
     API_URL: '',
     SOCKET_URL: ''
   };
   ```
   Set `API_URL` to your Render URL, **without** a trailing slash:
   ```js
     API_URL: 'https://nemzz-api.onrender.com',
   ```
   Save the file. If you edited on GitHub, click **Commit changes**.
3. Go to <https://dash.cloudflare.com> → **Workers & Pages** → **Create** → **Pages**.
   * **Easiest: Upload assets.** Name the project `nemzz-network`, then drag in the **`frontend` folder** (the one containing `index.html`). Click **Deploy**.
   * **Or connect to Git** so every GitHub change redeploys automatically: pick the repo, Framework preset **None**, Build command **empty**, Build output directory **`frontend`**.
4. Cloudflare gives you a URL like `https://nemzz-network.pages.dev`. Copy it.

### Step 5 — Allow your website to talk to the API

Back on Render, open **nemzz-api → Environment** and set:

| Key | Value |
|---|---|
| `CLIENT_ORIGIN` | `https://nemzz-network.pages.dev` (your exact Pages URL, no trailing slash). Separate several sites with commas, e.g. `https://nemzz-network.pages.dev,https://nemzz.com` |
| `APP_URL` | the same Pages URL (used inside verification and password-reset emails) |

Click **Save Changes**. Render redeploys automatically.

Now open your Pages URL. You should see the Nemzz loading screen, and then the home page.

### Step 6 — Create your administrator account

1. On your website, click **Sign up** and create your account.
2. Go to **Settings → Account**. At the bottom, in **Admin access**, type the `ADMIN_SETUP_CODE` you chose in Step 3 and click **Claim admin**.
3. The **Admin** item appears in the sidebar. You're the administrator.
4. **Important:** go back to Render → Environment, **delete `ADMIN_SETUP_CODE`**, and save. Nobody else can then use the code. You can promote moderators or other admins from **Admin → Users**.

The admin role is stored in the database and checked by the server on every request. Changing anything in the browser cannot make someone an admin.

<details><summary>Alternative: make an admin from a terminal</summary>

On your computer, inside the `backend` folder:
```bash
npm install
# Use the database's EXTERNAL URL here (Render → database → Connections)
DATABASE_URL="postgres://...external-url..." DATABASE_SSL=true npm run make-admin -- your_username
```
</details>

### Step 7 — Add games

Regular players never upload games. Only admins do, in **Admin → Games → Add game**:

* **Game URL**: the `https://` address of the game's `index.html`. Click **Test** to preview it.
* **Thumbnail / Banner / Screenshots**: paste image URLs or click the upload button.
* **Category**, **Featured**, **Enabled**.
* **Supports multiplayer** + **Max players**: tick this only if the game uses the Nemzz SDK.

**Hosting a game on Cloudflare Pages:** create another Pages project (e.g. `shard-of-eternity`) and upload the game's build folder (the one with `index.html`). Use its `https://shard-of-eternity.pages.dev/` URL as the Game URL.

> Games must allow being shown inside an iframe. If the preview says "refused to connect", the game host is blocking embedding (an `X-Frame-Options` or `frame-ancestors` header). Cloudflare Pages allows embedding by default.
>
> For safety, never host a game on the same address as the Nemzz website itself. The player refuses to load it.

### Step 8 — Prove multiplayer works (2 devices)

1. Create a Cloudflare Pages project named e.g. `nemzz-orbs` and upload the **`sdk/demo-game`** folder. It already contains `index.html` and a copy of `nemzz-sdk.js`.
2. In **Admin → Games**, add "Nemzz Orbs" with that URL, tick **Supports multiplayer**, and set max players to 8.
3. On computer A, log in, open the game, click **Create room**, then **Launch game**.
4. On a phone or computer B (another account, ideally on mobile data), go to **Multiplayer**, join the room, and click **Launch game**.
5. Move your orb. The other screen shows it moving in real time. That traffic goes through your Render server.

---

## Optional extras

| Feature | How |
|---|---|
| **Verification & password-reset emails** | Create a free account at <https://resend.com>, verify your domain, create an API key, then add `RESEND_API_KEY` and `EMAIL_FROM` (e.g. `Nemzz <no-reply@yourdomain.com>`) on Render. Without these, emails are **not sent**. The links are printed in Render's **Logs** instead, and the website tells users that email isn't set up. |
| **Restrict game hosts** | `ALLOWED_GAME_HOSTS=pages.dev,yourgames.com`. Admins can then only add games from those domains. |
| **Custom domain** | Cloudflare Pages → your project → Custom domains. Then add the new address to `CLIENT_ORIGIN` and `APP_URL`. |
| **Extra chat filter words** | `BLOCKED_WORDS=word1,word2` |

## Running everything on your own computer

1. Install Node.js 20+ and PostgreSQL, and create a database named `nemzz`.
2. In `backend/`, copy `.env.example` to `.env` and fill in `DATABASE_URL` and `SESSION_SECRET`. Set `CLIENT_ORIGIN=http://localhost:5500`.
3. Run `npm install` then `npm start`. The API runs at `http://localhost:4000`.
4. Serve the frontend: in `frontend/`, run `npx serve -l 5500` (or use VS Code's Live Server on port 5500) and open `http://localhost:5500`. On localhost, `index.html` automatically uses `http://localhost:4000` when `API_URL` is empty.

Opening `index.html` by double-clicking it (a `file://` address) also works if you add `null` to `CLIENT_ORIGIN`. Only do that for local testing.

---

## For game developers: the Nemzz SDK

Include `nemzz-sdk.js` in your game:

```html
<script src="nemzz-sdk.js"></script>
<script>
  Nemzz.ready().then(({ user, room, inNemzz }) => {
    if (!inNemzz || !room) return startSinglePlayer();      // not in a Nemzz room
    Nemzz.on('move', (data, from) => moveOther(from.id, data)); // receive
    Nemzz.onRoomChange((room) => showPlayers(room.players));    // join/leave/ready
    Nemzz.send('move', { x: 10, y: 20 });                       // broadcast to the room
    Nemzz.send('hello', {}, someUserId);                         // or to one player
    if (Nemzz.isHost) { /* host-authoritative logic */ }
  });
</script>
```

The Nemzz server relays messages only between members of the same room. It checks membership, rate (60 messages per second per player) and size (16 KB) on the server. The relay does not simulate your game. Your game decides who is authoritative (usually the host).

---

## Testing checklist

Use two browsers (or one normal window and one private window), each logged in as a different account.

- [ ] `https://YOUR-API.onrender.com/health` shows `"ok":true`
- [ ] Register account A and account B. Log out and log in again with username, then with email
- [ ] "Keep me logged in" off → closing the browser logs you out
- [ ] Wrong password shows an error. Too many attempts get rate-limited
- [ ] Forgot password → reset link (email, or Render logs without email) → new password works; old sessions are logged out
- [ ] A claims admin with the setup code. B **cannot** open `#/admin` (shows "Staff only"; API returns 403)
- [ ] Admin adds a game, edits it, toggles Featured/Enabled, posts an update, deletes a test game
- [ ] Home shows featured, trending, recently added. Games page search, category filter, sort and multiplayer filter work
- [ ] Play a game: it loads, fullscreen and reload work, and a bad URL shows a clear error
- [ ] Favorite a game → it appears on your profile. Write a review → it appears on the game page
- [ ] B sends A a friend request → A gets a live notification → A accepts → both see each other as friends
- [ ] Duplicate request, adding yourself, and requests after blocking are all refused
- [ ] A messages B → B sees it instantly, with typing indicator, unread badge, "seen" receipt and timestamps
- [ ] A deletes a message → it disappears for B too. B reports a message → it shows in Admin → Reports
- [ ] B blocks A → A can no longer message B or send requests
- [ ] Community chat: both see messages live, the online count changes, Report/Hide/Block work, and an admin can delete and mute
- [ ] Notifications page: mark one read, mark all read, delete
- [ ] Multiplayer: A creates a room, B joins by code, ready/start work, room chat works, and invites arrive as popups
- [ ] Demo game (Step 8): orbs move on both screens
- [ ] Turn Wi-Fi off for 10 seconds on one device → "Reconnecting…" → turn it back on → it reconnects and chat/rooms keep working
- [ ] Admin suspends B → B is logged out immediately and can't log in. Restore → B can log in again
- [ ] Phone: the bottom navigation, menu drawer, chat and game player are usable

## Security summary

* Passwords are hashed with **bcrypt** (12 rounds) and never stored in plain text.
* Login tokens are random 256-bit values. The database only keeps an HMAC of them, and they expire (24 h, or 30 days with "keep me logged in").
* Every query uses parameters ($1, $2…), so **no SQL injection**.
* All user text is HTML-escaped before display, which prevents **XSS**. Tokens are sent in an `Authorization` header, not cookies, so CSRF doesn't apply.
* Rate limits cover login, registration, messages, chat, uploads, reports and the multiplayer relay.
* Uploaded images are checked by their real file bytes (PNG/JPEG/WEBP/GIF only) and size-limited.
* Admin and moderator permissions are enforced by the server on every request.
* Socket connections are authenticated with the same token. Blocked users can't message, friend or join each other's rooms.
* Games are sandboxed iframes, must be `https://`, and can't share the website's origin.

## Troubleshooting

| Problem | Fix |
|---|---|
| Website stuck on "Can't reach the Nemzz server" | Check `/health` on your Render URL. Check `API_URL` in `index.html` (no trailing slash). Wait a minute if the free server is waking up. |
| Browser console shows a **CORS** error | `CLIENT_ORIGIN` on Render must exactly match your site address: `https://`, no trailing slash. Save, then wait for the redeploy. |
| Render log: `DATABASE_URL is not set` / `SESSION_SECRET must be set` | Add the missing environment variable. |
| Render log: `connect ECONNREFUSED` / SSL errors | Use the **Internal** Database URL on Render. Database and API must be in the same region. |
| "Reconnecting…" never goes away | The API is asleep or redeploying. A corporate network may block WebSockets; Socket.IO falls back to polling automatically. |
| Game shows "taking a while" | The game URL is wrong, or the host blocks iframes. Try **Open in new tab**. |
| Verification emails never arrive | Set `RESEND_API_KEY` and `EMAIL_FROM`. Until then, find the links in Render → Logs. |

## Scaling note

Presence, chat "here now" counts and rate limits are kept in the server's memory, so run **one** Render instance. That's plenty for thousands of concurrent players. To scale out to several instances later, add Redis with the Socket.IO Redis adapter and move the rate limits to Redis.
