# Fox Lottery

Fox Lottery is a free-to-play lottery and casino-style games site that uses a **virtual wallet balance only**. It has lottery, slots, fishing, mini games and card games, plus login and registration, a wallet, membership orders, a promotion (invite) page, a user dashboard and an admin panel.

Wallet balances are free demo credits with no cash value. Deposit and withdrawal requests are recorded and reviewed manually (no real payment gateway is connected): the VIP membership page lists prices in ₹ but says purchases are not open yet, and a membership "order" is only a record saved in storage. Game results come from the browser's random number generator.

## What this repository contains

The whole app is one self-contained file, exported unchanged from the original Claude artifact.

| File | What it is |
| --- | --- |
| `index.html` | The complete app: all HTML, CSS (stylesheets), JavaScript (every game, page and component) and inline SVG graphics. |
| `vercel.json` | Vercel config for serving the page as a static site. |
| `package.json` | Project info and a `start` script for running it locally. There are no dependencies. |
| `.env.example` | Placeholder. The app needs no environment variables. |
| `.gitignore` | Keeps `.env` files, `node_modules` and `.vercel` out of git. |

The only external resource is the Google Fonts stylesheet (Inter and Space Grotesk), loaded from `fonts.googleapis.com`.

### What the project does **not** have

To be clear about what was exported:

- **No backend server and no API routes.** All logic runs in the browser.
- **No database schema or migration files.** There is no SQL or hosted database (no Supabase, Firebase project, etc.), so there was nothing of this kind to export.
- **No build step, framework or npm dependencies.**
- **No API keys or secrets.**

## How data is stored

Accounts (users, password hashes, sessions), wallet balances, deposit and withdrawal requests, game history, membership orders, support tickets and invitation records are all kept by a small key-value layer inside `index.html` (look for the `storage: account database with browser fallback` comment).

- **Inside Claude** (opened as the Claude artifact), it uses Claude's built-in artifact storage (`window.claude.use('db')`), so data is saved to the signed-in Claude user's storage.
- **Anywhere else** (Vercel, your own computer), that Claude storage does not exist, so the app automatically falls back to the browser's `localStorage` (keys starting with `fox`).

What this means once it is hosted outside Claude:

- Each visitor's data lives only in **their own browser**. Nothing is shared between devices or between users.
- Clearing browser data deletes that browser's accounts, wallet balance and history.
- The admin panel and the invitation records only show what is stored in that same browser.
- The **first account registered in a browser becomes the admin** for that browser's data.

If you want real shared accounts across devices, you would have to add a backend and database yourself. That is new work and is not part of this export.

## Run it locally

You only need a web browser. Either:

1. Open `index.html` directly in your browser, or
2. Serve the folder (recommended, so storage behaves like a real site):

```bash
git clone https://github.com/vaibhavgulsar70-ai/fox-lottery.git
cd fox-lottery
npm start            # runs "npx serve" on http://localhost:3000
```

No `npm install` is needed. Any other static server works too, for example `python3 -m http.server 3000`.

## Deploy to Vercel

1. Sign in at [vercel.com](https://vercel.com) and choose **Add New → Project**.
2. Import the `vaibhavgulsar70-ai/fox-lottery` GitHub repository.
3. Leave the settings as they are: Framework Preset **Other**, no build command, no output directory, no environment variables.
4. Click **Deploy**. Vercel serves `index.html` at the root of your new URL.

Every push to `main` then redeploys automatically.

You can also deploy from the command line:

```bash
npm i -g vercel
vercel          # preview
vercel --prod   # production
```

## Environment variables

None are required. `.env.example` exists only as a placeholder. Never commit a real `.env` file.

## Notice

Fox Lottery is a demo gaming site that uses a virtual wallet balance only. Wallet balances are free demo credits with no cash value and cannot be bought or exchanged for real money.
