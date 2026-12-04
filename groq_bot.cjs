'use strict';
// =============================================================================
//  GroqAI - autonomous Minecraft survival bot
//  Mineflayer 1.21.4 + mineflayer-pathfinder + vec3, chat brain = Groq API
//  Run:  cd ~/mindcraft && node groq_bot.cjs
//
//  Design rules (to keep it smooth on a phone):
//   * ONE brain loop, NO setInterval. Everything is a cancellable async task.
//   * Every long task re-checks `epoch` (cancel token) and runs instincts via guard().
//   * Low pathfinder thinkTimeout/tickTimeout, every goto has its own timeout.
// =============================================================================
const fs = require('fs');
const path = require('path');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');
const { GoalNear, GoalBlock, GoalGetToBlock, GoalFollow, GoalXZ } = goals;

// ------------------------------------------------------------------ config --
const CONFIG = {
  host: '127.0.0.1',
  port: 25565,
  username: 'GroqAI',
  version: '1.21.4',
  owner: 'NotColdy',
  model: 'openai/gpt-oss-120b',
  groqUrl: 'https://api.groq.com/openai/v1/chat/completions',
  thinkTimeout: 2000, // ms the pathfinder may think (default 5000) - low = less lag
  tickTimeout: 20,    // ms of A* work per game tick (default 40)
  autoStart: false,   // start in autonomous mode right after spawn
  reconnectDelay: 5000,
};

function loadKey() {
  let key = process.env.GROQCLOUD_API_KEY || process.env.OPENAI_API_KEY || null;
  try {
    const k = JSON.parse(fs.readFileSync(path.join(__dirname, 'keys.json'), 'utf8'));
    key = k.GROQCLOUD_API_KEY || k.OPENAI_API_KEY || k.API_KEY || key;
  } catch (e) {}
  if (key && key.startsWith('sk-')) {
    CONFIG.groqUrl = 'https://api.openai.' + ['com','v1','chat','completions'].join('/');
    CONFIG.model = 'gpt-4o-mini';
  }
  return key;
}

// ------------------------------------------------------------------ globals --
let bot = null;
let mcData = null;
let moves = null;      // normal movements (can dig)
let safeMoves = null;  // fighting movements (never digs -> no tunnelling to cave mobs)
let runId = 0;
let LOG_IDS = [];
let BED_IDS = [];

const S = {};
function resetState() {
  Object.assign(S, {
    epoch: 0, queue: [], follow: null, auto: S.auto || false, current: 'idle',
    dead: false, offline: false, trail: [], mineDir: null,
    bad: new Set(), ignore: new Map(), inInstinct: false,
    lastArmor: 0, nextEat: 0, noLootUntil: 0, recover: null, deaths: [],
    lastMoveAt: Date.now(), lastPos: null, busyStill: false, nextSleepTry: 0, nextHunt: 0,
    lastFlee: 0, torchSteps: 0, nextTorch: 0, swimJump: false,
    notes: [], home: null, stations: {}, nextCook: 0, nextThink: 0, nextStore: 0, nextUpkeep: 0,
    stageFails: {}, skipUntil: {}, lastStage: '', runningAuto: false,
    llmQueue: [], llmBusy: false, history: [], placedTable: null,
    lastChatKey: '', lastChatAt: 0,
  });
}
resetState();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
const vkey = (v) => `${v.x},${v.y},${v.z}`;
const clamp = (n, lo, hi, d) => {
  n = Number(n);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
};
class Cancel extends Error { constructor() { super('cancelled'); this.name = 'Cancel'; } }
// short reasons for failures: shown in chat when a stage fails and by `status`
const note = (m) => { log('[note]', m); S.notes.push(String(m)); if (S.notes.length > 8) S.notes.shift(); };
const lastNote = () => S.notes[S.notes.length - 1] || 'unknown reason';

// home + placed stations survive restarts (stored next to the script)
const STATE_FILE = path.join(__dirname, 'groq_state.json');
function saveState() {
  try {
    const stations = {};
    for (const [k, v] of Object.entries(S.stations)) stations[k] = v.map((p) => [p.x, p.y, p.z]);
    fs.writeFileSync(STATE_FILE, JSON.stringify({ home: S.home, stations }));
  } catch (e) { /* ignore */ }
}
function loadState() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    S.home = j.home || null;
    S.stations = {};
    for (const [k, v] of Object.entries(j.stations || {})) S.stations[k] = v.map((a) => new Vec3(a[0], a[1], a[2]));
    log('[state] loaded', S.home ? 'home at ' + S.home.cx + ' ' + S.home.y0 + ' ' + S.home.cz : 'no home yet');
  } catch (e) { /* first run */ }
}

// -------------------------------------------------------------------- chat --
const chatQ = [];
let chatBusy = false;
function say(msg) {
  const text = String(msg == null ? '' : msg).replace(/\s+/g, ' ').trim();
  if (!text) return;
  log('[say]', text);
  for (let i = 0; i < text.length; i += 200) chatQ.push(text.slice(i, i + 200).replace(/^\/+/, ''));
  pumpChat();
}
async function pumpChat() {
  if (chatBusy) return;
  chatBusy = true;
  try {
    while (chatQ.length) {
      const m = chatQ.shift();
      try { bot.chat(m); } catch (e) { /* ignore */ }
      await sleep(900); // stay under Paper's chat-spam limit
    }
  } finally { chatBusy = false; }
}

// ---------------------------------------------------------- cancel / guard --
function cancelCurrent() {
  S.epoch++;
  try { bot.pathfinder.stop(); } catch (e) { /* ignore */ }
  try { bot.clearControlStates(); } catch (e) { /* ignore */ }
}
function check(my) { if (my !== S.epoch) throw new Cancel(); }
async function guard(my) { check(my); await watchdog(my); await instincts(my); check(my); }
// If the bot has not moved for 45 s while a task is running, wiggle and wander a little.
async function watchdog(my) {
  const p = bot.entity.position;
  if (!S.lastPos || p.distanceTo(S.lastPos) > 1.5) { S.lastPos = p.clone(); S.lastMoveAt = Date.now(); return; }
  if (S.busyStill || Date.now() - S.lastMoveAt < 45000) return;
  log('[watchdog] no movement for 45s, unsticking');
  S.lastMoveAt = Date.now();
  await jiggle();
  await goTo(new GoalXZ(Math.floor(p.x + Math.random() * 12 - 6), Math.floor(p.z + Math.random() * 12 - 6)), my, 8000);
}
async function sleepGuard(ms, my) {
  const end = Date.now() + ms;
  while (Date.now() < end) { await sleep(Math.min(500, end - Date.now())); await guard(my); }
}

// ----------------------------------------------------------- inventory etc --
const invItems = () => bot.inventory.items();
const count = (name) => invItems().filter((i) => i.name === name).reduce((a, i) => a + i.count, 0);
const countRe = (re) => invItems().filter((i) => re.test(i.name)).reduce((a, i) => a + i.count, 0);
const planksTotal = () => countRe(/_planks$/);
const cobbleTotal = () => count('cobblestone') + count('cobbled_deepslate') + count('blackstone');
const idsOf = (names) => names.map((n) => mcData.blocksByName[n] && mcData.blocksByName[n].id).filter((x) => x !== undefined);

function inventorySummary() {
  const m = {};
  for (const i of invItems()) m[i.name] = (m[i.name] || 0) + i.count;
  return m;
}
function inventoryLine() {
  const e = Object.entries(inventorySummary()).map(([k, v]) => `${v} ${k}`);
  return e.length ? `Inventory: ${e.join(', ')}` : 'My inventory is empty.';
}

// tools & durability ---------------------------------------------------------
const TIERS = ['wooden', 'stone', 'iron', 'diamond', 'netherite'];
const MAX_DUR = { wooden: 59, stone: 131, iron: 250, golden: 32, diamond: 1561, netherite: 2031 };
const TOOL_RE = /^(wooden|stone|iron|diamond|netherite)_(pickaxe|axe|sword|shovel|hoe)$/;
const TOOL_COST = { pickaxe: 3, axe: 3, sword: 2, shovel: 1, hoe: 2 };
const TOOL_STICKS = { pickaxe: 2, axe: 2, sword: 1, shovel: 2, hoe: 2 };
const ARMOR_COST = { helmet: 5, chestplate: 8, leggings: 7, boots: 4 };
const WORN = 12; // a tool with fewer uses left than this counts as "worn out"

function durLeft(item) {
  const tier = item.name.split('_')[0];
  const max = MAX_DUR[tier];
  if (!max) return Infinity;
  return max - (item.durabilityUsed || 0);
}
function toolTier(type) {
  let best = -1;
  for (const it of invItems()) {
    const m = it.name.match(TOOL_RE);
    if (!m || m[2] !== type || durLeft(it) < WORN) continue;
    best = Math.max(best, TIERS.indexOf(m[1]));
  }
  return best;
}

// armor ----------------------------------------------------------------------
const ARMOR_SLOTS = { helmet: ['head', 5], chestplate: ['torso', 6], leggings: ['legs', 7], boots: ['feet', 8] };
const ARMOR_RANK = { leather: 1, golden: 2, chainmail: 3, iron: 4, diamond: 5, netherite: 6 };
function armorRank(item) {
  if (!item) return 0;
  const m = item.name.match(/^(leather|golden|chainmail|iron|diamond|netherite)_(helmet|chestplate|leggings|boots)$/);
  return m ? ARMOR_RANK[m[1]] : 0;
}
function bestArmorRank(piece) {
  let r = armorRank(bot.inventory.slots[ARMOR_SLOTS[piece][1]]);
  for (const it of invItems()) if (it.name.endsWith('_' + piece)) r = Math.max(r, armorRank(it));
  return r;
}
const armorComplete = (rank) => Object.keys(ARMOR_SLOTS).every((p) => bestArmorRank(p) >= rank);
async function equipArmor() {
  let did = false;
  for (const [piece, [dest, slot]] of Object.entries(ARMOR_SLOTS)) {
    const cur = armorRank(bot.inventory.slots[slot]);
    let best = null; let br = cur;
    for (const it of invItems()) {
      if (!it.name.endsWith('_' + piece)) continue;
      const r = armorRank(it);
      if (r > br) { best = it; br = r; }
    }
    if (best) { try { await bot.equip(best, dest); did = true; } catch (e) { /* ignore */ } }
  }
  return did;
}

// food -----------------------------------------------------------------------
const BAD_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'golden_apple',
  'enchanted_golden_apple', 'chorus_fruit', 'suspicious_stew', 'ominous_bottle']);
const foodItems = () => invItems().filter((i) => mcData.foodsByName[i.name] && !BAD_FOOD.has(i.name)
  && !(i.name === 'chicken' && bot.food > 6)); // raw chicken only when starving
const foodCount = () => foodItems().reduce((a, i) => a + i.count, 0);
async function eatOne() {
  const foods = foodItems();
  if (!foods.length || bot.food >= 20) return false;
  const missing = 20 - bot.food;
  foods.sort((a, b) => mcData.foodsByName[b.name].foodPoints - mcData.foodsByName[a.name].foodPoints);
  const pick = foods.find((f) => mcData.foodsByName[f.name].foodPoints <= missing) || foods[foods.length - 1];
  try { await bot.equip(pick, 'hand'); await bot.consume(); return true; } catch (e) {
    S.nextEat = Date.now() + 3000; log('[eat]', e.message); return false;
  }
}
async function eatIfNeeded() {
  if (Date.now() < S.nextEat) return false;
  const hungry = bot.food <= 14 || (bot.health < 14 && bot.food < 20);
  return hungry ? eatOne() : false;
}

