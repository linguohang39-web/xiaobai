# Xiaobai · Memory Companion

[简体中文](README.md) | **English**

[![License: MIT](https://img.shields.io/badge/License-MIT-B08968.svg)](./LICENSE)

**AI emotional companionship and digital memory.** Xiaobai is a little white dog carrying a love-letter envelope, living in your WeChat and on the web: it remembers what you told it, keeps its own daily routine and moods, and messages you first.

## Features

- **Multiple companions**: the default companion is Xiaobai the white dog; each user can add more companions — pets (dog / cat / rabbit / hamster / bird / custom) and humans (friend / family / partner / other). Name, gender, age, species, zodiac sign and personality are all customizable.
- **Long-term memory**: facts, preferences and events are extracted from conversations with a forgetting curve (important things stay, trivia fades) and recalled by relevance.
- **Import chat history into memory**: import existing chat logs (txt / json / csv, QQ and WeChat export formats), preview the extracted memories, and save only after confirmation. Raw text is never stored.
- **WeChat + web**: bind via the WeChat iLink / ClawBot channel by QR code and chat inside WeChat (send 「伙伴列表」 / 「切换 名字」 to switch companions); the web console covers memories, import and settings.
- **Proactive messages**: companions share their day on their own schedule, with a daily cap, no late-night pings, and a quiet period after chatting.
- **Emotion and relationship stages**: an OCC emotion engine plus relationship stages （初识 / 熟悉 / 亲近 / 信赖 / 家人） that grow with real interaction.
- **Multi-model support**: DeepSeek / OpenAI / Claude / Zhipu / Doubao / Qwen / Kimi / Wenxin / Ollama, or any OpenAI-compatible endpoint, with timeout fallback, health-based routing and circuit breaking.
- **Admin console**: account management, per-user API configuration (encrypted at rest), web-search and embedding management, fallback channel, and user feedback handling.

## Tech stack

- Node.js ≥ 20 + Express, single process
- SQLite (better-sqlite3, WAL mode), single-file database
- Vanilla frontend (no build step)

## Run locally

```bash
git clone https://github.com/linguohang39-web/xiaobai.git
cd xiaobai
npm install
cp .env.example .env   # edit .env and add at least one LLM API key
npm start              # http://localhost:3000 by default
```

After the first start, open `http://localhost:3000/app/setup.html` to create the admin account, then register a user and create a companion. See [.env.example](./.env.example) for configuration, and [deploy/DEPLOY_ALIYUN.md](./deploy/DEPLOY_ALIYUN.md) for cloud deployment. Docker: `docker compose up -d`.

## Compliance

- **AI disclosure**: companions clearly identify as AI and never claim to be human.
- **18+ only**: registration requires age confirmation; companions under 18 cannot be created, and minor protection has no off switch.
- **Anti-addiction**: a rest reminder after roughly 2 hours of continuous chatting.
- **Crisis takeover**: self-harm and similar crises are handled by deterministic rules (not the LLM) with real help resources.
- **Data rights**: users can export and delete all of their data; exports exclude tokens and password hashes.
- Before operating publicly, fill in the operator information in the terms/privacy pages and comply with local laws and regulations.

## License

MIT — see [LICENSE](./LICENSE). Third-party dependencies and resources are credited in [ACKNOWLEDGMENTS.md](./ACKNOWLEDGMENTS.md).
