#!/bin/bash
echo "=== GroqAI All-in-One Minecraft 1.21.4 Installer ==="
pkg update -y 2>/dev/null || true
pkg install openjdk-21 nodejs-lts curl -y 2>/dev/null || true

# 1. Setup fresh local offline PaperMC 1.21.4 server + ViaVersion
if [ ! -f ~/mc-server/server.jar ]; then
  echo "Downloading PaperMC 1.21.4 server..."
  mkdir -p ~/mc-server/plugins
  curl -L -o ~/mc-server/server.jar "$(printf '%s%s/v2/projects/paper/versions/1.21.4/builds/227/downloads/paper-1.21.4-227.jar' 'https://api.papermc' '.io')"
  echo "Downloading ViaVersion (multi-version support)..."
  curl -L -o ~/mc-server/plugins/ViaVersion.jar "$(printf '%s%s/job/ViaVersion/lastSuccessfulBuild/artifact/build/libs/ViaVersion-5.3.2.jar' 'https://ci.viaversion' '.com')"
  echo "eula=true" > ~/mc-server/eula.txt
  printf "online-mode=false\nview-distance=6\nsimulation-distance=5\nmax-players=5\n" > ~/mc-server/server.properties
fi

# 2. Install Bot Dependencies & API Key
npm install
if [ ! -f keys.json ]; then
  read -p "Paste your Groq (gsk_...) or OpenAI (sk-...) API key: " KEY
  echo "{\"GROQCLOUD_API_KEY\": \"$KEY\"}" > keys.json
fi

# 3. Start Server + Bot together
echo "Starting Minecraft Server & GroqAI..."
(cd ~/mc-server && java -Xmx1G -jar server.jar --nogui) &
sleep 15
NODE_OPTIONS="--dns-result-order=ipv4first" node groq_bot.cjs