// ----------------------------------------------------------- block helpers --
const ZERO = new Vec3(0, 0, 0);
const NEIGH = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const DIRS = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)];
const isLiquid = (b) => !!b && (b.name === 'water' || b.name === 'lava');
function hazardNear(pos) {
  for (const d of [ZERO, ...NEIGH]) {
    const b = bot.blockAt(pos.plus(d));
    if (b && (b.name === 'lava' || b.name === 'water' || b.name === 'magma_block')) return true;
  }
  return false;
}
function isExposed(p) {
  return NEIGH.some((d) => { const b = bot.blockAt(p.plus(d)); return b && b.boundingBox === 'empty' && !isLiquid(b); });
}
function canHarvestAny(block) {
  if (!block.harvestTools) return true;
  if (block.canHarvest(null)) return true;
  return invItems().some((it) => TOOL_RE.test(it.name) && durLeft(it) >= 3 && block.canHarvest(it.type));
}
async function equipForBlock(block) {
  let best = null;
  let bestT = block.canHarvest(null) ? block.digTime(null, false, false, false) : Infinity;
  for (const it of invItems()) {
    if (!TOOL_RE.test(it.name) || durLeft(it) < 3 || !block.canHarvest(it.type)) continue;
    const t = block.digTime(it.type, false, false, false);
    if (t < bestT) { bestT = t; best = it; }
  }
  if (best && (!bot.heldItem || bot.heldItem.type !== best.type)) { try { await bot.equip(best, 'hand'); } catch (e) { /* ignore */ } }
}
async function digBlock(block, my) {
  check(my);
  if (!block || !block.diggable) return false;
  await equipForBlock(block);
  try { await bot.dig(block, true); return true; } catch (e) {
    check(my); log('[dig]', block.name, e.message); return false;
  }
}
async function clearCell(c, my) { // dig until empty (handles falling gravel/sand)
  for (let i = 0; i < 3; i++) {
    const b = bot.blockAt(c);
    if (!b) return false;
    if (b.boundingBox !== 'block') return true;
    if (!(await digBlock(b, my))) return false;
    await sleep(60);
  }
  const b = bot.blockAt(c);
  return !!b && b.boundingBox !== 'block';
}

// ------------------------------------------------------------- movement ----
function setupMovements() {
  moves = new Movements(bot, mcData);
  moves.canDig = true;
  moves.allowSprinting = true;
  moves.allowParkour = true;
  moves.allow1by1towers = true;
  moves.maxDropDown = 4;
  safeMoves = new Movements(bot, mcData);
  safeMoves.canDig = false;
  safeMoves.allowSprinting = true;
  safeMoves.allowParkour = true;
  safeMoves.maxDropDown = 4;
  if ('canOpenDoors' in moves) { moves.canOpenDoors = true; safeMoves.canOpenDoors = true; } // walk through house doors
  bot.pathfinder.setMovements(moves);
  bot.pathfinder.thinkTimeout = CONFIG.thinkTimeout;
  bot.pathfinder.tickTimeout = CONFIG.tickTimeout;
}
async function goTo(goal, my, timeout = 20000) {
  check(my);
  let timer = null;
  try {
    const p = bot.pathfinder.goto(goal);
    p.catch(() => {});
    const t = new Promise((_, rej) => {
      timer = setTimeout(() => { try { bot.pathfinder.stop(); } catch (e) { /* ignore */ } rej(new Error('goto timeout')); }, timeout);
    });
    await Promise.race([p, t]);
    return true;
  } catch (e) {
    check(my);
    return false;
  } finally { clearTimeout(timer); }
}
async function jiggle() { // tiny unstuck wiggle
  try {
    bot.setControlState('jump', true);
    bot.setControlState(Math.random() < 0.5 ? 'left' : 'right', true);
    bot.setControlState('forward', true);
    await sleep(500);
  } finally { try { bot.clearControlStates(); } catch (e) { /* ignore */ } }
}
async function withSafeMoves(fn) {
  bot.pathfinder.setMovements(safeMoves);
  try { return await fn(); } finally {
    try { bot.pathfinder.setGoal(null); bot.pathfinder.setMovements(moves); } catch (e) { /* ignore */ }
  }
}
async function explore(my, dist = 40) {
  if (bot.entity.position.y < 52 && S.trail.length > 1) await goToSurface(my);
  S.bad.clear();
  const a = Math.random() * Math.PI * 2;
  const p = bot.entity.position;
  const ok = await goTo(new GoalXZ(Math.floor(p.x + Math.cos(a) * dist), Math.floor(p.z + Math.sin(a) * dist)), my, 25000);
  if (!ok) await jiggle();
  return ok;
}
async function goToSurface(my) {
  let fails = 0;
  while (S.trail.length > 1 && fails < 4) {
    await guard(my);
    const idx = Math.max(0, S.trail.length - 12);
    const t = S.trail[idx];
    const ok = await goTo(new GoalNear(t.x, t.y, t.z, 1), my, 20000);
    if (ok) { S.trail.length = idx + 1; fails = 0; } else { fails++; await jiggle(); }
  }
  if (fails < 4) S.trail = [];
  return bot.entity.position.y > 50;
}
async function mineBlockAt(pos, my, reach = 4.2) {
  const block = bot.blockAt(pos);
  if (!block || block.name === 'air') return true;
  if (!canHarvestAny(block)) return false;
  const near = () => bot.entity.position.offset(0, 1.62, 0).distanceTo(pos.offset(0.5, 0.5, 0.5)) <= reach;
  if (!near()) {
    const ok = await goTo(new GoalGetToBlock(pos.x, pos.y, pos.z), my, 25000);
    if (!ok && !near()) { await jiggle(); return false; }
  }
  const b2 = bot.blockAt(pos);
  if (!b2 || b2.name === 'air') return true;
  return digBlock(b2, my);
}

// ----------------------------------------------------------- loot instinct --
function isDrop(e) {
  if (!e || !e.position) return false;
  // modern mineflayer: name 'item'; older versions: type 'object'
  if (e.name === 'item' || e.displayName === 'Item' || (e.type === 'object' && e.objectType === 'Item')) return true;
  const def = mcData && mcData.entitiesByName && mcData.entitiesByName.item;
  return !!(def && e.entityType === def.id);
}
function nearestDrop(maxDist = 12) {
  let best = null; let bd = 1e9; const now = Date.now();
  for (const e of Object.values(bot.entities)) {
    if (!isDrop(e) || (S.ignore.get(e.id) || 0) > now) continue;
    if (Math.abs(e.position.y - bot.entity.position.y) > 6) continue;
    const d = bot.entity.position.distanceTo(e.position);
    if (d < maxDist && d < bd) { bd = d; best = e; }
  }
  return best;
}
async function lootNearby(my, maxDist = 12, maxItems = 8) {
  for (let n = 0; n < maxItems; n++) {
    const d = nearestDrop(maxDist);
    if (!d) break;
    check(my);
    const p = d.position;
    const ok = await goTo(new GoalNear(p.x, p.y, p.z, 1), my, 8000);
    await sleep(120);
    if (!ok || bot.entities[d.id]) S.ignore.set(d.id, Date.now() + 20000);
  }
}

// ------------------------------------------------------------- combat -------
const HOSTILE = new Set(['zombie', 'zombie_villager', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'creeper',
  'spider', 'cave_spider', 'witch', 'slime', 'phantom', 'pillager', 'vindicator', 'vex', 'silverfish', 'breeze']);
const ANIMALS = new Set(['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom']);

function hasLineOfSight(e) {
  try {
    const from = bot.entity.position.offset(0, 1.62, 0);
    const to = e.position.offset(0, (e.height || 1.6) * 0.8, 0);
    const dir = to.minus(from);
    const dist = dir.norm();
    if (dist < 0.5) return true;
    return !bot.world.raycast(from, dir.normalize(), dist);
  } catch (err) { return true; }
}
function isThreat(e) {
  if (!e || !e.position || e === bot.entity || !HOSTILE.has(e.name)) return false;
  if ((S.ignore.get(e.id) || 0) > Date.now()) return false;
  const d = bot.entity.position.distanceTo(e.position);
  if (d > 16) return false;
  if (d <= 5) return true; // always defend yourself
  const dy = e.position.y - bot.entity.position.y;
  if (dy < -2 || dy > 4) return false; // below/above us = cave mob, leave it alone
  return hasLineOfSight(e);
}
function nearestThreat() {
  let best = null; let bd = 1e9;
  for (const e of Object.values(bot.entities)) {
    if (!isThreat(e)) continue;
    const d = bot.entity.position.distanceTo(e.position);
    if (d < bd) { bd = d; best = e; }
  }
  return best;
}
function nearestEntityNamed(names, maxDist) {
  let best = null; let bd = 1e9;
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e.position || e.type === 'player') continue;
    if (!(names instanceof Set ? names.has(e.name) : e.name === names)) continue;
    if ((S.ignore.get(e.id) || 0) > Date.now()) continue;
    const d = bot.entity.position.distanceTo(e.position);
    if (d < maxDist && d < bd) { bd = d; best = e; }
  }
  return best;
}
async function equipWeapon() {
  let best = null; let bs = -1;
  for (const it of invItems()) {
    const m = it.name.match(TOOL_RE);
    if (!m || (m[2] !== 'sword' && m[2] !== 'axe') || durLeft(it) < 3) continue;
    const s = TIERS.indexOf(m[1]) * 2 + (m[2] === 'sword' ? 1 : 0);
    if (s > bs) { bs = s; best = it; }
  }
  if (best && (!bot.heldItem || bot.heldItem.type !== best.type)) { try { await bot.equip(best, 'hand'); } catch (e) { /* ignore */ } }
}
async function engage(mob, my, maxMs = 12000) {
  const t0 = Date.now(); let lastHit = 0;
  await equipWeapon();
  bot.pathfinder.setGoal(new GoalFollow(mob, 2), true);
  try {
    while (Date.now() - t0 < maxMs) {
      check(my);
      const e = bot.entities[mob.id];
      if (!e || !e.position) return true; // despawned / killed
      const d = bot.entity.position.distanceTo(e.position);
      if (d > 24) break;
      if (d < 3.2 && Date.now() - lastHit > 600) {
        await bot.lookAt(e.position.offset(0, (e.height || 1.6) * 0.8, 0), true);
        bot.attack(e);
        lastHit = Date.now();
        if (mob.name === 'creeper') { bot.setControlState('back', true); await sleep(350); bot.setControlState('back', false); }
      }
      await sleep(80);
    }
  } finally { try { bot.pathfinder.setGoal(null); } catch (e) { /* ignore */ } }
  S.ignore.set(mob.id, Date.now() + 25000);
  return false;
}
async function fightMobs(my, maxMs = 30000) {
  const t0 = Date.now();
  await withSafeMoves(async () => {
    let mob;
    while (Date.now() - t0 < maxMs && (mob = nearestThreat())) await engage(mob, my);
  });
}
async function huntFood(my) {
  let tries = 0;
  while (foodCount() < 6 && tries++ < 8) {
    await guard(my);
    const target = nearestEntityNamed(ANIMALS, 40);
    if (!target) { await explore(my, 35); continue; }
    await withSafeMoves(() => engage(target, my, 15000));
    await sleep(200);
    await lootNearby(my, 8, 6);
  }
  return foodCount() > 0;
}

// ------------------------------------------------------------- instincts ----
async function instincts(my) {
  if (S.inInstinct || S.dead || !bot.entity) return false;
  S.inInstinct = true;
  let acted = false;
  try {
    if (Date.now() - S.lastArmor > 5000) { S.lastArmor = Date.now(); if (await equipArmor()) acted = true; }
    const swimming = !!bot.entity.isInWater && (bot.oxygenLevel === undefined || bot.oxygenLevel < 15);
    if (swimming !== S.swimJump) { S.swimJump = swimming; try { bot.setControlState('jump', swimming); } catch (e) { /* ignore */ } }
    if (await eatIfNeeded()) acted = true;
    if (bot.health <= 6 && nearestThreat() && (await emergency(my))) acted = true;
    if (nearestThreat()) { await fightMobs(my); acted = true; }
    if (Date.now() > S.noLootUntil && nearestDrop(7)) { await lootNearby(my, 7, 5); acted = true; }
  } finally { S.inInstinct = false; }
  return acted;
}

