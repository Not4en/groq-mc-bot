# GroqAI Minecraft Bot

GroqAI is a Minecraft 1.21.4 survival bot built with Mineflayer. It can gather and craft items, mine, fight mobs, follow its owner, and respond to in-game chat commands using the Groq API

## Requirements

- Node.js with npm
- A Minecraft 1.21.4 server reachable from the machine running the bot
- A Groq API key

## Setup

1. Install the dependencies:

   ```sh
   npm install
   ```

2. Create `config.json` by copying the example:

   ```sh
   cp config.json.example config.json
   ```

3. Edit `config.json` for your server address, bot name, owner name, model, and other settings

4. Set your Groq API key in one of these ways:

   - Put it in `keys.json` (rename `keys.json.example` to `keys.json`) as `{"GROQCLOUD_API_KEY":"your-key"}`
   - Set the `GROQCLOUD_API_KEY` environment variable

   `keys.json` is ignored by Git. Do not share or commit your API key

5. Start the bot:

   ```sh
   node groq_bot.cjs
   ```

The included `install.sh` can also install dependencies and guide you through initial setup on Termux or Linux

## Configuration

`config.json.example` lists every supported setting. Copy it to `config.json`, then edit the values. The configuration file is JSON, so leave out comments and make sure strings use double quotes

| Setting                       | Purpose                                          |
|-------------------------------|--------------------------------------------------|
| `host`, `port`                | Minecraft server address                         |
| `username`, `version`         | Bot account name and Minecraft version           |
| `owner`                       | Player allowed to control the bot                |
| `model`, `groqUrl`            | Groq model and API endpoint                      |
| `thinkTimeout`, `tickTimeout` | Pathfinder work limits                           |
| `autoStart`                   | Start autonomous mode after joining              |
| `reconnectDelay`              | Delay before reconnect attempts, in milliseconds |

## Chat commands

The bot responds to commands such as `auto on`, `auto off`, `follow me`, `come here`, `stop`, `chop wood`, `mine stone`, `find diamonds`, `craft tools`, `smelt iron`, `kill mobs`, `pickup`, and `inv`

## Code layout

- `groq_bot.cjs` is the bot entry point
- `bot/config.cjs` loads `config.json` and the Groq API key
- `bot/chat.cjs` handles queued, rate-limited chat messages

## Credits

Created by NotRen. If you share, showcase, fork, or modify this project, attribution and a link to the `Not4en/groq-mc-bot` repository are appreciated.
