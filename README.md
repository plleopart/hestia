<h1 align="center">🏛 Hestia</h1>
<p align="center"><strong>Self-hosted real estate alerts in Telegram</strong></p>
<p align="center">💬 Telegram &nbsp;·&nbsp; 🐳 Docker &nbsp;·&nbsp; 🗄 SQLite</p>

Save the searches you already use on real estate portals. Hestia checks them on your schedule, groups matching listings, and tells you when a property appears or stops showing up.

## ✨ Features

- 🔎 **Multiple searches and sources.** Group several portal URLs under one name and manage searches from a Catalan Telegram bot.
- 🕒 **Daily checks and manual runs.** Pick a check time, pause individual searches, or trigger a check from Telegram.
- 📸 **Photo-based matching.** Group corroborated listings across enabled provider pairs while keeping the original listing links. Hestia stores image fingerprints and discards photo bytes after processing.
- 🔔 **Appearance and disappearance alerts.** Silence the first complete result for each source and confirm a disappearance after two complete checks omit the listing.
- 💾 **Persistent state.** SQLite retains listing history, browser profiles are stored on disk, and pending Telegram messages survive restarts.

## 🚀 Quick start

You need Docker with Compose and a Telegram bot token from `@BotFather`. Start a conversation with your bot or add it to a trusted group, then identify the chat IDs you want to authorize.

```sh
git clone https://github.com/plleopart/hestia.git
cd hestia
cp .env.example .env
```

Set the token and authorized chat IDs in `.env`. The example values below are placeholders.

```dotenv
TELEGRAM_BOT_TOKEN=replace-with-your-bot-token
TELEGRAM_ALLOWED_CHAT_IDS=123456789,-1001234567890
TZ=Europe/Madrid
HESTIA_MATCH_PROVIDER_PAIRS=fotocasa:habitaclia
```

```sh
docker compose up -d
docker compose logs -f hestia
```

The first start builds the image, prepares the data directory, and applies the SQLite migrations. Hestia starts Telegram long polling without publishing a port. In Telegram, send `/start`, then use `/add` to name a search and add one or more portal results URLs.

## ⚙️ Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Required | Token issued by BotFather |
| `TELEGRAM_ALLOWED_CHAT_IDS` | Required | Comma-separated numeric chat IDs. Keep the minus sign for group IDs |
| `TZ` | `Europe/Madrid` | Time zone for daily checks. Set the time in Telegram |
| `HESTIA_HOST_DATA_DIR` | `/otp/hestia` | Host directory mounted at `/data`. Use `./.data` if you prefer project-local storage |
| `DATABASE_URL` | `file:/data/hestia.db` | SQLite database location inside the container |
| `HESTIA_MATCH_PROVIDER_PAIRS` | `fotocasa:habitaclia` in the example file | Verified provider pairs for automatic photo matching. An empty value disables automatic merging |
| `LOG_LEVEL` | `info` | Application log level |

Keep `.env` private. Chromium runs under Xvfb with its sandbox enabled. Compose supplies the `SYS_ADMIN` capability, and the startup script prepares the data directory before running migrations and the bot as UID 1000.

## 💬 Using Hestia

| Telegram command | What it does |
| --- | --- |
| `/add` | Create a named search and add its source URLs |
| `/list` | View searches and manage their sources |
| `/schedule` | Set the daily check time or pause automatic checks |
| `/run` | Check active searches immediately |
| `/status` | View recent runs and source errors |
| `/new` | Review recently discovered properties |

Hestia supports tested search URL formats from Idealista, Fotocasa, Habitaclia, and Yaencontre. The filters come from each saved URL. Provider responses can vary. When a check is blocked or incomplete, Hestia preserves the last valid result and leaves disappearance status unchanged.

For updates, pull the latest code and run `docker compose up -d --build`. Back up the host data directory after stopping Hestia, or use SQLite’s online backup facility for the database.

## 🧪 Development

```sh
npm ci
npm run typecheck
npm test
```

The test suite covers SQLite migrations, source reconciliation, and photo matching. To run it in the Linux container:

```sh
docker build --target verify -t hestia:verify .
docker run --rm hestia:verify
```