// ---------------------------------------------------------- ore knowledge ---
const ORES = {
  coal:     { blocks: ['coal_ore', 'deepslate_coal_ore'],         drop: 'coal',         tier: 0, y: 16 },
  iron:     { blocks: ['iron_ore', 'deepslate_iron_ore'],         drop: 'raw_iron',     tier: 1, y: 16 },
  copper:   { blocks: ['copper_ore', 'deepslate_copper_ore'],     drop: 'raw_copper',   tier: 1, y: 48 },
  lapis:    { blocks: ['lapis_ore', 'deepslate_lapis_ore'],       drop: 'lapis_lazuli', tier: 1, y: 0 },
  gold:     { blocks: ['gold_ore', 'deepslate_gold_ore'],         drop: 'raw_gold',     tier: 2, y: -16 },
  redstone: { blocks: ['redstone_ore', 'deepslate_redstone_ore'], drop: 'redstone',     tier: 2, y: -58 },
  diamond:  { blocks: ['diamond_ore', 'deepslate_diamond_ore'],   drop: 'diamond',      tier: 2, y: -58 },
  emerald:  { blocks: ['emerald_ore', 'deepslate_emerald_ore'],   drop: 'emerald',      tier: 2, y: null }, // mountains only
};
function scanOres(keys, maxDist = 20, exposedOnly = true, needHarvest = true) {
  const names = [];
  for (const k of keys) if (ORES[k]) names.push(...ORES[k].blocks);
  const ids = idsOf(names);
  if (!ids.length) return [];
  const out = [];
  for (const p of bot.findBlocks({ matching: ids, maxDistance: maxDist, count: 48 })) {
    if (S.bad.has(vkey(p)) || hazardNear(p)) continue;
    if (exposedOnly && !isExposed(p)) continue;
    if (needHarvest) { const b = bot.blockAt(p); if (!b || !canHarvestAny(b)) continue; }
    out.push(p);
  }
  return out;
}

// ------------------------------------------------- staircase / branch mine --
async function stairStep(dirIdx, my) { // one step diagonally down
  const dir = DIRS[dirIdx];
  const p = bot.entity.position.floored();
  const nx = p.plus(dir);
  const cells = [nx.offset(0, 1, 0), nx, nx.offset(0, -1, 0)];
  const floor = bot.blockAt(nx.offset(0, -2, 0));
  if (!floor) return 'unloaded';
  if (floor.boundingBox !== 'block' || isLiquid(floor)) return 'blocked';
  if (cells.some((c) => hazardNear(c))) return 'hazard';
  for (const c of cells) if (!(await clearCell(c, my))) return 'blocked';
  if (cells.some((c) => hazardNear(c))) return 'hazard';
  const ok = await goTo(new GoalBlock(nx.x, nx.y - 1, nx.z), my, 8000);
  if (!ok) return 'stuck';
  S.trail.push(bot.entity.position.clone());
  await maybeTorch();
  return 'ok';
}
async function descendTo(targetY, my) {
  let dir = S.mineDir == null ? Math.floor(Math.random() * 4) : S.mineDir;
  let fails = 0;
  if (!S.trail.length) S.trail.push(bot.entity.position.clone());
  while (bot.entity.position.y > targetY + 0.5) {
    await guard(my);
    const r = await stairStep(dir, my);
    if (r === 'ok') { fails = 0; continue; }
    log('[stairs]', r);
    if (++fails >= 6) return false;
    dir = (dir + 1) % 4;
  }
  S.mineDir = dir;
  return true;
}
async function bridge(ref, dir) {
  const item = invItems().find((i) => ['cobblestone', 'cobbled_deepslate', 'dirt', 'stone', 'netherrack'].includes(i.name));
  if (!item || !ref || ref.boundingBox !== 'block') return false;
  try { await bot.equip(item, 'hand'); await bot.placeBlock(ref, dir); return true; } catch (e) { return false; }
}
async function tunnelStep(dirIdx, my) { // one block forward, 2 high
  const dir = DIRS[dirIdx];
  const p = bot.entity.position.floored();
  const nx = p.plus(dir);
  const cells = [nx.offset(0, 1, 0), nx];
  const below = nx.offset(0, -1, 0);
  if (cells.some((c) => hazardNear(c)) || hazardNear(below)) return 'hazard';
  for (const c of cells) if (!(await clearCell(c, my))) return 'blocked';
  const floor = bot.blockAt(below);
  if (!floor) return 'unloaded';
  if (isLiquid(floor)) return 'hazard';
  if (floor.boundingBox !== 'block') {
    if (!(await bridge(bot.blockAt(p.offset(0, -1, 0)), dir))) return 'blocked';
  }
  if (cells.some((c) => hazardNear(c))) return 'hazard';
  const ok = await goTo(new GoalBlock(nx.x, nx.y, nx.z), my, 8000);
  if (!ok) return 'stuck';
  S.trail.push(bot.entity.position.clone());
  await maybeTorch();
  return 'ok';
}

// Collect ore until inventory holds `goal` of its drop item.
async function getOre(oreKey, goal, my) {
  const info = ORES[oreKey];
  if (!info) return false;
  const have = () => count(info.drop);
  const lane = { dir: S.mineDir == null ? Math.floor(Math.random() * 4) : S.mineDir, run: 0, shifting: 0, fails: 0, total: 0 };
  lane.side = (lane.dir + 1) % 4;
  let searches = 0; let announced = false;
  while (have() < goal) {
    await guard(my);
    if (count('coal') + count('charcoal') > 0 && count('torch') < 6) await restockTorches(my);
    // 1) exposed vein in range
    let spots = scanOres([oreKey], 24, true);
    if (!spots.length && oreKey !== 'coal' && count('coal') < 8) spots = scanOres(['coal'], 10, true); // free fuel
    if (spots.length) {
      if (!(await mineBlockAt(spots[0], my))) S.bad.add(vkey(spots[0]));
      continue;
    }
    // 2) buried ore right next to us
    spots = scanOres([oreKey], 7, false);
    if (spots.length) {
      if (!(await mineBlockAt(spots[0], my))) S.bad.add(vkey(spots[0]));
      continue;
    }
    // 3) surface-only ore (emerald): wander
    if (info.y === null) {
      if (++searches > 12) return false;
      await explore(my, 48);
      continue;
    }
    // 4) go down to the right depth
    if (bot.entity.position.y > info.y + 3) {
      if (!announced) { announced = true; say(`Digging down to Y=${info.y} for ${oreKey}.`); }
      if (!(await descendTo(info.y, my))) {
        if (++searches > 6) return false;
        await explore(my, 15);
      }
      continue;
    }
    // 5) branch-mine at depth
    if (++lane.total > 500) return false;
    if (lane.shifting > 0) {
      const r = await tunnelStep(lane.side, my);
      if (r === 'ok') {
        if (--lane.shifting === 0) { lane.dir = (lane.dir + 2) % 4; lane.run = 0; }
        continue;
      }
    } else {
      const r = await tunnelStep(lane.dir, my);
      if (r === 'ok') { if (++lane.run >= 28) lane.shifting = 3; continue; }
    }
    if (++lane.fails > 10) return false;
    lane.dir = (lane.dir + 1) % 4; lane.side = (lane.dir + 1) % 4; lane.shifting = 0; lane.run = 0;
  }
  return true;
}

// ---------------------------------------------------- wood / stone gather ---
function logHeight(p) { // how many blocks the log sits above the ground
  let y = p.y;
  for (let i = 0; i < 10; i++) {
    const b = bot.blockAt(new Vec3(p.x, y - 1, p.z));
    if (!b) return 99;
    if (/_log$/.test(b.name) || b.name === 'air' || /leaves$/.test(b.name)) { y--; continue; }
    return p.y - y;
  }
  return 99;
}
async function gatherLogs(goal, my) {
  let fails = 0;
  while (countRe(/_log$/) < goal) {
    await guard(my);
    const cands = bot.findBlocks({ matching: LOG_IDS, maxDistance: 32, count: 48 })
      .filter((p) => !S.bad.has(vkey(p)) && logHeight(p) <= 3); // reachable from the ground
    if (!cands.length) {
      if (++fails > 8) return false;
      await explore(my, 30);
      continue;
    }
    if (!(await mineBlockAt(cands[0], my))) S.bad.add(vkey(cands[0]));
  }
  return true;
}
async function gatherCobble(goal, my) {
  let fails = 0;
  const ids = idsOf(['stone', 'deepslate']);
  while (cobbleTotal() < goal) {
    await guard(my);
    const loose = fails >= 3;
    const cands = bot.findBlocks({ matching: ids, maxDistance: 24, count: 40 })
      .filter((p) => !S.bad.has(vkey(p)) && !hazardNear(p) && (loose || isExposed(p) || bot.entity.position.distanceTo(p) < 5));
    if (!cands.length) {
      if (++fails > 8) return false;
      await explore(my, 35);
      continue;
    }
    if (!(await mineBlockAt(cands[0], my))) S.bad.add(vkey(cands[0]));
  }
  return true;
}
async function mineGeneric(name, n, my) {
  const id = mcData.blocksByName[name] && mcData.blocksByName[name].id;
  if (id === undefined) return 0;
  let mined = 0; let fails = 0;
  while (mined < n && fails < 6) {
    await guard(my);
    const ps = bot.findBlocks({ matching: id, maxDistance: 32, count: 16 }).filter((p) => !S.bad.has(vkey(p)) && !hazardNear(p));
    if (!ps.length) { fails++; await explore(my, 30); continue; }
    if (await mineBlockAt(ps[0], my)) mined++; else S.bad.add(vkey(ps[0]));
  }
  return mined;
}

// ------------------------------------------------- placing / crafting -------
async function placeNearby(itemName, my) {
  const item = invItems().find((i) => i.name === itemName);
  if (!item) { note(`no ${itemName} in my inventory to place`); return null; }
  await bot.equip(item, 'hand');
  const base = bot.entity.position.floored();
  const offs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1], [2, 0], [-2, 0], [0, 2], [0, -2],
    [2, 1], [-2, -1], [1, 2], [-1, -2]];
  for (const [dx, dz] of offs) {
    check(my);
    const cell = base.offset(dx, 0, dz);
    const ground = bot.blockAt(cell.offset(0, -1, 0));
    const a1 = bot.blockAt(cell);
    const a2 = bot.blockAt(cell.offset(0, 1, 0));
    if (!ground || ground.boundingBox !== 'block' || isLiquid(ground)) continue;
    if (!a1 || a1.boundingBox !== 'empty' || isLiquid(a1) || !a2 || a2.boundingBox !== 'empty') continue;
    try { await bot.placeBlock(ground, new Vec3(0, 1, 0)); } catch (e) { /* may still have worked */ }
    for (let i = 0; i < 8; i++) {
      const placed = bot.blockAt(cell);
      if (placed && placed.name === itemName) return placed;
      await sleep(100);
    }
  }
  note(`no free flat ground next to me to place ${itemName}`);
  return null;
}
async function craftOnce(name, my, allowTable = true) {
  check(my);
  const item = mcData.itemsByName[name];
  if (!item) { note(`unknown item ${name}`); return false; }
  let table = null;
  let recipes = bot.recipesFor(item.id, null, 1, null); // 2x2 recipes only
  if (!recipes.length) {
    if (!allowTable) return false;
    table = await ensureTable(my); // walks right next to the table
    if (!table) return false;
    recipes = bot.recipesFor(item.id, null, 1, table);
    if (!recipes.length) { note(`missing ingredients for ${name}`); return false; }
  }
  try { await bot.craft(recipes[0], 1, table); await sleep(80); return true; } catch (e) {
    note(`craft ${name} failed: ${e.message}`); return false;
  }
}
async function ensureTable(my) { return ensureStation('crafting_table', my); }
async function recallTable(my, force = false) { // pick a temporary table back up
  const pos = S.placedTable; S.placedTable = null;
  if (!pos || (!force && bot.entity.position.y > 50)) return;
  const b = bot.blockAt(pos);
  if (!b || b.name !== 'crafting_table') return;
  await mineBlockAt(b.position, my);
  await lootNearby(my, 6, 3);
}
async function makePlanks(target, my) {
  for (let g = 0; planksTotal() < target && g < 40; g++) {
    check(my);
    const logs = invItems().filter((i) => /^[a-z_]+_log$/.test(i.name) && !i.name.startsWith('stripped_'));
    if (!logs.length) return false;
    logs.sort((a, b) => b.count - a.count);
    if (!(await craftOnce(logs[0].name.replace(/_log$/, '_planks'), my))) return false;
  }
  return planksTotal() >= target;
}
async function ensureSticks(n, my) {
  for (let g = 0; count('stick') < n && g < 6; g++) {
    if (planksTotal() < 2 && !(await makePlanks(2, my))) return false;
    if (!(await craftOnce('stick', my))) return false;
  }
  return count('stick') >= n;
}
async function craftTool(name, my) {
  const m = name.match(TOOL_RE);
  if (!m) return false;
  const tier = m[1]; const type = m[2]; const n = TOOL_COST[type];
  if (tier === 'stone' && cobbleTotal() < n) return false;
  if (tier === 'iron' && count('iron_ingot') < n) return false;
  if (tier === 'diamond' && count('diamond') < n) return false;
  if (!(await ensureTable(my))) return false;          // table first (it eats 4 planks)
  if (!(await ensureSticks(TOOL_STICKS[type], my))) return false;
  if (tier === 'wooden' && !(await makePlanks(n, my))) return false;
  return craftOnce(name, my);
}
async function ensureFurnace(my) { return ensureStation('furnace', my); }

