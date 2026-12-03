#!/bin/bash
pkg install nodejs-lts -y 2>/dev/null || true
npm install
if [ ! -f keys.json ]; then
  read -p "Paste your Groq API key (gsk_...): " KEY
  echo "{\"GROQCLOUD_API_KEY\": \"$KEY\"}" > keys.json
fi
echo "Starting GroqAI..."
node groq_bot.cjs
