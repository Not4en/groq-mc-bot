# GroqAI — Autonomous Minecraft 1.21.4 Teammate
[![CI Check](https://github.com)](https://github.com)

![Minecraft](https://shields.io)
![License](https://shields.io)
![Platform](https://shields.io)

An autonomous Minecraft survival AI teammate built with **Mineflayer** and powered by **Groq / OpenAI LLM**. `GroqAI` plays alongside you like a real survival player—chopping wood, crafting and upgrading tools, smelting ores, mining diamonds, hunting mobs, eating food, and responding to natural in-game chat commands.

## Features
* **1-Click All-in-One Installer:** Automatically sets up a fresh offline PaperMC 1.21.4 server (unique world seed per user) with **ViaVersion** multi-version support.
* **Multi-Provider AI Support:** Works with both **Groq API keys (`gsk_...`)** and **OpenAI / Codex API keys (`sk-...`)**.
* **Autonomous Survival Brain:** Gathers resources, upgrades wooden → stone → iron gear, smelts raw ores, mines down for diamonds and other resources, equips armor, and eats food automatically.

## Important: API Key Setup
* This repository **does not** include an API key.
* Get a free **Groq API key (`gsk_...`)** from **://groq.com** (or use an **OpenAI API key (`sk-...`)** from **://openai.com**).
* Never share or commit your `keys.json` file publicly.

## Quick Install (Android Termux / Linux / Mac)
```bash
git clone https://github.com
cd groq-mc-bot
bash install.sh
```
When prompted, paste your API key (`gsk_...` or `sk-...`), wait for the server to boot, and join **`127.0.0.1`** in Minecraft (offline/cracked mode)!

## In-Game Chat Commands
* `auto on` / `auto off` — Toggle autonomous survival mode
* `follow me` / `come here` / `stop` — Movement control
* `chop wood` / `mine stone` / `find diamonds` — Gathering & mining
* `craft tools` / `smelt iron` — Tool progression & smelting
* `kill mobs` / `pickup` / `inv` — Combat & inventory

## Credits & License
Created by **Not4en** (`NotRen`) under the **MIT License**.  
If you showcase, fork, or modify this project in videos, servers, or repositories, **please give proper credit** and link back to **`://github.com`**.