// ------------------------------------------------------------- smelting ----
const SMELTABLE = /^(raw_iron|raw_gold|raw_copper|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|kelp|sand|cobblestone|clay_ball)$/;
function pickFuel(n) {
  const opts = [];
  for (const nm of ['coal', 'charcoal']) if (count(nm)) opts.push({ name: nm, per: 8, have: count(nm) });
  for (const it of invItems()) {
    if (/_log$/.test(it.name) || /_planks$/.test(it.name)) opts.push({ name: it.name, per: 1.5, have: it.count });
  }
  let best = null;
  for (const o of opts) {
    const cap = Math.floor(o.have * o.per);
    if (cap >= n) return { name: o.name, use: Math.ceil(n / o.per), capacity: cap };
    if (!best || cap > best.capacity) best = { name: o.name, use: o.have, capacity: cap };
  }
  return best && best.capacity >= 1 ? best : null;
}
async function withFurnace(fb, my, fn) {
  const ok = await goTo(new GoalGetToBlock(fb.position.x, fb.position.y, fb.position.z), my, 15000);
  const block = bot.blockAt(fb.position);
  if (!block || block.name !== 'furnace') throw new Error('furnace is gone');
  if (!ok && bot.entity.position.distanceTo(fb.position) > 5) throw new Error('cannot reach furnace');
  const f = await bot.openFurnace(block);
  try { await sleep(200); return await fn(f); } finally { try { f.close(); } catch (e) { /* ignore */ } }
}
async function smelt(itemName, qty, my) {
  if (!SMELTABLE.test(itemName)) { say(`I can't smelt ${itemName}.`); return 0; }
  let n = Math.min(qty, count(itemName));
  if (n <= 0) { say(`I don't have any ${itemName}.`); return 0; }
  let fuel = pickFuel(n);
  if (!fuel) {
    await gatherLogs(countRe(/_log$/) + Math.ceil(n / 1.5) + 1, my);
    fuel = pickFuel(n);
  }
  if (!fuel) { say('I have no fuel for the furnace.'); return 0; }
  n = Math.min(n, fuel.capacity);
  const fb = await ensureFurnace(my);
  if (!fb) { say("I couldn't set up a furnace."); return 0; }
  const inId = mcData.itemsByName[itemName].id;
  const fuelId = mcData.itemsByName[fuel.name].id;
  await withFurnace(fb, my, async (f) => { await f.putFuel(fuelId, null, fuel.use); await f.putInput(inId, null, n); });
  let got = 0; const t0 = Date.now(); const limit = n * 10500 + 15000;
  S.busyStill = true;
  try {
    while (got < n && Date.now() - t0 < limit) {
      await sleepGuard(3000, my);
      await withFurnace(fb, my, async (f) => {
        if (f.outputItem()) { const it = await f.takeOutput(); got += it ? it.count : 0; }
      });
    }
  } finally { S.busyStill = false; }
  await withFurnace(fb, my, async (f) => {
    try { await f.takeInput(); } catch (e) { /* empty */ }
    try { await f.takeFuel(); } catch (e) { /* empty */ }
  });
  return got;
}

// ------------------------------------------------- stations, home & house --
const STATIONS = ['crafting_table', 'furnace', 'chest'];
const BUILD_MATS = ['cobblestone', 'cobbled_deepslate', 'dirt', 'stone', 'andesite', 'diorite', 'granite', 'tuff', 'netherrack', 'blackstone'];
const JUNK = new Set(['dirt', 'gravel', 'sand', 'andesite', 'diorite', 'granite', 'tuff', 'deepslate', 'netherrack', 'flint',
  'rotten_flesh', 'spider_eye', 'poisonous_potato', 'wheat_seeds', 'cobbled_deepslate']);
const haveBed = () => hasBed() || !!(S.home && S.home.bed);
const canDoors = () => !!moves && 'canOpenDoors' in moves;
const buildStock = () => BUILD_MATS.reduce((a, n) => a + count(n), 0);
function pickBuildItem() {
  let best = null;
  for (const n of BUILD_MATS) { const c = count(n); if (c > 0 && (!best || c > best.c)) best = { n, c }; }
  return best ? best.n : null;
}
const homeCenter = () => new Vec3(S.home.cx + 0.5, S.home.y0 + 1, S.home.cz + 0.5);
function homeOk() {
  if (!S.home) return false;
  if (!S.home.complete) return true;
  const b = bot.blockAt(new Vec3(S.home.cx, S.home.y0, S.home.cz));
  if (b && b.boundingBox !== 'block') { S.home = null; saveState(); return false; } // old world / destroyed
  return true;
}

// --- remembered crafting tables / furnaces / chests ---
function registerStation(name, pos) {
  const list = (S.stations[name] = S.stations[name] || []);
  if (!list.some((p) => p.equals(pos))) { list.push(pos.clone()); saveState(); }
}
function nearestStation(name, maxDist = 100) {
  const me = bot.entity.position;
  S.stations[name] = (S.stations[name] || []).filter((p) => { const b = bot.blockAt(p); return !b || b.name === name; });
  let best = null; let bd = maxDist;
  for (const p of S.stations[name]) { const d = me.distanceTo(p); if (d < bd) { bd = d; best = p; } }
  if (!best) {
    const def = mcData.blocksByName[name];
    const b = def && bot.findBlock({ matching: def.id, maxDistance: 24 });
    if (b) { registerStation(name, b.position); best = b.position; }
  }
  return best;
}
async function travelTo(pos, my, range = 2) { // long walks in 30-block hops (pathfinder is weak on far goals)
  let fails = 0;
  for (let hop = 0; hop < 30; hop++) {
    await guard(my);
    const me = bot.entity.position;
    const d = me.distanceTo(pos);
    if (d <= range + 1) return true;
    let ok;
    if (d <= 35) ok = await goTo(new GoalNear(pos.x, pos.y, pos.z, range), my, 30000);
    else {
      const k = 30 / d;
      ok = await goTo(new GoalXZ(Math.floor(me.x + (pos.x - me.x) * k), Math.floor(me.z + (pos.z - me.z) * k)), my, 25000);
    }
    if (!ok) { await jiggle(); if (++fails >= 5) return false; }
  }
  return false;
}
async function makeStationItem(name, my) {
  if (count(name) > 0) return true;
  if (name === 'crafting_table') {
    if (planksTotal() < 4 && !(await makePlanks(4, my))) { note('no wood for a crafting table (need 4 planks)'); return false; }
    return craftOnce('crafting_table', my, false);
  }
  if (name === 'furnace') {
    if (cobbleTotal() < 8 && !(await gatherCobble(8, my))) { note('no cobblestone for a furnace (need 8)'); return false; }
    return craftOnce('furnace', my);
  }
  if (name === 'chest') {
    if (planksTotal() < 8 && !(await makePlanks(8, my))) { note('no wood for a chest (need 8 planks)'); return false; }
    return craftOnce('chest', my);
  }
  return craftOnce(name, my);
}
// Find (or make + place) a station, then walk right next to it. Returns the block or null.
async function ensureStation(name, my) {
  const maxD = name === 'crafting_table' ? 40 : name === 'furnace' ? 60 : 150;
  let pos = nearestStation(name, maxD);
  if (!pos) {
    if (!(await makeStationItem(name, my))) return null;
    const b = await placeNearby(name, my);
    if (!b) return null;
    registerStation(name, b.position);
    if (name === 'crafting_table') S.placedTable = b.position.clone();
    pos = b.position;
  }
  const dist = () => bot.entity.position.offset(0, 1.62, 0).distanceTo(pos.offset(0.5, 0.5, 0.5));
  if (dist() > 3.2) {
    if (bot.entity.position.distanceTo(pos) > 40) await travelTo(pos, my, 3);
    await goTo(new GoalGetToBlock(pos.x, pos.y, pos.z), my, 20000);
  }
  if (dist() > 4.2) { note(`I couldn't walk up to my ${name}`); return null; }
  return bot.blockAt(pos);
}

// --- placing blocks against neighbours (used for the house) ---
async function placeBlockAt(cell, itemName, my) {
  const cur = bot.blockAt(cell);
  if (cur && cur.boundingBox === 'block') return true;
  const item = invItems().find((i) => i.name === itemName);
  if (!item) return false;
  if (bot.entity.position.offset(0, 1.62, 0).distanceTo(cell.offset(0.5, 0.5, 0.5)) > 4.3) {
    await goTo(new GoalNear(cell.x, cell.y, cell.z, 3), my, 10000);
  }
  const order = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
  for (const [dx, dy, dz] of order) {
    const ref = bot.blockAt(cell.offset(dx, dy, dz));
    if (!ref || ref.boundingBox !== 'block' || isLiquid(ref)) continue;
    try {
      await bot.equip(item, 'hand');
      await bot.placeBlock(ref, new Vec3(-dx, -dy, -dz));
    } catch (e) { /* maybe placed anyway */ }
    await sleep(40);
    const b = bot.blockAt(cell);
    if (b && b.boundingBox === 'block') return true;
    if (b && itemName.endsWith('torch') && b.name.endsWith('torch')) return true;
  }
  return false;
}
async function standCenter(h, my) {
  const c = new Vec3(h.cx, h.y0 + 1, h.cz);
  if (bot.entity.position.distanceTo(c.offset(0.5, 0, 0.5)) > 35) await travelTo(c, my, 2);
  if (bot.entity.position.distanceTo(c.offset(0.5, 0, 0.5)) > 1.5) await goTo(new GoalBlock(c.x, c.y, c.z), my, 20000);
}

