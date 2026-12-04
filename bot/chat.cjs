'use strict';

function createChat({ getBot, sleep, log }) {
  const queue = [];
  let busy = false;

  function say(msg) {
    const text = String(msg == null ? '' : msg).replace(/\s+/g, ' ').trim();
    if (!text) return;
    log('[say]', text);
    for (let i = 0; i < text.length; i += 200) {
      queue.push(text.slice(i, i + 200).replace(/^\/+/, ''));
    }
    pump();
  }

  async function pump() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        const message = queue.shift();
        try { getBot().chat(message); } catch (e) { /* ignore */ }
        await sleep(900); // Stay under Paper's chat-spam limit.
      }
    } finally { busy = false; }
  }

  return { say };
}

module.exports = { createChat };
