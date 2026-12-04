'use strict';

const fs = require('fs');
const path = require('path');

function loadConfig(rootDir) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, 'config.json'), 'utf8'));
}

function loadKey(rootDir) {
  try {
    const keys = JSON.parse(fs.readFileSync(path.join(rootDir, 'keys.json'), 'utf8'));
    if (keys.GROQCLOUD_API_KEY) return keys.GROQCLOUD_API_KEY;
  } catch (e) { /* fall through */ }
  return process.env.GROQCLOUD_API_KEY || null;
}

module.exports = { loadConfig, loadKey };