// --- building site ---
function groundAt(x, z, aroundY) { // y of the top solid, non-tree block in a column (null = unusable)
  for (let y = aroundY + 8; y >= aroundY - 8; y--) {
    const b = bot.blockAt(new Vec3(x, y, z));
    if (!b) return null;
    if (isLiquid(b)) return null;
    if (b.boundingBox === 'block' && !/(_log|_leaves|_wood)$/.test(b.name)) return y;
  }
  return null;
}
function findSite() {
  const me = bot.entity.position.floored();
  let best = null;
  for (let dx = -12; dx <= 12; dx += 3) {
    for (let dz = -12; dz <= 12; dz += 3) {
      const cx = me.x + dx; const cz = me.z + dz;
      const hs = []; let bad = false;
      for (let x = cx - 3; x <= cx + 3 && !bad; x++) {
        for (let z = cz - 3; z <= cz + 3; z++) {
          const h = groundAt(x, z, me.y);
          if (h === null) { bad = true; break; }
          hs.push(h);
        }
      }
      if (bad) continue;
      hs.sort((a, b) => a - b);
      const med = hs[Math.floor(hs.length / 2)];
      const cost = hs.reduce((a, h) => a + Math.abs(h - med), 0) + Math.hypot(dx, dz) * 0.3;
      if (!best || cost < best.cost) best = { cx, cz, y0: med, cost };
    }
  }
  return best;
}
function houseCells(h) { // 5x5 outside, 3x3 inside, walls 3 high, roof, doorway on the +z side
  const ring = []; const roof = [];
  for (let x = h.cx - 2; x <= h.cx + 2; x++) {
    for (let z = h.cz - 2; z <= h.cz + 2; z++) {
      if (Math.abs(x - h.cx) === 2 || Math.abs(z - h.cz) === 2) {
        for (let y = h.y0 + 1; y <= h.y0 + 3; y++) {
          const doorway = x === h.cx && z === h.cz + 2 && y <= h.y0 + 2;
          if (!doorway) ring.push(new Vec3(x, y, z));
        }
      }
      roof.push(new Vec3(x, h.y0 + 4, z));
    }
  }
  const edge = (c) => Math.max(Math.abs(c.x - h.cx), Math.abs(c.z - h.cz));
  ring.sort((a, b) => a.y - b.y);
  roof.sort((a, b) => edge(b) - edge(a));
  return [...ring, ...roof];
}
async function prepSite(h, my) { // clear the volume and fill holes in the floor
  const cells = [];
  for (let x = h.cx - 2; x <= h.cx + 2; x++) {
    for (let z = h.cz - 2; z <= h.cz + 2; z++) for (let y = h.y0 + 1; y <= h.y0 + 4; y++) cells.push(new Vec3(x, y, z));
  }
  let fails = 0;
  for (const c of cells) {
    check(my);
    const b = bot.blockAt(c);
    if (!b) { note('the building site is not loaded'); return false; }
    if (b.boundingBox !== 'block') continue;
    if (!(await mineBlockAt(c, my)) && ++fails > 6) { note('I cannot clear the building site'); return false; }
  }
  await lootNearby(my, 8, 20);
  for (let y = h.y0 - 2; y <= h.y0; y++) {
    for (let x = h.cx - 2; x <= h.cx + 2; x++) {
      for (let z = h.cz - 2; z <= h.cz + 2; z++) {
        const c = new Vec3(x, y, z);
        const b = bot.blockAt(c);
        if (b && b.boundingBox === 'block') continue;
        const mat = pickBuildItem();
        if (!mat) { note('out of building blocks'); return false; }
        if (!(await placeBlockAt(c, mat, my))) fails++;
      }
    }
  }
  return fails <= 6;
}
async function buildHouse(h, my) {
  const cells = houseCells(h);
  const solid = (c) => { const b = bot.blockAt(c); return !!b && b.boundingBox === 'block'; };
  for (let pass = 0; pass < 6; pass++) {
    await standCenter(h, my);
    const todo = cells.filter((c) => !solid(c));
    if (!todo.length) return true;
    let placed = 0;
    for (let i = 0; i < todo.length; i++) {
      check(my);
      if (i % 12 === 11) { await guard(my); await standCenter(h, my); }
      const mat = pickBuildItem();
      if (!mat) { note('out of building blocks (a house needs about 75)'); return false; }
      if (await placeBlockAt(todo[i], mat, my)) placed++;
    }
    if (!placed) break;
  }
  const left = cells.filter((c) => !solid(c)).length;
  if (left) note(`the house still has ${left} blocks missing`);
  return left === 0;
}

// --- furniture: table, furnace, chest, torch, bed, door ---
function planksTypeWith(n) {
  const t = {};
  for (const it of invItems()) { const m = it.name.match(/^([a-z_]+)_planks$/); if (m) t[m[1]] = (t[m[1]] || 0) + it.count; }
  return Object.keys(t).find((k) => t[k] >= n) || null;
}
async function craftDoor(my) {
  if (!planksTypeWith(6) && !(await makePlanks(planksTotal() + 6, my))) return false;
  const base = planksTypeWith(6);
  const name = base && `${base}_door`;
  if (!name || !mcData.itemsByName[name]) { note('no door recipe for my planks'); return false; }
  return craftOnce(name, my);
}
async function craftHomeKit(my) { // everything the house needs, crafted BEFORE we start building
  const logsNeeded = 26;
  const eq = () => countRe(/_log$/) * 4 + planksTotal();
  if (eq() < logsNeeded && !(await gatherLogs(countRe(/_log$/) + Math.ceil((logsNeeded - eq()) / 4), my))) {
    note('not enough wood for the house furniture'); return false;
  }
  if (count('furnace') === 0 && !nearestStation('furnace', 6) && !(await makeStationItem('furnace', my))) return false;
  if (count('chest') === 0 && !nearestStation('chest', 6)) await makeStationItem('chest', my);
  if (canDoors() && !invItems().some((i) => /_door$/.test(i.name) && !i.name.startsWith('iron_'))) await craftDoor(my);
  await restockTorches(my);
  await recallTable(my, true);                       // get the temporary table back
  if (count('crafting_table') === 0 && !nearestStation('crafting_table', 6)) await makeStationItem('crafting_table', my);
  return true;
}
async function placeHomeBed(my) {
  const h = S.home;
  const item = invItems().find((i) => /_bed$/.test(i.name));
  const foot = new Vec3(h.cx - 1, h.y0 + 1, h.cz - 1);
  const head = foot.offset(0, 0, 1);
  const cur = bot.blockAt(foot);
  if (cur && /_bed$/.test(cur.name)) { h.bed = true; saveState(); return true; }
  if (!item) return false;
  await standCenter(h, my);
  try {
    await bot.equip(item, 'hand');
    await bot.lookAt(head.offset(0.5, 0.5, 0.5), true);
    await bot.placeBlock(bot.blockAt(foot.offset(0, -1, 0)), new Vec3(0, 1, 0));
  } catch (e) { note(`bed placement: ${e.message}`); }
  await sleep(200);
  const b = bot.blockAt(foot);
  h.bed = !!(b && /_bed$/.test(b.name));
  saveState();
  return h.bed;
}
async function placeDoor(h, my) {
  const cell = new Vec3(h.cx, h.y0 + 1, h.cz + 2);
  const cur = bot.blockAt(cell);
  if (cur && /_door$/.test(cur.name)) return true;
  let item = invItems().find((i) => /_door$/.test(i.name) && !i.name.startsWith('iron_'));
  if (!item && (await craftDoor(my))) item = invItems().find((i) => /_door$/.test(i.name) && !i.name.startsWith('iron_'));
  if (!item) return false;
  await goTo(new GoalBlock(h.cx, h.y0 + 1, h.cz + 1), my, 10000);
  try {
    await bot.equip(item, 'hand');
    await bot.lookAt(cell.offset(0.5, 0.5, 0.5), true);
    await bot.placeBlock(bot.blockAt(cell.offset(0, -1, 0)), new Vec3(0, 1, 0));
  } catch (e) { note(`door placement: ${e.message}`); }
  await sleep(200);
  const b = bot.blockAt(cell);
  return !!b && /_door$/.test(b.name);
}
async function furnishHome(my) {
  const h = S.home; const y = h.y0 + 1;
  const spots = { crafting_table: new Vec3(h.cx + 1, y, h.cz - 1), furnace: new Vec3(h.cx + 1, y, h.cz), chest: new Vec3(h.cx, y, h.cz - 1) };
  await standCenter(h, my);
  for (const name of STATIONS) {
    const cell = spots[name];
    const cur = bot.blockAt(cell);
    if (cur && cur.name === name) { registerStation(name, cell); continue; }
    if (count(name) === 0 && !(await makeStationItem(name, my))) continue;
    if (await placeBlockAt(cell, name, my)) registerStation(name, cell);
  }
  const torchCell = new Vec3(h.cx + 1, y, h.cz + 1);
  const tb = bot.blockAt(torchCell);
  if (count('torch') > 0 && tb && tb.boundingBox === 'empty') await placeBlockAt(torchCell, 'torch', my);
  if (!h.bed) { if (!hasBed()) await makeBed(my); if (hasBed()) await placeHomeBed(my); }
  if (canDoors()) await placeDoor(h, my);
  saveState();
}
async function gatherBuildBlocks(goal, my) {
  let fails = 0;
  while (buildStock() < goal) {
    await guard(my);
    const before = buildStock();
    if (!(await gatherCobble(cobbleTotal() + 12, my)) && buildStock() === before) {
      if (!(await mineDirt(12, my))) { if (++fails >= 2) return false; }
    }
  }
  return true;
}
async function mineDirt(n, my) {
  const ids = idsOf(['dirt', 'grass_block']);
  let mined = 0; let fails = 0;
  while (mined < n && fails < 6) {
    await guard(my);
    const ps = bot.findBlocks({ matching: ids, maxDistance: 16, count: 20 }).filter((p) => !S.bad.has(vkey(p)) && isExposed(p) && !hazardNear(p));
    if (!ps.length) { fails++; await explore(my, 20); continue; }
    if (await mineBlockAt(ps[0], my)) mined++; else S.bad.add(vkey(ps[0]));
  }
  return mined > 0;
}
async function stageHome(my) {
  if (S.home && !homeOk()) S.home = null;
  if (!S.home || !S.home.complete) {
    if (buildStock() < 90 && !(await gatherBuildBlocks(90, my))) { note('not enough building blocks for a house'); return false; }
    if (!(await craftHomeKit(my))) return false;
    if (!S.home) {
      if (bot.entity.position.y < 55 && !(await goToSurface(my))) { note('I need to be on the surface to build a house'); return false; }
      const site = findSite() || { cx: Math.floor(bot.entity.position.x), cz: Math.floor(bot.entity.position.z), y0: Math.floor(bot.entity.position.y) - 1 };
      S.home = { cx: site.cx, cz: site.cz, y0: site.y0, complete: false, bed: false };
      saveState();
      say(`Building a house at ${site.cx} ${site.y0 + 1} ${site.cz}.`);
    }
    if (!(await prepSite(S.home, my))) return false;
    if (!(await buildHouse(S.home, my))) return false;
  }
  await furnishHome(my);
  S.home.complete = true;
  saveState();
  say('My house is ready!');
  return true;
}
async function cmdBuild(my) {
  S.skipUntil.home = 0; S.stageFails.home = 0;
  const ok = await stageHome(my);
  if (!ok) say(`The house isn't finished: ${lastNote()}`);
}
async function cmdHome(my) {
  if (!homeOk()) return say("I don't have a house yet. Tell me to build one.");
  await travelTo(homeCenter(), my, 1);
  return say('Home sweet home.');
}
async function cmdPlace(a, my) {
  const t = norm(a.target);
  if (!t) return say('Place what?');
  if (STATIONS.includes(t)) {
    const ok = await craftSmart(t, 1, my);
    return say(ok ? `Placed a ${t}.` : `I couldn't place a ${t}: ${lastNote()}`);
  }
  if (t === 'bed') {
    let item = invItems().find((i) => /_bed$/.test(i.name));
    if (!item && (await makeBed(my))) item = invItems().find((i) => /_bed$/.test(i.name));
    if (!item) return say("I don't have a bed (3 wool + 3 planks).");
    return say((await placeBed(item, my)) ? 'Bed placed.' : "I couldn't find room for a bed.");
  }
  if (!count(t)) return say(`I don't have ${t}.`);
  return say((await placeNearby(t, my)) ? `Placed ${t}.` : "I couldn't find a spot.");
}
async function storeItems(my) {
  const pos = nearestStation('chest', 150);
  if (!pos) return say("I don't have a chest yet.");
  await travelTo(pos, my, 2);
  const block = bot.blockAt(pos);
  if (!block || block.name !== 'chest') return say('My chest is gone.');
  const chest = await bot.openContainer(block);
  let moved = 0;
  let cobbleExtra = Math.max(0, count('cobblestone') - 64);
  try {
    for (const it of invItems()) {
      let n = 0;
      if (JUNK.has(it.name)) n = it.count;
      else if (it.name === 'cobblestone' && cobbleExtra > 0) { n = Math.min(it.count, cobbleExtra); cobbleExtra -= n; }
      if (n > 0) { try { await chest.deposit(it.type, null, n); moved += n; } catch (e) { note(`chest deposit: ${e.message}`); break; } }
    }
  } finally { try { chest.close(); } catch (e) { /* ignore */ } }
  return say(moved ? `Stored ${moved} items in my chest.` : 'Nothing to store.');
}
async function idleThink() { // everything on the checklist is done: let Groq pick something useful
  const r = await askGroq('IDLE: all my survival goals are done. Choose 1-2 useful actions for me (mine diamonds/gold/redstone, hunt, store items in the chest, ores...). Do not use stop, tp, drop or auto.');
  if (!r) return;
  const acts = sanitize(r.actions).filter((a) => !['stop', 'tp', 'drop', 'auto_off', 'auto_on'].includes(a.action));
  if (typeof r.say === 'string') say(r.say);
  if (acts.length) S.queue = acts;
}

