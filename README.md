# SpaceVault

**Self-hosted live audio recorder and AI summarizer — a podcast app for X Spaces.**

SpaceVault lets you monitor, record, archive, and summarize live X Spaces directly from your own server or machine using Docker, Node.js, `ffmpeg`, and `twspace-crawler`.

---

## Features

- **Live Recording & Monitoring:** Automatically capture live X Spaces audio in the background using `twspace-crawler` and `ffmpeg`.
- **AI Summarization:** Generate structured summaries of recorded Spaces via configurable AI API endpoints.
- **Speaker Lists & Timestamp Jumping:** View a list of speakers and fast-forward straight to the moment they speak.
- **Self-Hosted & Private:** Run everything locally on your own VPS, home server, or Mac with minimal third-party cloud lock-in.
- **Web App & PWA Support:** Clean web interface with mobile-friendly manifest and service worker support.
- **Dockerized Deployment:** Spin up cleanly with `docker-compose.yml` and a simple `.env` configuration.

---

## Tech Stack

- **Backend:** Node.js / Express
- **Audio & Ingestion:** `twspace-crawler`, `ffmpeg`
- **Containerization:** Docker & Docker Compose
- **Frontend:** Vanilla JS, HTML, PWA (`manifest.json`, `sw.js`)

---

## Quick Start

### 1. Clone the repository
```bash
git clone https://github.com/GarageCodeLabs/SpaceVault.git
cd SpaceVault
```

### 2. Configure environment variables
Copy the example environment file and fill in your credentials and API keys:
```bash
cp .env.example .env
```

### 3. Run with Docker Compose
```bash
docker compose up -d --build
```

*(Never commit your `.env` file, API keys, or session cookies to version control.)*

## Install on Umbrel

SpaceVault is available from the GarageCodeLabs Community App Store.

1. On your Umbrel, open the **App Store**.
2. Click the **⋯** menu (top right) → **Community App Stores**.
3. Paste `https://github.com/GarageCodeLabs/umbrel-apps` and click **Add**.
4. Open the **GarageCodeLabs** store and install **SpaceVault**.
5. Open SpaceVault → **Settings** → **Integrations & API Keys** and enter the `auth_token` and `ct0` cookies from a **burner** X account. AI summary and Groq keys are optional.

Notes:
- Access is protected by your Umbrel login. Keep "Require Umbrel login" enabled, because SpaceVault doesn't use its own password on Umbrel.
- Recordings and settings are stored in SpaceVault's app data on your Umbrel and survive restarts and updates.
- Runs on both x86 and ARM (Raspberry Pi) Umbrels.

## Support SpaceVault

SpaceVault is free and open-source under **AGPL-3.0**. If it saves you time or helps you archive your favorite Spaces, tips are appreciated:

- **Buy Me a Coffee:** [buymeacoffee.com/GarageCodeLabs](https://buymeacoffee.com/GarageCodeLabs)
- **Bitcoin (On-Chain):** bc1qnsy3efz2wdjmt9kls2z6smvlpn8y3d7s8hkp4a
  
--

## License

This project is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see the [LICENSE](LICENSE) file for details.

If you modify and run SpaceVault as a networked/hosted service for others, you are required to make your modified source code available under the same AGPL-3.0 license.

For commercial licensing inquiries or closed-source deployment options, please reach out to **GarageCodeLabs**.

---

## Disclaimer

SpaceVault is an independent, open-source software tool developed and maintained by **GarageCodeLabs** for personal archival, educational, and self-hosted use.

- **No Affiliation:** SpaceVault is not affiliated with, endorsed by, sponsored by, or officially connected to X Corp. (formerly Twitter) or any of its subsidiaries.
- **Terms of Service & Compliance:** Users are solely responsible for ensuring that their use of SpaceVault complies with all applicable local, state, national, and international laws, as well as the Terms of Service of X and any third-party APIs or AI providers connected to this software.
- **Copyright & Content Rights:** Audio recordings, transcripts, and summaries generated with SpaceVault remain the property of their respective copyright holders and speakers. Users are solely responsible for obtaining any necessary permissions before recording, storing, redistributing, or publishing third-party audio or content.
- **No Warranty:** This software is provided "as is," without warranty of any kind, express or implied. In no event shall GarageCodeLabs or its contributors be liable for any claims, damages, account suspensions, or other liabilities arising from the use or misuse of this software.

## Security & Remote Access

By default, SpaceVault listens on `127.0.0.1:3847` with no login screen—ideal for localhost, Tailscale, or Umbrel (`app_proxy`). **Do not expose port 3847 directly to the public internet without protection.** If you put SpaceVault behind a public reverse proxy or Cloudflare Tunnel, set `APP_PASSWORD` in your `.env` file to enable the built-in login screen.

### Reverse Proxy Notes

- **Nginx:** Forward the original host header (`proxy_set_header Host $http_host;`) so CSRF origin checks pass.
- **`TRUST_PROXY`:** Defaults to `loopback`. If running behind a Dockerized reverse proxy on a bridge network, set `TRUST_PROXY=1` (or your proxy CIDR) in `.env` so login rate limiting sees real client IPs (only when the proxy is the sole way to reach SpaceVault and port 3847 is not exposed directly).