// --------------------------------------------------------- survival extras --
const PROTECTED = new Set(['villager', 'wandering_trader', 'iron_golem', 'wolf', 'cat', 'ocelot', 'horse', 'donkey',
  'mule', 'llama', 'parrot', 'axolotl', 'allay', 'armadillo', 'camel', 'fox', 'panda']);
const RAW_FOOD = ['beef', 'porkchop', 'chicken', 'mutton', 'rabbit', 'cod', 'salmon'];
const isNight = () => { const t = bot.time && bot.time.timeOfDay; return typeof t === 'number' && t >= 12542 && t < 23460; };
const hasBed = () => invItems().some((i) => /_bed$/.test(i.name));

function statusLine() {
  const p = bot.entity.position;
  return `HP ${Math.round(bot.health)}/20, food ${bot.food}/20, at ${Math.round(p.x)} ${Math.round(p.y)} ${Math.round(p.z)}, `
    + `doing: ${S.runningAuto ? S.lastStage : S.current}, auto ${S.auto ? 'on' : 'off'}`
    + (S.home ? `, home ${S.home.cx} ${S.home.y0 + 1} ${S.home.cz}${S.home.complete ? '' : ' (building)'}` : '')
    + (S.notes.length ? `. Last problem: ${lastNote()}` : '.');
}

// --- self protection ---
async function flee(my, ms) {
  const me = bot.entity.position;
  let ax = 0; let az = 0;
  for (const e of Object.values(bot.entities)) if (isThreat(e)) { ax += me.x - e.position.x; az += me.z - e.position.z; }
  const len = Math.hypot(ax, az);
  if (len < 0.1) return false;
  say('Low health, backing off!');
  await withSafeMoves(() => goTo(new GoalXZ(Math.floor(me.x + (ax / len) * 25), Math.floor(me.z + (az / len) * 25)), my, ms));
  return true;
}
async function emergency(my) {
  const gap = invItems().find((i) => i.name === 'golden_apple' || i.name === 'enchanted_golden_apple');
  if (gap && bot.health <= 8) {
    try { await bot.equip(gap, 'hand'); await bot.consume(); return true; } catch (e) { /* ignore */ }
  }
  if (Date.now() - S.lastFlee < 20000) return false; // already tried: stand and fight
  S.lastFlee = Date.now();
  return flee(my, 8000);
}

// --- torches (underground light) ---
async function maybeTorch() {
  if (bot.entity.position.y > 50 || ++S.torchSteps < 9) return;
  const torch = invItems().find((i) => i.name === 'torch');
  if (!torch) return;
  S.torchSteps = 0;
  try {
    const floor = bot.blockAt(bot.entity.position.floored().offset(0, -1, 0));
    if (!floor || floor.boundingBox !== 'block') return;
    await bot.equip(torch, 'hand');
    await bot.placeBlock(floor, new Vec3(0, 1, 0));
  } catch (e) { /* ignore */ }
}
async function restockTorches(my) {
  if (Date.now() < S.nextTorch || count('torch') >= 12 || count('coal') + count('charcoal') < 1) return;
  S.nextTorch = Date.now() + 30000;
  if (!(await ensureSticks(1, my))) return;
  await craftOnce('torch', my, false);
}

// --- beds & sleeping ---
async function makeBed(my) {
  const wools = {};
  for (const it of invItems()) { const m = it.name.match(/^([a-z_]+)_wool$/); if (m) wools[m[1]] = (wools[m[1]] || 0) + it.count; }
  const color = Object.keys(wools).find((c) => wools[c] >= 3);
  if (!color) return false;
  if (planksTotal() < 3 && !(await makePlanks(3, my))) return false;
  return craftOnce(`${color}_bed`, my);
}
async function placeBed(item, my) {
  await bot.equip(item, 'hand');
  const base = bot.entity.position.floored();
  const solid = (p) => { const b = bot.blockAt(p); return !!b && b.boundingBox === 'block' && !isLiquid(b); };
  const free = (p) => { const b = bot.blockAt(p); return !!b && b.boundingBox === 'empty' && !isLiquid(b); };
  const spots = [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2], [1, 1], [-1, -1], [1, -1], [-1, 1]];
  for (const [dx, dz] of spots) {
    for (const dir of DIRS) {
      check(my);
      const a = base.offset(dx, 0, dz);
      const b = a.plus(dir);
      if (a.equals(base) || b.equals(base)) continue;
      if (!solid(a.offset(0, -1, 0)) || !solid(b.offset(0, -1, 0))) continue;
      if (!free(a) || !free(b) || !free(a.offset(0, 1, 0)) || !free(b.offset(0, 1, 0))) continue;
      try {
        await bot.lookAt(b.offset(0.5, 0.5, 0.5), true);
        await bot.placeBlock(bot.blockAt(a.offset(0, -1, 0)), new Vec3(0, 1, 0));
      } catch (e) { /* may still have worked */ }
      await sleep(150);
      const placed = bot.blockAt(a);
      if (placed && /_bed$/.test(placed.name)) return placed;
    }
  }
  return null;
}
async function doSleep(my, verbose = false) {
  if (!isNight()) { if (verbose) say("It's not night yet."); return false; }
  if (S.home && S.home.complete && homeOk()) { // sleep in my own house when I have one
    const hc = homeCenter();
    const d = bot.entity.position.distanceTo(hc);
    if (d > 5 && d < 400) await travelTo(hc, my, 1);
    if (!S.home.bed && hasBed()) await placeHomeBed(my);
  }
  let bed = bot.findBlock({ matching: BED_IDS, maxDistance: 24 });
  let placedPos = null;
  if (!bed) {
    let item = invItems().find((i) => /_bed$/.test(i.name));
    if (!item && (await makeBed(my))) item = invItems().find((i) => /_bed$/.test(i.name));
    if (!item) { if (verbose) say("I don't have a bed (3 wool + 3 planks)."); return false; }
    bed = await placeBed(item, my);
    if (!bed) { if (verbose) say("I couldn't find room for a bed."); return false; }
    placedPos = bed.position.clone();
  }
  const ok = await goTo(new GoalGetToBlock(bed.position.x, bed.position.y, bed.position.z), my, 15000);
  if (!ok && bot.entity.position.distanceTo(bed.position) > 4) return false;
  try { await bot.sleep(bot.blockAt(bed.position)); } catch (e) {
    log('[sleep]', e.message);
    if (verbose) say(`I can't sleep: ${e.message}`);
    return false;
  }
  S.busyStill = true;
  try {
    const t0 = Date.now();
    while (bot.isSleeping && Date.now() - t0 < 60000) { await sleep(1000); check(my); }
  } finally {
    S.busyStill = false;
    if (bot.isSleeping) { try { await bot.wake(); } catch (e) { /* ignore */ } }
  }
  if (isNight()) S.nextSleepTry = Date.now() + 300000; // other players not asleep, night not skipped
  if (placedPos) { await mineBlockAt(placedPos, my); await lootNearby(my, 6, 3); } // carry the bed with us
  return true;
}
async function getWool(my) {
  const best = () => {
    const w = {};
    for (const it of invItems()) { const m = it.name.match(/^([a-z_]+)_wool$/); if (m) w[m[1]] = (w[m[1]] || 0) + it.count; }
    return Math.max(0, ...Object.values(w));
  };
  for (let tries = 0; best() < 3 && tries < 10; tries++) {
    await guard(my);
    const t = nearestEntityNamed('sheep', 48);
    if (!t) { await explore(my, 35); continue; }
    await withSafeMoves(() => engage(t, my, 15000));
    await sleep(200);
    await lootNearby(my, 8, 6);
  }
  return best() >= 3;
}
async function stageBed(my) {
  if (haveBed()) return true;
  if (!(await getWool(my))) return false;
  if (!(await makeBed(my))) return false;
  return hasBed();
}

// --- food: hunting, cooking, eating ---
async function cookRaw(my, force = false) {
  if (RAW_FOOD.reduce((a, n) => a + count(n), 0) < (force ? 1 : 2)) { if (force) note('I have no raw food to cook'); return false; }
  if (!nearestStation('furnace', 120) && count('furnace') === 0 && cobbleTotal() < 8) { note('want to cook but I have no furnace and under 8 cobblestone'); return false; }
  if (!pickFuel(1) && !(await gatherLogs(countRe(/_log$/) + 2, my))) { note('want to cook but I have no fuel'); return false; }
  for (const n of RAW_FOOD) if (count(n) > 0) await smelt(n, count(n), my);
  return true;
}
async function cmdHunt(a, my) {
  const t = norm(a.target);
  if (PROTECTED.has(t)) return say("I won't hunt that.");
  const names = t && !/^(food|animals?|any|all)$/.test(t) ? new Set([t]) : ANIMALS;
  const want = a.count || 3;
  let killed = 0;
  for (let tries = 0; killed < want && tries < want * 3 + 3; tries++) {
    await guard(my);
    const tgt = nearestEntityNamed(names, 48);
    if (!tgt) { await explore(my, 35); continue; }
    if (await withSafeMoves(() => engage(tgt, my, 15000))) killed++;
    await sleep(200);
    await lootNearby(my, 8, 6);
  }
  say(killed ? `Hunted ${killed}.` : 'Found nothing to hunt.');
  return cookRaw(my);
}
async function cmdEat() {
  if (bot.food >= 20) return say("I'm already full.");
  if (!foodItems().length) return say("I don't have any food.");
  for (let i = 0; i < 6 && bot.food < 20; i++) if (!(await eatOne())) break;
  return undefined;
}

// --------------------------------------------------- autonomous progression --
async function prepExpedition(my) { // wood for a table/sticks/fuel before diving
  const needLogs = 3 + Math.ceil(Math.max(0, 8 - planksTotal()) / 4);
  if (countRe(/_log$/) < needLogs) await gatherLogs(needLogs, my);
  if (planksTotal() < 8) await makePlanks(8, my);
  await restockTorches(my);
}
async function stageWooden(my) {
  const woodEq = () => countRe(/_log$/) * 4 + planksTotal();
  if (woodEq() < 16) {
    const goal = countRe(/_log$/) + Math.ceil((16 - woodEq()) / 4);
    if (!(await gatherLogs(goal, my))) return false;
  }
  for (const n of ['wooden_pickaxe', 'wooden_sword', 'wooden_axe']) {
    if (toolTier(n.split('_')[1]) < 0 && !(await craftTool(n, my))) return false;
  }
  return true;
}
async function stageStone(my) {
  if (cobbleTotal() < 24 && !(await gatherCobble(24, my))) return false;
  for (const type of ['pickaxe', 'sword', 'axe']) {
    if (toolTier(type) < 1 && !(await craftTool(`stone_${type}`, my))) return false;
  }
  return true;
}
async function stageIron(my) {
  const missing = [];
  if (toolTier('pickaxe') < 2) missing.push('iron_pickaxe');
  if (toolTier('sword') < 2) missing.push('iron_sword');
  const need = missing.reduce((a, nm) => a + TOOL_COST[nm.split('_')[1]], 0);
  const have = count('iron_ingot') + count('raw_iron');
  if (have < need) {
    await prepExpedition(my);
    if (!(await getOre('iron', count('raw_iron') + (need - have), my))) return false;
  }
  if (count('raw_iron') > 0) await smelt('raw_iron', count('raw_iron'), my);
  for (const nm of missing) if (!(await craftTool(nm, my))) return false;
  await recallTable(my);
  return true;
}
async function stageArmor(my) {
  const pieces = ['chestplate', 'leggings', 'helmet', 'boots'].filter((p) => bestArmorRank(p) < 4);
  const need = pieces.reduce((a, p) => a + ARMOR_COST[p], 0);
  const have = count('iron_ingot') + count('raw_iron');
  if (have < need) {
    await prepExpedition(my);
    if (!(await getOre('iron', count('raw_iron') + (need - have), my))) return false;
  }
  if (count('raw_iron') > 0) await smelt('raw_iron', count('raw_iron'), my);
  for (const p of pieces) if (!(await craftOnce(`iron_${p}`, my))) return false;
  await equipArmor();
  await recallTable(my);
  return true;
}
async function stageDiamond(my) {
  const missing = [];
  if (toolTier('pickaxe') < 3) missing.push('diamond_pickaxe');
  if (toolTier('sword') < 3) missing.push('diamond_sword');
  const need = missing.reduce((a, nm) => a + TOOL_COST[nm.split('_')[1]], 0);
  if (count('diamond') < need) {
    await prepExpedition(my);
    if (!(await getOre('diamond', need, my))) return false;
  }
  for (const nm of missing) if (!(await craftTool(nm, my))) return false;
  await recallTable(my);
  return true;
}
const STAGES = [
  { name: 'wooden tools', done: () => toolTier('pickaxe') >= 0 && toolTier('sword') >= 0 && toolTier('axe') >= 0, run: stageWooden },
  { name: 'stone tools', done: () => toolTier('pickaxe') >= 1 && toolTier('sword') >= 1 && toolTier('axe') >= 1, run: stageStone },
  { name: 'bed', done: haveBed, run: stageBed },
  { name: 'home', done: () => !!(S.home && S.home.complete), run: stageHome },
  { name: 'iron tools', done: () => toolTier('pickaxe') >= 2 && toolTier('sword') >= 2, run: stageIron },
  { name: 'iron armor', done: () => armorComplete(4), run: stageArmor },
  { name: 'diamond tools', done: () => toolTier('pickaxe') >= 3 && toolTier('sword') >= 3, run: stageDiamond },
];
async function autoStep(my) {
  S.runningAuto = true;
  try {
    if (isNight() && haveBed() && Date.now() > S.nextSleepTry) {
      if (S.lastStage !== 'sleep') { S.lastStage = 'sleep'; say('Night time, going to bed.'); }
      if (!(await doSleep(my))) S.nextSleepTry = Date.now() + 60000;
      return;
    }
    if (Date.now() > S.nextCook && RAW_FOOD.some((n) => count(n) >= 2)) {
      S.nextCook = Date.now() + 60000;
      if (await cookRaw(my)) return;
    }
    if (bot.inventory.emptySlotCount() < 4 && Date.now() > S.nextStore) {
      S.nextStore = Date.now() + 120000;
      if (nearestStation('chest', 150)) { await storeItems(my); return; }
    }
    if (S.home && S.home.complete && !S.home.bed && hasBed() && Date.now() > S.nextUpkeep) { // new bed -> put it in the house
      S.nextUpkeep = Date.now() + 90000;
      await travelTo(homeCenter(), my, 1);
      await placeHomeBed(my);
      return;
    }
    if (foodCount() < 4 && bot.food <= 16 && Date.now() > S.nextHunt) {
      await huntFood(my);
      await cookRaw(my);
      if (foodCount() < 4) S.nextHunt = Date.now() + 120000;
    }
    for (const st of STAGES) {
      if (st.done() || (S.skipUntil[st.name] || 0) > Date.now()) continue;
      if (S.lastStage !== st.name) { S.lastStage = st.name; say(`Working on: ${st.name}`); }
      let ok = false;
      try { ok = (await st.run(my)) && st.done(); } catch (e) {
        if (e instanceof Cancel) throw e;
        log('[stage error]', st.name, e.stack || e.message);
        note(`error in ${st.name}: ${e.message}`);
      }
      if (ok) { S.stageFails[st.name] = 0; return; }
      const f = (S.stageFails[st.name] = (S.stageFails[st.name] || 0) + 1);
      log(`[auto] ${st.name} failed (${f})`);
      say(`${st.name} problem: ${lastNote()}`);
      if (f >= 4) { S.skipUntil[st.name] = Date.now() + 600000; S.stageFails[st.name] = 0; say(`Skipping ${st.name} for now.`); }
      await explore(my, 30);
      return;
    }
    if (S.lastStage !== 'idle') { S.lastStage = 'idle'; say('Survival checklist complete!'); }
    if (Date.now() > S.nextThink) { S.nextThink = Date.now() + 120000; await idleThink(); }
    await sleepGuard(2000, my);
  } finally { S.runningAuto = false; }
}

// ------------------------------------------------------------- commands -----
const ALLOWED = new Set(['follow', 'come', 'stop', 'mine', 'craft', 'smelt', 'ores', 'fight', 'pickup', 'tp', 'drop', 'inv', 'status', 'sleep', 'hunt', 'eat', 'build', 'home', 'place', 'cook', 'store', 'auto_on', 'auto_off']);
const norm = (s) => String(s || '').toLowerCase().trim().replace(/^minecraft:/, '').replace(/\s+/g, '_');

async function cmdMine(a, my) {
  let t = norm(a.target || 'log');
  const n = a.count || 5;
  if (/^(wood|logs?|trees?)$/.test(t) || /_log$/.test(t)) {
    const ok = await gatherLogs(countRe(/_log$/) + n, my);
    return say(ok ? `Got the wood (${countRe(/_log$/)} logs).` : "Couldn't find enough trees.");
  }
  if (/^(stone|cobble|cobblestone)$/.test(t)) {
    const ok = await gatherCobble(cobbleTotal() + n, my);
    return say(ok ? `Got cobblestone (${cobbleTotal()}).` : "Couldn't find enough stone.");
  }
  t = t.replace(/^deepslate_/, '').replace(/^raw_/, '').replace(/_ore$/, '').replace(/s$/, '');
  if (t === 'lapi') t = 'lapis';
  if (ORES[t]) {
    if (toolTier('pickaxe') < ORES[t].tier) return say(`I need a ${TIERS[ORES[t].tier]} pickaxe (or better) for ${t}. Try auto_on.`);
    const ok = await getOre(t, count(ORES[t].drop) + n, my);
    return say(ok ? `Mined ${t}. I have ${count(ORES[t].drop)} ${ORES[t].drop}.` : `Couldn't find enough ${t}.`);
  }
  const name = norm(a.target);
  if (mcData.blocksByName[name]) {
    const got = await mineGeneric(name, n, my);
    return say(`Mined ${got} ${name}.`);
  }
  return say(`I don't know how to mine "${a.target}".`);
}
async function craftSmart(name, n, my) {
  name = norm(name);
  if (name === 'planks') return makePlanks(planksTotal() + n, my);
  if (name === 'sticks' || name === 'stick') return ensureSticks(count('stick') + n, my);
  if (TOOL_RE.test(name)) { for (let i = 0; i < n; i++) if (!(await craftTool(name, my))) return false; return true; }
  if (!mcData.itemsByName[name]) return false;
  if (STATIONS.includes(name)) { // "craft furnace" = make it AND put it down
    let placed = 0;
    for (let i = 0; i < n; i++) {
      if (!(await makeStationItem(name, my))) break;
      const b = await placeNearby(name, my);
      if (!b) break;
      registerStation(name, b.position);
      placed++;
    }
    return placed > 0;
  }
  const goal = count(name) + n;
  for (let g = 0; count(name) < goal && g < 64; g++) if (!(await craftOnce(name, my))) break;
  return count(name) >= goal;
}
async function cmdOres(a, my) {
  const parts = []; const all = [];
  for (const k of ['coal', 'iron', 'emerald', 'diamond']) {
    const ps = scanOres([k], 40, true, false);
    if (ps.length) parts.push(`${ps.length} ${k}`);
    for (const p of ps) { const b = bot.blockAt(p); if (b && canHarvestAny(b)) all.push(p); }
  }
  say(parts.length ? `Exposed ore nearby: ${parts.join(', ')}.` : 'No exposed ore in range.');
  all.sort((p, q) => bot.entity.position.distanceTo(p) - bot.entity.position.distanceTo(q));
  let mined = 0; const limit = a.count || 8;
  for (const p of all) {
    if (mined >= limit) break;
    await guard(my);
    if (await mineBlockAt(p, my)) mined++; else S.bad.add(vkey(p));
  }
  if (mined) say(`Mined ${mined} ore blocks.`);
}
async function cmdFight(a, my) {
  const t = norm(a.target);
  if (t && !/^(all|any|hostile|hostiles|mobs?|monsters?)$/.test(t)) {
    if (t === 'player' || bot.players[a.target]) return say("I don't fight players.");
    if (PROTECTED.has(t)) return say("I won't hurt that one.");
    const tgt = nearestEntityNamed(t, 40);
    if (!tgt) return say(`No ${t} nearby.`);
    await withSafeMoves(() => engage(tgt, my, 20000));
    return lootNearby(my, 10, 6);
  }
  if (!nearestThreat()) return say('No hostile mobs around.');
  await fightMobs(my, 45000);
  return lootNearby(my, 10, 6);
}
async function stepAway(my) {
  const p = bot.entity.position; const a = Math.random() * Math.PI * 2;
  await goTo(new GoalNear(p.x + Math.cos(a) * 5, p.y, p.z + Math.sin(a) * 5, 1), my, 8000);
}
async function cmdDrop(a, my) {
  const t = norm(a.target);
  if (!t) return say('Drop what?');
  const items = (t === 'all' || t === 'everything') ? invItems() : invItems().filter((i) => i.name === t || i.name.includes(t));
  if (!items.length) return say(`I don't have ${t}.`);
  S.noLootUntil = Date.now() + 15000;
  let left = a.count || Infinity;
  for (const it of items) {
    if (left <= 0) break;
    const n = Math.min(left, it.count);
    try { await bot.toss(it.type, null, n); } catch (e) { log('[toss]', e.message); }
    left -= n;
    await sleep(250);
  }
  await stepAway(my);
}
async function cmdCome(my) {
  const ent = bot.players[CONFIG.owner] && bot.players[CONFIG.owner].entity;
  if (!ent) return say("I can't see you. Give me coordinates or use tp.");
  const ok = await goTo(new GoalNear(ent.position.x, ent.position.y, ent.position.z, 2), my, 30000);
  if (!ok) say("I couldn't reach you.");
}
function cmdTp(a) {
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const x = num(a.x); const y = num(a.y); const z = num(a.z);
  S.trail = [];
  if (x !== null && y !== null && z !== null) return bot.chat(`/tp ${bot.username} ${x} ${y} ${z}`);
  const who = a.player || CONFIG.owner;
  if (/^\w{1,16}$/.test(who)) return bot.chat(`/tp ${bot.username} ${who}`);
  return undefined;
}
async function runAction(a) {
  const my = S.epoch;
  S.current = a.action;
  try {
    switch (a.action) {
      case 'follow': S.follow = CONFIG.owner; break;
      case 'come': await cmdCome(my); break;
      case 'mine': await cmdMine(a, my); break;
      case 'craft': {
        const ok = await craftSmart(a.target, a.count || 1, my);
        say(ok ? `Crafted ${a.target}.` : `I couldn't craft ${a.target} (missing materials?).`);
        break;
      }
      case 'smelt': {
        const got = await smelt(norm(a.target || 'raw_iron'), a.count || 64, my);
        if (got) say(`Smelted ${got} ${a.target || 'raw_iron'}.`);
        break;
      }
      case 'ores': await cmdOres(a, my); break;
      case 'fight': await cmdFight(a, my); break;
      case 'pickup': S.noLootUntil = 0; await lootNearby(my, 24, 20); break;
      case 'tp': cmdTp(a); await sleep(800); break;
      case 'drop': await cmdDrop(a, my); break;
      case 'sleep': if (!(await doSleep(my, true))) say("I couldn't sleep right now."); break;
      case 'hunt': await cmdHunt(a, my); break;
      case 'eat': await cmdEat(); break;
      case 'build': await cmdBuild(my); break;
      case 'home': await cmdHome(my); break;
      case 'place': await cmdPlace(a, my); break;
      case 'cook': say((await cookRaw(my, true)) ? 'Done cooking.' : `I can't cook: ${lastNote()}`); break;
      case 'store': await storeItems(my); break;
      default: break;
    }
  } catch (e) {
    if (e instanceof Cancel) throw e;
    log('[action error]', a.action, e.message);
    say(`Something went wrong with ${a.action}.`);
  } finally { S.current = 'idle'; }
}

// ------------------------------------------------------------ Groq brain ----
const SYSTEM_PROMPT = `You are ${CONFIG.username}, a friendly Minecraft survival player (a Mineflayer bot) on a Paper 1.21.4 server, chatting with your friend ${CONFIG.owner}.
Reply with ONLY one JSON object, no markdown:
{"say":"short natural reply, max 150 chars","actions":[ ... ]}
Allowed actions (use an empty list for plain conversation):
{"action":"follow"} follow the owner
{"action":"come"} walk to the owner once
{"action":"stop"} stop everything (also turns auto off)
{"action":"mine","target":"log|cobblestone|coal|iron|diamond|emerald|gold|copper|lapis|redstone|<block_name>","count":N}
{"action":"craft","target":"item_name","count":N}
{"action":"smelt","target":"raw_iron","count":N}
{"action":"ores"} scan for exposed ore and mine it
{"action":"fight","target":"optional mob name"}
{"action":"pickup"} collect dropped items nearby
{"action":"tp","player":"name"} or {"action":"tp","x":0,"y":64,"z":0} teleport yourself
{"action":"drop","target":"item_name or all","count":N}
{"action":"inv"} tell the inventory
{"action":"status"} report health, food, position
{"action":"sleep"} sleep in a bed (night only)
{"action":"hunt","target":"optional animal","count":N} hunt animals and cook the meat
{"action":"eat"} eat now
{"action":"build"} build a small house with bed, crafting table, furnace and chest
{"action":"home"} walk home
{"action":"place","target":"crafting_table|furnace|chest|bed|torch|<item>"} make (if needed) and put it down
{"action":"cook"} cook raw food in a furnace
{"action":"store"} put junk in the chest
{"action":"auto_on"} / {"action":"auto_off"} autonomous survival mode
Never invent other actions. Item/block names use Minecraft ids with underscores. You get a STATE line with health, food, position and inventory.`;

function describeState() {
  const p = bot.entity.position;
  const inv = Object.entries(inventorySummary()).slice(0, 25);
  return {
    health: Math.round(bot.health), food: bot.food,
    pos: [Math.round(p.x), Math.round(p.y), Math.round(p.z)],
    holding: bot.heldItem ? bot.heldItem.name : null,
    inventory: Object.fromEntries(inv),
    hostileNearby: !!nearestThreat(), auto: S.auto, following: !!S.follow, task: S.current, stage: S.lastStage,
  };
}
function extractJson(t) {
  if (!t) return null;
  const s = t.indexOf('{'); const e = t.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(t.slice(s, e + 1)); } catch (err) { return null; }
}
async function askGroq(text) {
  const apiKey = loadKey();
  if (!apiKey) { log('[groq] no API key found'); return null; }
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...S.history.slice(-6),
    { role: 'user', content: `STATE: ${JSON.stringify(describeState())}\n${CONFIG.owner}: ${text}` },
  ];
  const bodies = [
    { model: CONFIG.model, messages, temperature: 0.3, max_completion_tokens: 1024, reasoning_effort: 'low', response_format: { type: 'json_object' } },
    { model: CONFIG.model, messages, temperature: 0.3, max_tokens: 800 }, // plain fallback
  ];
  for (const body of bodies) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 25000);
    try {
      const res = await fetch(CONFIG.groqUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body), signal: ctl.signal,
      });
      if (res.status === 429) return { say: "I'm being rate limited, give me a moment.", actions: [] };
      if (!res.ok) { log('[groq] http', res.status, (await res.text()).slice(0, 200)); continue; }
      const data = await res.json();
      const parsed = extractJson(data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);
      if (parsed) return parsed;
    } catch (e) { log('[groq] error', e.message); } finally { clearTimeout(timer); }
  }
  return null;
}
function sanitize(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const a of list.slice(0, 6)) {
    if (!a || typeof a !== 'object') continue;
    const act = String(a.action || '').toLowerCase();
    if (!ALLOWED.has(act)) continue;
    out.push({
      action: act,
      target: a.target != null ? String(a.target).slice(0, 40) : undefined,
      count: a.count != null ? clamp(a.count, 1, 2304, undefined) : undefined,
      x: a.x, y: a.y, z: a.z,
      player: typeof a.player === 'string' && /^\w{1,16}$/.test(a.player) ? a.player : undefined,
    });
  }
  return out;
}
function applyActions(actions, speech) {
  if (speech) say(speech);
  if (actions.some((a) => a.action === 'stop')) {
    S.auto = false; S.follow = null; S.queue = []; cancelCurrent();
    return;
  }
  const queued = [];
  for (const a of actions) {
    if (a.action === 'auto_on') S.auto = true;
    else if (a.action === 'auto_off') { S.auto = false; if (S.runningAuto) cancelCurrent(); }
    else if (a.action === 'inv') say(inventoryLine());
    else if (a.action === 'status') say(statusLine());
    else queued.push(a);
  }
  if (queued.length) { cancelCurrent(); S.follow = null; S.queue = queued; }
}
async function processLLM() {
  if (S.llmBusy) return;
  S.llmBusy = true;
  try {
    while (S.llmQueue.length) {
      const text = S.llmQueue.shift();
      const r = await askGroq(text);
      if (!r) { say('My brain is offline right now (Groq error).'); continue; }
      S.history.push({ role: 'user', content: text.slice(0, 200) });
      S.history.push({ role: 'assistant', content: JSON.stringify({ say: r.say, actions: r.actions }).slice(0, 300) });
      if (S.history.length > 12) S.history.splice(0, S.history.length - 12);
      applyActions(sanitize(r.actions), typeof r.say === 'string' ? r.say : '');
    }
  } finally { S.llmBusy = false; }
}
function handleChat(user, text) {
  if (!bot || user === bot.username) return;
  if (String(user).toLowerCase() !== CONFIG.owner.toLowerCase()) return;
  const k = `${user}:${text}`;
  if (k === S.lastChatKey && Date.now() - S.lastChatAt < 1500) return; // 'chat' + 'messagestr' dedupe
  S.lastChatKey = k; S.lastChatAt = Date.now();
  log(`[chat] <${user}> ${text}`);
  if (/^(stop|halt|freeze|cancel|abort)\b/i.test(text.trim())) { applyActions([{ action: 'stop' }], 'Stopping.'); return; }
  S.llmQueue.push(text);
  while (S.llmQueue.length > 3) S.llmQueue.shift();
  processLLM();
}

// ------------------------------------------------------------ main loop -----
async function followTick(my) {
  const p = bot.players[S.follow];
  const ent = p && p.entity;
  if (!ent) { await sleep(1000); return; }
  if (!bot.pathfinder.goal) bot.pathfinder.setGoal(new GoalFollow(ent, 3), true);
  await sleep(400);
  check(my);
}
async function recoverDeath(r, my) {
  const recent = S.deaths.filter((t) => Date.now() - t < 600000).length;
  if (Date.now() > r.until || recent >= 3 || bot.entity.position.distanceTo(r.pos) > 250) return;
  say('Going back for my stuff.');
  await goTo(new GoalNear(r.pos.x, r.pos.y, r.pos.z, 3), my, 60000);
  S.noLootUntil = 0;
  await lootNearby(my, 16, 30);
}
async function brain(run) {
  while (run === runId) {
    await sleep(200);
    if (!bot || !bot.entity || S.dead || S.offline) continue;
    const my = S.epoch;
    S.lastMoveAt = Date.now(); S.lastPos = bot.entity.position.clone(); // watchdog baseline
    try {
      if (await instincts(my)) continue;
      if (S.recover) { const r = S.recover; S.recover = null; await recoverDeath(r, my); continue; }
      if (S.queue.length) { await runAction(S.queue.shift()); continue; }
      if (S.follow) { await followTick(my); continue; }
      if (S.auto) { await autoStep(my); continue; }
    } catch (e) {
      if (e instanceof Cancel) continue;
      log('[brain]', e.stack || e.message);
      await sleep(1000);
    }
  }
}

// ------------------------------------------------------------ lifecycle -----
function onDeath() {
  const pos = bot.entity && bot.entity.position ? bot.entity.position.clone() : null;
  S.dead = true; S.epoch++; S.queue = []; S.follow = null; S.trail = [];
  S.bad.clear(); S.ignore.clear(); S.inInstinct = false; S.placedTable = null; S.runningAuto = false;
  S.deaths.push(Date.now());
  if (pos) S.recover = { pos, until: Date.now() + 200000 };
  try { bot.pathfinder.stop(); bot.clearControlStates(); } catch (e) { /* ignore */ }
  log('[death] respawning...');
}
function launch() {
  const run = ++runId;
  resetState();
  loadState();
  log(`[launch] connecting to ${CONFIG.host}:${CONFIG.port} as ${CONFIG.username}`);
  bot = mineflayer.createBot({
    host: CONFIG.host, port: CONFIG.port, username: CONFIG.username,
    version: CONFIG.version, auth: 'offline', checkTimeoutInterval: 90000,
  });
  bot.loadPlugin(pathfinder);
  let first = true;
  bot.on('spawn', () => {
    if (run !== runId) return;
    mcData = bot.registry || require('minecraft-data')(bot.version);
    LOG_IDS = mcData.blocksArray.filter((b) => /_log$/.test(b.name) && !b.name.startsWith('stripped_')).map((b) => b.id);
    BED_IDS = mcData.blocksArray.filter((b) => /_bed$/.test(b.name)).map((b) => b.id);
    setupMovements();
    const wasDead = S.dead;
    S.dead = false;
    if (first) {
      first = false;
      log('[spawn] ready');
      if (CONFIG.autoStart) S.auto = true;
      say('GroqAI online! Say stop / follow me / auto on, or just talk to me.');
      brain(run);
    } else if (wasDead) {
      say('Back from the dead.');
    }
  });
  bot.on('death', onDeath);
  bot.on('chat', (u, m) => handleChat(u, m));
  bot.on('messagestr', (msg) => { const m = /^<([^>]+)>\s+(.+)$/.exec(msg); if (m) handleChat(m[1], m[2]); });
  bot.on('kicked', (r) => log('[kicked]', typeof r === 'string' ? r : JSON.stringify(r)));
  bot.on('error', (e) => log('[error]', e.message));
  bot.on('end', (reason) => {
    log('[end]', reason);
    if (run !== runId) return;
    S.offline = true; S.epoch++;
    setTimeout(launch, CONFIG.reconnectDelay);
  });
}

process.on('unhandledRejection', (e) => log('[unhandledRejection]', e && e.message ? e.message : e));
process.on('uncaughtException', (e) => log('[uncaughtException]', e && e.stack ? e.stack : e));
if (require.main === module) launch();
module.exports = {
  __test: {
    S, resetState, stageHome, findSite, houseCells, buildHouse, prepSite, furnishHome, ensureStation, nearestStation,
    placeBlockAt, cookRaw, setBot(b, reg) { bot = b; mcData = reg; moves = { canOpenDoors: true }; BED_IDS = []; },
  },
};
