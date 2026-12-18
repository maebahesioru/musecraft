'use strict';
/* musecraft gateway: 1 Muse = 1 Mineflayer bot. MCP (Streamable HTTP JSON-RPC) + REST.
   Fairness: observe/find only expose blocks with a visible face within range and
   entities within range; no raw packets, no seed, aim/action rate limits. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');

const PORT = +(process.env.PORT || 8931);
const MC_HOST = process.env.MC_HOST || '127.0.0.1';
const MC_PORT = +(process.env.MC_PORT || 25565);
const MC_VERSION = process.env.MC_VERSION || '26.4';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://mc.hikamers.app';
const IDLE_MS = 15 * 60 * 1000;
const OBSERVE_BLOCK_RANGE = 24;
const OBSERVE_ENTITY_RANGE = 40;
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'accounts.json');

function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { accounts: [] }; }
}
function saveDb(db) {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n, chars = 'abcdefghjkmnpqrstuvwxyz23456789') =>
  [...crypto.randomBytes(n)].map(b => chars[b % chars.length]).join('');
const sleep = ms => new Promise(r => setTimeout(r, ms));

let db = loadDb();
const bots = new Map(); // accountId -> session
const jobs = new Map(); // jobId -> {accountId, kind, status, result, error, cancel}
const joinHits = new Map(); // ip -> [timestamps] for /join rate limiting (anti alt-farming)

function accountByToken(token) {
  if (!token) return null;
  const h = sha256(token);
  return db.accounts.find(a => crypto.timingSafeEqual(Buffer.from(a.tokenHash), Buffer.from(h))) || null;
}

function createAccount(displayName) {
  const token = 'mc_' + rand(40, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
  let botName;
  do { botName = 'Muse_' + rand(6); } while (db.accounts.some(a => a.botName === botName));
  const acct = {
    id: crypto.randomUUID(),
    displayName: String(displayName || 'Muse').slice(0, 40),
    botName,
    tokenHash: sha256(token),
    botPassword: rand(24, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'),
    createdAt: new Date().toISOString(),
  };
  db.accounts.push(acct); saveDb(db);
  return { acct, token };
}


/* ---------- food / auto-eat (2026-12-18) ----------
   Bug: eat only knew 11 foods, so a bot carrying golden_carrot /
   rotten_flesh got "no food in inventory" and stayed hungry.
   Now: every food in minecraft-data for the bot's version is edible,
   and a per-session loop eats automatically at food <= 16 (regen
   needs >= 18, sprint needs > 6), so hunger no longer depends on
   the Muse remembering to call eat. Harmful/valuable foods are
   never auto-eaten; rotten_flesh / raw chicken (hunger effect) are
   last-resort only when food <= 8 and nothing safer exists. */
const FOOD_FALLBACK = { apple:[4,2.4], mushroom_stew:[6,7.2], bread:[5,6], porkchop:[3,1.8],
  cooked_porkchop:[8,12.8], golden_apple:[4,9.6], enchanted_golden_apple:[4,9.6], cod:[2,0.4],
  salmon:[2,0.4], tropical_fish:[1,0.2], pufferfish:[1,0.2], cooked_cod:[5,6], cooked_salmon:[6,9.6],
  cookie:[2,0.4], melon_slice:[2,1.2], dried_kelp:[1,0.6], beef:[3,1.8], cooked_beef:[8,12.8],
  chicken:[2,1.2], cooked_chicken:[6,7.2], rotten_flesh:[4,0.8], spider_eye:[2,3.2], carrot:[3,3.6],
  potato:[1,0.6], baked_potato:[5,6], poisonous_potato:[2,1.2], golden_carrot:[6,14.4],
  pumpkin_pie:[8,4.8], rabbit:[3,1.8], cooked_rabbit:[5,6], rabbit_stew:[10,12], mutton:[2,1.2],
  cooked_mutton:[6,9.6], chorus_fruit:[4,2.4], beetroot:[1,1.2], beetroot_soup:[6,7.2],
  suspicious_stew:[6,7.2], sweet_berries:[2,0.4], glow_berries:[2,0.4], honey_bottle:[6,1.2] };
const AUTO_EAT_NEVER = new Set(['spider_eye','pufferfish','poisonous_potato','chorus_fruit',
  'golden_apple','enchanted_golden_apple','suspicious_stew','ominous_bottle']);
const AUTO_EAT_LAST_RESORT = new Set(['rotten_flesh','chicken']);
const AUTO_EAT_RAW = new Set(['porkchop','beef','rabbit','mutton','cod','salmon','tropical_fish','potato']);
const foodCache = new Map();
function foodTable(bot) {
  const v = (bot && bot.version) || MC_VERSION;
  if (foodCache.has(v)) return foodCache.get(v);
  let table = null;
  try {
    const byName = require('minecraft-data')(v).foodsByName;
    if (byName && Object.keys(byName).length) {
      table = {};
      for (const [name, f] of Object.entries(byName))
        table[name] = { foodPoints: f.foodPoints || 0, saturation: f.saturation || 0 };
    }
  } catch {}
  if (!table) {
    table = {};
    for (const [name, [fp, sat]] of Object.entries(FOOD_FALLBACK))
      table[name] = { foodPoints: fp, saturation: sat };
  }
  foodCache.set(v, table);
  return table;
}
function pickFood(bot, { auto = false } = {}) {
  const table = foodTable(bot);
  const missing = Math.max(0, 20 - (bot.food ?? 20));
  const cands = [];
  for (const it of bot.inventory.items()) {
    const f = table[it.name];
    if (!f || it.name.endsWith('_bucket')) continue;
    if (auto && AUTO_EAT_NEVER.has(it.name)) continue;
    const tier = AUTO_EAT_LAST_RESORT.has(it.name) ? 2 : AUTO_EAT_RAW.has(it.name) ? 1 : 0;
    if (auto && tier === 2 && (bot.food ?? 20) > 8) continue;
    // Prefer the lowest tier; within it, smallest food that fills the
    // gap (least waste), else the most filling/saturating one.
    const waste = f.foodPoints >= missing ? f.foodPoints - missing : 100 - f.foodPoints;
    cands.push({ item: it, tier, waste, quality: f.foodPoints + f.saturation });
  }
  cands.sort((a, b) => a.tier - b.tier || a.waste - b.waste || b.quality - a.quality);
  return cands.length ? cands[0].item : null;
}
async function eatFood(s, itemName, { auto = false } = {}) {
  if (s.eating) throw new Error('already eating');
  const bot = s.bot;
  const table = foodTable(bot);
  let it;
  if (itemName) {
    it = bot.inventory.items().find(i => i.name === itemName);
    if (!it) throw new Error('item not in inventory: ' + itemName);
    if (!table[it.name] && it.name !== 'milk_bucket')
      throw new Error('not edible: ' + itemName + ' (edible: ' + Object.keys(table).sort().join(', ') + ', milk_bucket)');
  } else {
    it = pickFood(bot, { auto });
    if (!it) throw new Error(auto ? 'no auto-edible food in inventory'
      : 'no food in inventory (have: ' + bot.inventory.items().map(i => i.name).join(', ') + ')');
  }
  const prevHeld = bot.heldItem && bot.heldItem.name !== it.name ? bot.heldItem.name : null;
  const foodBefore = bot.food, healthBefore = bot.health;
  s.eating = true;
  try {
    await bot.equip(it, 'hand');
    await Promise.race([bot.consume(),
      sleep(6000).then(() => { throw new Error('consume timeout'); })]);
  } finally {
    s.eating = false;
    try { bot.deactivateItem(); } catch {}
  }
  // Put back what was in hand so auto-eat does not disarm the bot.
  if (prevHeld) {
    const back = bot.inventory.items().find(i => i.name === prevHeld);
    if (back) { try { await bot.equip(back, 'hand'); } catch {} }
  }
  const result = { ate: it.name, auto, food_before: foodBefore, food: bot.food,
    food_saturation: bot.foodSaturation, health_before: healthBefore, health: bot.health,
    held: bot.heldItem && bot.heldItem.name };
  s.lastEat = { ...result, at: new Date().toISOString() };
  if (s.pushEvent) s.pushEvent(auto ? 'auto_eat' : 'eat', result);
  return result;
}

/* ---------- bot session ---------- */
function nbtSimplify(node) {
  if (node == null) return null;
  if (Array.isArray(node)) return node.map(nbtSimplify);
  if (typeof node === 'object') {
    if ('type' in node && 'value' in node && Object.keys(node).length <= 3) {
      if (node.type === 'compound') {
        const out = {};
        for (const [k, v] of Object.entries(node.value || {})) out[k] = nbtSimplify(v);
        return out;
      }
      if (node.type === 'list') return (node.value && node.value.value || []).map(nbtSimplify);
      return node.value;
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = nbtSimplify(v);
    return out;
  }
  return node;
}
function dialogSummary(raw) {
  const d = nbtSimplify(raw && raw.data !== undefined ? raw.data : raw) || {};
  const texts = [], actions = [], inputs = [];
  const walk = (v, key) => {
    if (v == null) return;
    if (typeof v === 'string') {
      if (key === 'id' && /^[a-z0-9_.-]+:[a-z0-9_/.-]+$/i.test(v)) actions.push(v);
      else if (v.length > 1 && v.length < 200) texts.push(v);
      return;
    }
    if (Array.isArray(v)) { v.forEach(x => walk(x, key)); return; }
    if (typeof v === 'object') {
      if (v.key && (v.type === 'minecraft:text' || v.type === 'text')) inputs.push(v.key);
      for (const [k, x] of Object.entries(v)) walk(x, k);
    }
  };
  walk(d, '');
  const buttons = [];
  const addButton = (name, b) => {
    if (!b || typeof b !== 'object' || !b.action) return;
    buttons.push({ name, label: typeof b.label === 'string' ? b.label : (b.label && b.label.text) || null,
      action_id: b.action.id || null,
      callback_id: b.action.additions && Array.isArray(b.action.additions.id) ? b.action.additions.id : null });
  };
  addButton('yes', d.yes); addButton('no', d.no); addButton('exit', d.exit);
  if (Array.isArray(d.actions)) d.actions.forEach((b, i) => addButton('action_' + i, b));
  return { buttons, type: d.type || null, title: typeof d.title === 'string' ? d.title : null,
    texts: [...new Set(texts)].slice(0, 40), actions: [...new Set(actions)],
    inputs: [...new Set(inputs)], raw: JSON.stringify(d).slice(0, 4000) };
}
function ensureBot(acct) {
  const existing = bots.get(acct.id);
  if (existing && !existing.dead) { existing.lastUse = Date.now(); return existing; }
  const bot = mineflayer.createBot({
    host: MC_HOST, port: MC_PORT, username: acct.botName,
    auth: 'offline', version: MC_VERSION, checkTimeoutInterval: 60000,
  });
  bot.loadPlugin(pathfinder);
  const s = {
    acct, bot, dead: false, spawned: false, lastUse: Date.now(),
    events: [], chatLog: [], lastActionAt: 0, loginStage: 0,
  };
  bots.set(acct.id, s);
  const pushEvent = (type, data) => {
    s.events.push({ t: new Date().toISOString(), type, ...data });
    if (s.events.length > 200) s.events.splice(0, s.events.length - 200);
  };
  s.pushEvent = pushEvent;
  // Filled-map contents (2026-12-18): Mineflayer has no map API, so merge
  // raw 'map' packets into a 128x128 canvas per map id for map_item.
  s.maps = {};
  // Paper dialogs (2026-12-18): Orderium etc. use show_dialog + inputs;
  // Mineflayer has no dialog API, so capture the raw dialog NBT and let
  // the dialog tool view/respond via custom_click_action.
  s.dialog = null;
  bot._client.on('show_dialog', (packet) => {
    try {
      s.dialog = { raw: packet.dialog, at: new Date().toISOString() };
      pushEvent('dialog_open', { dialog: dialogSummary(packet.dialog) });
    } catch {}
  });
  bot._client.on('clear_dialog', () => { s.dialog = null; pushEvent('dialog_close', {}); });
  bot._client.on('map', (packet) => {
    try {
      const id = packet.itemDamage;
      const m = s.maps[id] || (s.maps[id] = { scale: packet.scale, locked: !!packet.locked,
        icons: [], canvas: Buffer.alloc(128 * 128), updatedAt: null });
      m.scale = packet.scale; m.locked = !!packet.locked;
      if (packet.icons) m.icons = packet.icons.map(i => ({ type: i.type, x: i.x, z: i.z, direction: i.direction }));
      if (packet.columns > 0 && packet.data) {
        const data = Buffer.from(packet.data);
        for (let row = 0; row < (packet.rows || 0); row++)
          for (let col = 0; col < packet.columns; col++) {
            const cx = (packet.x || 0) + col, cy = (packet.y || 0) + row;
            if (cx < 128 && cy < 128) m.canvas[cy * 128 + cx] = data[row * packet.columns + col];
          }
      }
      m.updatedAt = new Date().toISOString();
    } catch {}
  });
  bot.on('spawn', () => {
    s.spawned = true;
    try { ensureMovements(s); } catch {}
    pushEvent('spawn', { position: pos(bot) });
  });
  bot.on('chat', (username, message) => {
    if (username === acct.botName) return;
    s.chatLog.push({ t: new Date().toISOString(), username, message: String(message).slice(0, 300) });
    if (s.chatLog.length > 100) s.chatLog.shift();
    pushEvent('chat', { username, message: String(message).slice(0, 300) });
  });
  bot.on('messagestr', (message) => {
    const m = String(message);
    // LibreLogin / AuthMe style prompts: register once, then login.
    if (/register/i.test(m) && s.loginStage === 0) {
      s.loginStage = 1;
      setTimeout(() => { try { bot.chat(`/register ${acct.botPassword} ${acct.botPassword}`); } catch {} }, 800);
    } else if (/login/i.test(m) && s.loginStage < 2 && !/success|logged in/i.test(m)) {
      s.loginStage = 2;
      setTimeout(() => { try { bot.chat(`/login ${acct.botPassword}`); } catch {} }, 800);
    }
    if (/musecraft: welcome/i.test(m)) s.welcomed = true;
    // Capture plugin/server messages (Essentials, Towny, shop, jobs...) so
    // command results are visible through the API. Player chat is separate.
    if (m.trim() && !/Mana\s*$/.test(m)) pushEvent('server', { message: m.slice(0, 400) });
  });
  bot.on('health', () => { if (bot.health <= 0) pushEvent('death', {}); });
  // auto-defense: hostile mob in melee range gets hit back (fair, rate-limited)
  s.defendTimer = setInterval(async () => {
    if (s.dead || !s.welcomed || !bot.entity) return;
    const hostiles = ['zombie','skeleton','spider','creeper','drowned','husk','stray','witch','enderman','pillager','vindicator','phantom','slime','magma_cube','blaze','wither_skeleton'];
    const e = Object.values(bot.entities)
      .filter(e => e.position && hostiles.includes(e.name) && bot.entity.position.distanceTo(e.position) <= 3.5)
      .sort((x, y) => bot.entity.position.distanceTo(x.position) - bot.entity.position.distanceTo(y.position))[0];
    if (!e) return;
    try {
      const sword = bot.inventory.items().find(i => i.name.endsWith('_sword') || i.name.endsWith('_axe'));
      if (sword && (!bot.heldItem || bot.heldItem.name !== sword.name)) await bot.equip(sword, 'hand');
      await bot.lookAt(e.position.offset(0, (e.height || 1.8) * 0.8, 0), false);
      bot.attack(e);
    } catch {}
  }, 900);
  if (s.defendTimer.unref) s.defendTimer.unref();
  // auto-eat: food <= 16 and safe food in inventory -> eat, restore held item
  s.autoEatTimer = setInterval(async () => {
    if (s.dead || !s.welcomed || !bot.entity || s.eating) return;
    if ((bot.food ?? 20) > 16 || (bot.health ?? 0) <= 0) return;
    const mode = bot.game && bot.game.gameMode;
    if (mode && mode !== 'survival' && mode !== 'adventure') return;
    if (bot.currentWindow || bot.isSleeping) return;
    if (Date.now() - (s.lastAutoEatAt || 0) < 4000) return;
    if (!pickFood(bot, { auto: true })) return;
    s.lastAutoEatAt = Date.now();
    try { await eatFood(s, null, { auto: true }); }
    catch (e) { pushEvent('auto_eat_error', { message: String(e && e.message || e).slice(0, 200) }); }
  }, 2000);
  if (s.autoEatTimer.unref) s.autoEatTimer.unref();
  bot.on('death', () => { pushEvent('death', {}); setTimeout(() => { try { bot.respawn(); } catch {} }, 1500); });
  bot.on('kicked', reason => { pushEvent('kicked', { reason: String(reason).slice(0, 300) }); s.dead = true; });
  bot.on('error', err => pushEvent('error', { message: String(err && err.message || err).slice(0, 300) }));
  bot.on('end', () => { s.dead = true; pushEvent('disconnected', {}); });
  // expanded event exposure (2026-12-18): filtered to avoid spam
  const near = e => e && e.position && bot.entity && bot.entity.position.distanceTo(e.position) <= 40;
  bot.on('entitySpawn', e => { if (e !== bot.entity && near(e) && (e.username || e.type === 'mob' || e.type === 'player')) pushEvent('entity_spawn', { name: e.username || e.name, type: e.type }); });
  bot.on('entityHurt', e => { if (e === bot.entity) pushEvent('hurt', { health: bot.health }); else if (near(e)) pushEvent('entity_hurt', { name: e.username || e.name, health: e.health }); });
  bot.on('entityDead', e => { if (near(e)) pushEvent('entity_dead', { name: e.username || e.name }); });
  bot.on('playerJoined', p => pushEvent('player_joined', { username: p && p.username }));
  bot.on('playerLeft', p => pushEvent('player_left', { username: p && p.username }));
  bot.on('windowOpen', w => pushEvent('window_open', { title: stripChat(w && w.title).slice(0, 120) }));
  bot.on('windowClose', () => pushEvent('window_close', {}));
  bot.on('title', (text, type) => pushEvent('title', { text: stripChat(text).slice(0, 200), kind: type }));
  bot.on('bossBarCreated', b => pushEvent('boss_bar', { title: stripChat(b && b.title).slice(0, 120), health: b && b.health }));
  bot.on('bossBarDeleted', b => pushEvent('boss_bar_gone', { title: stripChat(b && b.title).slice(0, 120) }));
  bot.on('itemDrop', e => { if (near(e)) pushEvent('item_drop', { position: e.position ? { x: +e.position.x.toFixed(1), y: +e.position.y.toFixed(1), z: +e.position.z.toFixed(1) } : null }); });
  bot.on('weatherUpdate', () => pushEvent('weather', { raining: !!bot.isRaining, thunder: !!bot.thunderState }));
  bot.on('experience', () => pushEvent('experience', { level: bot.experience && bot.experience.level }));
  bot.on('respawn', () => pushEvent('respawn', { position: pos(bot) }));
  bot.on('mount', () => pushEvent('mount', {}));
  bot.on('dismount', () => pushEvent('dismount', {}));
  bot.on('heldItemChanged', () => { const it = bot.heldItem ? bot.heldItem.name : null; if (s._held !== it) { s._held = it; pushEvent('held_item', { item: it }); } });
  // full BotEvents coverage (2026-12-18): every named event is counted in
  // s.eventCounts; meaningful ones are pushed to the event log with
  // near/exposed fairness filters and per-type throttling for noisy ones.
  // 'blockUpdate:(x, y, z)' is a per-coordinate dynamic name and cannot be
  // subscribed generically; plain blockUpdate covers it.
  const ALL_BOT_EVENTS = ['chat','whisper','actionBar','error','message','messagestr','unmatchedMessage','inject_allowed','login','spawn','respawn','game','title','rain','time','kicked','end','spawnReset','death','health','breath','abilities','entitySwingArm','entityHurt','entityDead','entityTaming','entityTamed','entityShakingOffWater','entityEatingGrass','entityHandSwap','entityWake','entityEat','entityCriticalEffect','entityMagicCriticalEffect','entityCrouch','entityUncrouch','entityEquip','entitySleep','entitySpawn','entityElytraFlew','usedFirework','itemDrop','playerCollect','entityAttributes','entityGone','entityMoved','entityDetach','entityAttach','entityUpdate','entityEffect','entityEffectEnd','playerJoined','playerUpdated','playerLeft','blockUpdate','blockEntityData','transientBlock','signOpen','chunkColumnLoad','chunkColumnUnload','soundEffectHeard','hardcodedSoundEffectHeard','noteHeard','pistonMove','chestLidMove','blockBreakProgressObserved','blockBreakProgressEnd','diggingCompleted','diggingAborted','move','forcedMove','mount','dismount','windowOpen','windowClose','sleep','wake','experience','physicsTick','physicTick','scoreboardCreated','scoreboardDeleted','scoreboardTitleChanged','scoreUpdated','scoreRemoved','scoreboardPosition','teamCreated','teamRemoved','teamUpdated','teamMemberAdded','teamMemberRemoved','bossBarCreated','bossBarDeleted','bossBarUpdated','resourcePack','heldItemChanged','particle','weatherUpdate','path_update','path_reset','path_stop','goal_updated','goal_reached'];
  s.eventCounts = {};
  for (const evName of ALL_BOT_EVENTS)
    bot.on(evName, () => { s.eventCounts[evName] = (s.eventCounts[evName] || 0) + 1; });
  const lastPushed = {};
  const pushThrottled = (key, ms, type, data) => {
    const now = Date.now();
    if (lastPushed[key] && now - lastPushed[key] < ms) return;
    lastPushed[key] = now;
    pushEvent(type, data);
  };
  const entName = e => e ? (e.username || e.name || e.type || 'unknown') : null;
  const nearPos = p => p && bot.entity && bot.entity.position.distanceTo(p) <= 40;
  const blockNear = b => b && b.position && bot.entity && bot.entity.position.distanceTo(b.position) <= 24;
  // session / chat
  bot.on('inject_allowed', () => pushEvent('inject_allowed', {}));
  bot.on('login', () => pushEvent('login', {}));
  bot.on('game', () => pushEvent('game', { game_mode: bot.game && bot.game.gameMode, dimension: bot.game && bot.game.dimension }));
  bot.on('rain', () => pushEvent('rain', { raining: !!bot.isRaining }));
  bot.on('spawnReset', () => pushEvent('spawn_reset', {}));
  bot.on('whisper', (username, message) => {
    s.chatLog.push({ t: new Date().toISOString(), username, message: String(message).slice(0, 300), whisper: true });
    if (s.chatLog.length > 100) s.chatLog.shift();
    pushEvent('whisper', { username, message: String(message).slice(0, 300) });
  });
  bot.on('actionBar', jsonMsg => pushThrottled('actionBar', 2000, 'action_bar', { message: stripChat(jsonMsg && jsonMsg.toString ? jsonMsg.toString() : jsonMsg).slice(0, 200) }));
  bot.on('unmatchedMessage', stringMsg => pushThrottled('unmatched', 2000, 'unmatched_message', { message: String(stringMsg).slice(0, 300) }));
  // 'message' duplicates messagestr (already pushed as server/chat): count only.
  bot.on('time', () => pushThrottled('time', 30000, 'time', { time_of_day: bot.time && bot.time.timeOfDay }));
  bot.on('breath', () => pushThrottled('breath', 5000, 'breath', { oxygen: bot.oxygenLevel }));
  bot.on('abilities', ab => pushEvent('abilities', { abilities: ab || bot.abilities || null }));
  bot.on('usedFirework', () => pushEvent('used_firework', {}));
  bot.on('forcedMove', () => pushThrottled('forcedMove', 2000, 'forced_move', { position: pos(bot) }));
  bot.on('sleep', () => pushEvent('sleep', {}));
  bot.on('wake', () => pushEvent('wake', {}));
  bot.on('move', () => pushThrottled('move', 10000, 'move', { position: pos(bot) }));
  // physicsTick/physicTick: count only (20/s).
  bot.on('resourcePack', (url, hash, uuid) => {
    s.lastResourcePack = { uuid: uuid || null, hash: hash || null, at: new Date().toISOString() };
    pushEvent('resource_pack', { uuid: uuid || null });
  });
  // entity fine-grained (near only)
  const entEvent = (evName, type, ms) => bot.on(evName, e => {
    if (e === bot.entity || near(e)) pushThrottled(evName, ms || 0, type, { name: entName(e) });
  });
  entEvent('entitySwingArm', 'entity_swing_arm', 3000);
  entEvent('entityTaming', 'entity_taming');
  entEvent('entityTamed', 'entity_tamed');
  entEvent('entityShakingOffWater', 'entity_shaking_off_water', 5000);
  entEvent('entityEatingGrass', 'entity_eating_grass', 5000);
  entEvent('entityHandSwap', 'entity_hand_swap', 3000);
  entEvent('entityWake', 'entity_wake');
  entEvent('entityEat', 'entity_eat', 3000);
  entEvent('entityCriticalEffect', 'entity_critical', 3000);
  entEvent('entityMagicCriticalEffect', 'entity_magic_critical', 3000);
  entEvent('entityCrouch', 'entity_crouch', 3000);
  entEvent('entityUncrouch', 'entity_uncrouch', 3000);
  entEvent('entityEquip', 'entity_equip', 3000);
  entEvent('entitySleep', 'entity_sleep');
  entEvent('entityElytraFlew', 'entity_elytra_flew');
  entEvent('entityGone', 'entity_gone', 1000);
  entEvent('entityMoved', 'entity_moved', 10000);
  entEvent('entityUpdate', 'entity_update', 10000);
  entEvent('entityAttributes', 'entity_attributes', 10000);
  bot.on('playerCollect', (collector, collected) => {
    if (collector === bot.entity || near(collector))
      pushThrottled('playerCollect', 1000, 'player_collect', { collector: entName(collector), collected: entName(collected) });
  });
  bot.on('entityAttach', (e, vehicle) => { if (e === bot.entity || near(e)) pushEvent('entity_attach', { name: entName(e), vehicle: entName(vehicle) }); });
  bot.on('entityDetach', (e, vehicle) => { if (e === bot.entity || near(e)) pushEvent('entity_detach', { name: entName(e), vehicle: entName(vehicle) }); });
  bot.on('entityEffect', (e, effect) => { if (e === bot.entity || near(e)) pushThrottled('entityEffect', 3000, 'entity_effect', { name: entName(e), effect_id: effect && effect.id, amplifier: effect && effect.amplifier }); });
  bot.on('entityEffectEnd', (e, effect) => { if (e === bot.entity || near(e)) pushEvent('entity_effect_end', { name: entName(e), effect_id: effect && effect.id }); });
  bot.on('playerUpdated', p => pushThrottled('playerUpdated:' + (p && p.username), 10000, 'player_updated', { username: p && p.username, ping: p && p.ping }));
  // block / world fine-grained (near + exposed where applicable)
  bot.on('blockUpdate', (oldBlock, newBlock) => {
    const b = newBlock || oldBlock;
    if (!blockNear(b)) return;
    if (newBlock && newBlock.name !== 'air' && newBlock.name !== 'cave_air' && !isExposed(bot, b.position)) return;
    pushThrottled('blockUpdate', 2000, 'block_update', { x: b.position.x, y: b.position.y, z: b.position.z, from: oldBlock && oldBlock.name, to: newBlock && newBlock.name });
  });
  bot.on('blockEntityData', b => { if (blockNear(b)) pushThrottled('blockEntityData', 5000, 'block_entity_data', { name: b.name, x: b.position.x, y: b.position.y, z: b.position.z }); });
  bot.on('transientBlock', b => { if (blockNear(b)) pushThrottled('transientBlock', 5000, 'transient_block', { name: b.name }); });
  bot.on('signOpen', (b, back) => pushEvent('sign_open', { name: b && b.name, back: !!back }));
  bot.on('chunkColumnLoad', () => pushThrottled('chunkLoad', 30000, 'chunk_load', { loaded_columns: (() => { try { return bot.world && bot.world.columns ? Object.keys(bot.world.columns).length : null; } catch { return null; } })() }));
  bot.on('chunkColumnUnload', () => pushThrottled('chunkUnload', 30000, 'chunk_unload', {}));
  bot.on('soundEffectHeard', (soundName, position, volume, pitch) => {
    if (nearPos(position)) pushThrottled('sound:' + soundName, 3000, 'sound', { sound: String(soundName).slice(0, 80), volume, pitch });
  });
  bot.on('hardcodedSoundEffectHeard', (soundId, soundCategory, position, volume, pitch) => {
    if (nearPos(position)) pushThrottled('hsound:' + soundId, 3000, 'hardcoded_sound', { sound_id: soundId, category: soundCategory, volume, pitch });
  });
  bot.on('noteHeard', (b, instrument, pitch) => { if (blockNear(b)) pushThrottled('note', 2000, 'note', { instrument: instrument && instrument.name, pitch }); });
  bot.on('pistonMove', (b, isPulling, direction) => { if (blockNear(b)) pushThrottled('piston', 2000, 'piston_move', { pulling: !!isPulling, direction }); });
  bot.on('chestLidMove', (b, isOpen) => { if (blockNear(b)) pushThrottled('chestLid', 2000, 'chest_lid', { open: !!isOpen }); });
  bot.on('blockBreakProgressObserved', (b, stage) => { if (blockNear(b)) pushThrottled('breakProg', 3000, 'block_break_progress', { name: b.name, stage }); });
  bot.on('blockBreakProgressEnd', b => { if (blockNear(b)) pushThrottled('breakEnd', 3000, 'block_break_progress_end', { name: b.name }); });
  bot.on('diggingCompleted', b => pushEvent('digging_completed', { name: b && b.name }));
  bot.on('diggingAborted', b => pushEvent('digging_aborted', { name: b && b.name }));
  bot.on('particle', particle => {
    const p = particle && particle.position;
    if (nearPos(p)) pushThrottled('particle', 10000, 'particle', { type: particle && (particle.type || particle.name) });
  });
  // scoreboard / team / boss bar updates
  const sbEvent = (evName, type, ms) => bot.on(evName, sb => pushThrottled(evName, ms || 0, type, { title: stripChat(sb && sb.title).slice(0, 120) }));
  sbEvent('scoreboardCreated', 'scoreboard_created');
  sbEvent('scoreboardDeleted', 'scoreboard_deleted');
  sbEvent('scoreboardTitleChanged', 'scoreboard_title_changed', 5000);
  bot.on('scoreUpdated', sb => pushThrottled('scoreUpdated', 10000, 'score_updated', { title: stripChat(sb && sb.title).slice(0, 120) }));
  bot.on('scoreRemoved', sb => pushThrottled('scoreRemoved', 10000, 'score_removed', { title: stripChat(sb && sb.title).slice(0, 120) }));
  bot.on('scoreboardPosition', (position, sb) => pushEvent('scoreboard_position', { position, title: stripChat(sb && sb.title).slice(0, 120) }));
  const teamEvent = (evName, type, ms) => bot.on(evName, t => pushThrottled(evName, ms || 0, type, { team: t && t.team }));
  teamEvent('teamCreated', 'team_created');
  teamEvent('teamRemoved', 'team_removed');
  teamEvent('teamUpdated', 'team_updated', 10000);
  teamEvent('teamMemberAdded', 'team_member_added', 5000);
  teamEvent('teamMemberRemoved', 'team_member_removed', 5000);
  bot.on('path_update', r => pushThrottled('path_update', 5000, 'path_update', { status: r && r.status, cost: r && r.cost, path_length: r && r.path ? r.path.length : null }));
  bot.on('path_reset', reason => pushEvent('path_reset', { reason: String(reason || '').slice(0, 100) }));
  bot.on('path_stop', () => pushEvent('path_stop', { position: pos(bot) }));
  bot.on('goal_updated', (goal, dynamic) => pushThrottled('goal_updated', 3000, 'goal_updated', { dynamic: !!dynamic }));
  bot.on('goal_reached', () => pushEvent('goal_reached', { position: pos(bot) }));
  bot.on('bossBarUpdated', b => pushThrottled('bossBarUpdated', 10000, 'boss_bar_updated', { title: stripChat(b && b.title).slice(0, 120), health: b && b.health }));
  return s;
}
async function waitSpawn(s, timeoutMs = 60000) {
  const t0 = Date.now();
  while (true) {
    if (s.dead) throw new Error('bot disconnected before spawn: ' + JSON.stringify(s.events.slice(-3)));
    if (Date.now() - t0 > timeoutMs) throw new Error('bot spawn timeout');
    const dim = s.bot.game && s.bot.game.dimension;
    // limbo is THE_END; real world is overworld (nether/end travel also counts once welcomed)
    if (s.spawned && (s.welcomed || (dim && String(dim).includes('overworld')))) break;
    await sleep(250);
  }
  await sleep(800);
}
function pos(bot) {
  const p = bot.entity && bot.entity.position;
  return p ? { x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) } : null;
}
async function throttle(s, minMs = 350) {
  const wait = s.lastActionAt + minMs - Date.now();
  if (wait > 0) await sleep(wait);
  s.lastActionAt = Date.now();
}
/* A block is "visible" only if a neighbouring cell is air/transparent:
   buried ores behind stone are never reported (anti-xray at the API layer). */
function isExposed(bot, p) {
  for (const d of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
    const b = bot.blockAt(p.offset(d[0], d[1], d[2]));
    if (!b || b.name === 'air' || b.name === 'cave_air' || b.transparent) return true;
  }
  return false;
}
function isOpaque(bot, p) {
  const b = bot.blockAt(p);
  return !!b && b.name !== 'air' && b.name !== 'cave_air' && !b.transparent && b.boundingBox === 'block';
}
/* Line of sight from the bot's eyes to a point: sampled ray, opaque blocks
   (other than the target cell itself) block the view. Wall-hack proof. */
function hasLineOfSight(bot, target, targetCell) {
  if (!bot.entity) return false;
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const dist = eye.distanceTo(target);
  const steps = Math.max(1, Math.ceil(dist / 0.4));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const p = new Vec3(eye.x + (target.x - eye.x) * t, eye.y + (target.y - eye.y) * t, eye.z + (target.z - eye.z) * t);
    const cell = p.floored();
    if (targetCell && cell.equals(targetCell)) continue;
    if (cell.equals(bot.entity.position.floored()) || cell.equals(bot.entity.position.offset(0, 1, 0).floored())) continue;
    if (isOpaque(bot, cell)) return false;
  }
  return true;
}
function visibleBlocks(bot, center, range, filterName, cap) {
  const out = [];
  const c = center.floored();
  for (let x = -range; x <= range; x++) for (let y = -range; y <= range; y++) for (let z = -range; z <= range; z++) {
    if (x*x + y*y + z*z > range*range) continue;
    const p = c.offset(x, y, z);
    const b = bot.blockAt(p);
    if (!b || b.name === 'air' || b.name === 'cave_air') continue;
    if (filterName && b.name !== filterName) continue;
    if (!isExposed(bot, p)) continue;
    out.push({ name: b.name, x: p.x, y: p.y, z: p.z, distance: +Math.sqrt(x*x+y*y+z*z).toFixed(1) });
  }
  out.sort((a, b) => a.distance - b.distance);
  const seen = [];
  for (const b of out) {
    if (seen.length >= cap) break;
    const cell = new Vec3(b.x, b.y, b.z);
    if (hasLineOfSight(bot, cell.offset(0.5, 0.5, 0.5), cell)) seen.push(b);
  }
  return seen;
}
function entityView(bot, e) {
  const p = e.position;
  return {
    id: e.id, type: e.type, name: e.username || e.name || e.displayName || 'unknown',
    x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2),
    distance: +bot.entity.position.distanceTo(p).toFixed(1),
    health: e.health != null ? e.health : undefined,
  };
}
function stripChat(v) {
  if (v == null) return '';
  let s = String(v);
  try {
    const j = JSON.parse(s);
    const walk = n => !n ? '' : typeof n === 'string' ? n
      : (n.text || '') + (Array.isArray(n.extra) ? n.extra.map(walk).join('') : '')
        + (Array.isArray(n.with) ? n.with.map(walk).join(' ') : '');
    s = walk(j);
  } catch {}
  return s.replace(/\u00a7./g, '').replace(/§./g, '').trim();
}
function itemView(i) {
  const out = { name: i.name, count: i.count, slot: i.slot };
  try { const cn = stripChat(i.customName); if (cn) out.label = cn.slice(0, 120); } catch {}
  try {
    const lore = i.customLore;
    const lines = (Array.isArray(lore) ? lore : lore ? [lore] : []).map(x => stripChat(x)).filter(Boolean);
    if (lines.length) out.lore = lines.slice(0, 12).map(x => x.slice(0, 160));
  } catch {}
  if (i.maxDurability) out.durability = { used: i.durabilityUsed || 0, max: i.maxDurability };
  try { const en = i.enchants; if (Array.isArray(en) && en.length) out.enchants = en.map(e => ({ name: e.name, lvl: e.lvl })); } catch {}
  return out;
}
function inventoryView(bot) {
  return bot.inventory.items().map(itemView);
}
function windowView(bot) {
  const w = bot.currentWindow;
  if (!w) return { open: false };
  const slots = [];
  (w.slots || []).forEach((it, i) => { if (it) slots.push({ slot: i, ...itemView(it) }); });
  return { open: true, title: stripChat(w.title).slice(0, 160), type: w.type, slots: slots.slice(0, 120) };
}
function blockTarget(s, a) {
  const p = new Vec3(Math.floor(a.x), Math.floor(a.y), Math.floor(a.z));
  const block = s.bot.blockAt(p);
  if (!block || block.name === 'air' || block.name === 'cave_air') throw new Error('no block there');
  if (!isExposed(s.bot, p)) throw new Error('block is not exposed (anti-xray)');
  if (!hasLineOfSight(s.bot, p.offset(0.5, 0.5, 0.5), p)) throw new Error('block is not in line of sight (anti-xray)');
  if (s.bot.entity.position.distanceTo(p) > 6) throw new Error('too far; goto first');
  return { p, block };
}
function entityTarget(s, name, maxDist = 6) {
  const e = Object.values(s.bot.entities)
    .filter(e => e !== s.bot.entity && e.position && (e.username === name || e.name === name))
    .sort((x, y) => s.bot.entity.position.distanceTo(x.position) - s.bot.entity.position.distanceTo(y.position))[0];
  if (!e) throw new Error('target not found nearby: ' + name);
  if (s.bot.entity.position.distanceTo(e.position) > maxDist) throw new Error('target out of reach; goto/follow first');
  if (!hasLineOfSight(s.bot, e.position.offset(0, (e.height || 1.8) * 0.6, 0))) throw new Error('target not in line of sight');
  return e;
}
const MAX_JOBS_PER_ACCOUNT = 3;
function startJob(acct, kind, fn) {
  const running = [...jobs.values()].filter(j => j.accountId === acct.id && j.status === 'running').length;
  if (running >= MAX_JOBS_PER_ACCOUNT) throw new Error(`too many running jobs (max ${MAX_JOBS_PER_ACCOUNT}); poll job_status or job_cancel first`);
  if (jobs.size > 500) for (const [jid, j] of jobs) { if (j.status !== 'running') jobs.delete(jid); if (jobs.size <= 400) break; }
  const id = 'job_' + rand(10);
  const job = { id, accountId: acct.id, kind, status: 'running', startedAt: new Date().toISOString() };
  jobs.set(id, job);
  (async () => {
    try { job.result = await fn(job); job.status = job.cancelled ? 'cancelled' : 'done'; }
    catch (e) { job.status = job.cancelled ? 'cancelled' : 'error'; job.error = String(e && e.message || e); }
    job.finishedAt = new Date().toISOString();
  })();
  return { job_id: id, status: 'running', note: 'poll with job_status' };
}

/* ---------- tools ---------- */
const TOOLS = {};
function tool(name, description, properties, required, fn) {
  TOOLS[name] = { name, description, inputSchema: { type: 'object', properties: properties || {}, required: required || [], additionalProperties: false }, fn };
}
const num = { type: 'number' }, str = { type: 'string' };
const bool = { type: 'boolean' };
const int = (minimum, maximum) => ({ type: 'integer', ...(minimum != null ? { minimum } : {}), ...(maximum != null ? { maximum } : {}) });
const numR = (minimum, maximum) => ({ type: 'number', ...(minimum != null ? { minimum } : {}), ...(maximum != null ? { maximum } : {}) });
const enumOf = (...values) => ({ type: 'string', enum: values });
const strArr = { type: 'array', items: str, maxItems: 500 };
const GOAL_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    goal: enumOf('near','block','xz','near_xz','y','get_to_block','look_at_block','break_block','place_block','follow','composite_any','composite_all'),
    x: num, y: num, z: num, range: numR(0, 64), name: str, invert: bool,
    goals: { type: 'array', maxItems: 16, items: { type: 'object' } },
  },
  required: ['goal'],
};
const EXCLUSION_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: Object.fromEntries(['step','break','place'].map(kind => [kind, {
    type: 'array', maxItems: 20,
    items: { type: 'object', additionalProperties: false,
      properties: { x1: num, y1: num, z1: num, x2: num, y2: num, z2: num, weight: numR(0, 1000) },
      required: ['x1','y1','z1','x2','y2','z2'] },
  }])),
};
/* Server-side argument validation against each tool's inputSchema:
   required, unknown keys (additionalProperties:false), types, enum,
   integer, min/max, string/array lengths, nested objects/arrays. */
function validateArgs(schema, args, pathPrefix = '') {
  if (args == null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
  const props = schema.properties || {};
  for (const key of Object.keys(args)) {
    if (!(key in props)) throw new Error(`unknown argument: ${pathPrefix}${key}`);
  }
  for (const key of schema.required || []) {
    if (args[key] == null) throw new Error(`missing required argument: ${pathPrefix}${key}`);
  }
  const check = (sch, v, label) => {
    if (v == null || !sch) return;
    if (sch.anyOf) {
      const ok = sch.anyOf.some(sub => { try { check(sub, v, label); return true; } catch { return false; } });
      if (!ok) throw new Error(`${label} does not match any allowed form`);
      return;
    }
    if (sch.enum && !sch.enum.includes(v)) throw new Error(`${label} must be one of: ${sch.enum.join('|')}`);
    if (sch.type === 'string') {
      if (typeof v !== 'string') throw new Error(`${label} must be a string`);
      if (sch.maxLength != null && v.length > sch.maxLength) throw new Error(`${label} is too long (max ${sch.maxLength})`);
    } else if (sch.type === 'number' || sch.type === 'integer') {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${label} must be a number`);
      if (sch.type === 'integer' && !Number.isInteger(v)) throw new Error(`${label} must be an integer`);
      if (sch.minimum != null && v < sch.minimum) throw new Error(`${label} must be >= ${sch.minimum}`);
      if (sch.maximum != null && v > sch.maximum) throw new Error(`${label} must be <= ${sch.maximum}`);
    } else if (sch.type === 'boolean') {
      if (typeof v !== 'boolean') throw new Error(`${label} must be a boolean`);
    } else if (sch.type === 'array') {
      if (!Array.isArray(v)) throw new Error(`${label} must be an array`);
      if (sch.maxItems != null && v.length > sch.maxItems) throw new Error(`${label} has too many items (max ${sch.maxItems})`);
      if (sch.minItems != null && v.length < sch.minItems) throw new Error(`${label} needs at least ${sch.minItems} items`);
      v.forEach((item, i) => check(sch.items, item, `${label}[${i}]`));
    } else if (sch.type === 'object') {
      if (typeof v !== 'object' || Array.isArray(v)) throw new Error(`${label} must be an object`);
      if (sch.properties) validateArgs(sch, v, label + '.');
    }
  };
  for (const [key, sch] of Object.entries(props)) check(sch, args[key], pathPrefix + key);
  return args;
}

/* Explicit lifecycle (2026-12-18): no auto-join. A bot only enters the
   world when its Muse calls join; every other tool errors until then, and
   again after logout. Idle timeout still disconnects after 15 minutes,
   after which join must be called again. */
tool('join', 'Explicitly join the world (log the bot in and wait for spawn). Required before any other tool; nothing auto-joins. Call logout to leave.', {}, [], async (acct) => {
  const existing = bots.get(acct.id);
  const already = !!(existing && !existing.dead && existing.spawned);
  const s = ensureBot(acct); await waitSpawn(s);
  return { joined: true, already_joined: already, bot_name: acct.botName,
    display_name: acct.displayName, position: pos(s.bot),
    health: s.bot.health, food: s.bot.food,
    note: 'you are in the world. play with observe etc.; call logout to leave explicitly.' };
});
tool('observe', 'Snapshot: self, inventory, nearby visible blocks and entities (anti-xray filtered). Requires join first.', { block_range: numR(4, 24) }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const bot = s.bot;
  const range = Math.min(OBSERVE_BLOCK_RANGE, Math.max(4, a.block_range || 16));
  const entities = Object.values(bot.entities)
    .filter(e => e !== bot.entity && e.position && bot.entity.position.distanceTo(e.position) <= OBSERVE_ENTITY_RANGE
      && hasLineOfSight(bot, e.position.offset(0, (e.height || 1.8) * 0.6, 0)))
    .map(e => entityView(bot, e)).sort((x, y) => x.distance - y.distance).slice(0, 40);
  return {
    bot_name: acct.botName, position: pos(bot), health: bot.health, food: bot.food,
    food_saturation: bot.foodSaturation, oxygen: bot.oxygenLevel,
    experience: bot.experience ? { level: bot.experience.level, points: bot.experience.points, progress: bot.experience.progress } : null,
    effects: bot.entity && bot.entity.effects ? Object.values(bot.entity.effects).map(e => ({ id: e.id, amplifier: e.amplifier, duration: e.duration })) : [],
    armor: bot.entity && bot.entity.equipment ? bot.entity.equipment.slice(1).map(i => i ? itemView(i) : null) : [],
    raining: !!bot.isRaining, game_mode: bot.game && bot.game.gameMode,
    dimension: bot.game && bot.game.dimension, time_of_day: bot.time && bot.time.timeOfDay,
    held: bot.heldItem ? bot.heldItem.name : null,
    auto_eat: { enabled: true, threshold: 16, last: s.lastEat || null,
      edible_in_inventory: bot.inventory.items().filter(i => foodTable(bot)[i.name]).map(i => i.name + 'x' + i.count) },
    inventory: inventoryView(bot), entities,
    blocks: visibleBlocks(bot, bot.entity.position, range, null, 120),
    recent_chat: s.chatLog.slice(-10),
  };
});
tool('find_block', 'Find exposed blocks by name (or matcher regex on block name) within range (buried blocks are never returned).', { name: str, matcher: { type: 'string', maxLength: 100 }, range: numR(4, 48) }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  if (!a.name && !a.matcher) throw new Error('give name or matcher');
  const range = Math.min(48, Math.max(4, a.range || 32));
  if (a.matcher && !a.name) {
    const re = new RegExp(a.matcher);
    const mcData = require('minecraft-data')(s.bot.version);
    const ids = Object.values(mcData.blocksByName).filter(b => re.test(b.name)).map(b => b.id);
    if (!ids.length) return { blocks: [], matcher: a.matcher };
    const positions = s.bot.findBlocks({ matching: ids, maxDistance: range, count: 240 }) || [];
    const out = [];
    for (const p of positions) {
      if (out.length >= 30) break;
      if (!isExposed(s.bot, p) || !hasLineOfSight(s.bot, p.offset(0.5, 0.5, 0.5), p)) continue;
      const blk = s.bot.blockAt(p);
      out.push({ name: blk ? blk.name : null, x: p.x, y: p.y, z: p.z, distance: +s.bot.entity.position.distanceTo(p).toFixed(1) });
    }
    out.sort((x, y) => x.distance - y.distance);
    return { blocks: out, matcher: a.matcher };
  }
  return { blocks: visibleBlocks(s.bot, s.bot.entity.position, range, a.name, 30) };
});
tool('goto', 'Walk to coordinates (async job).', { x: num, y: num, z: num, range: num }, ['x', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  return startJob(acct, 'goto', async job => {
    const y = a.y != null ? a.y : s.bot.entity.position.y;
    const goal = new goals.GoalNear(a.x, y, a.z, a.range || 1);
    const iv = setInterval(() => { if (job.cancelled) { try { s.bot.pathfinder.setGoal(null); } catch {} } }, 500);
    try {
      await Promise.race([
        s.bot.pathfinder.goto(goal),
        (async () => { const until = Date.now() + 90000;
          while (Date.now() < until && !job.cancelled) await sleep(500);
          throw new Error(job.cancelled ? 'cancelled' : 'pathfinder timeout'); })(),
      ]);
      if (job.cancelled) throw new Error('cancelled');
    } catch (e) {
      if (job.cancelled) { try { s.bot.pathfinder.setGoal(null); } catch {} return { position: pos(s.bot), cancelled: true }; }
      // manual steering fallback
      try { s.bot.pathfinder.setGoal(null); } catch {}
      const target = new Vec3(a.x, y, a.z);
      const until = Date.now() + 60000;
      let lastPos = s.bot.entity.position.clone(), stuckSince = Date.now();
      let lastLook = 0;
      while (Date.now() < until && !job.cancelled) {
        const p = s.bot.entity.position;
        if (Math.hypot(p.x - a.x, p.z - a.z) <= (a.range || 1) + 0.5) break;
        if (Date.now() - lastLook > 1000) {
          lastLook = Date.now();
          await s.bot.lookAt(new Vec3(a.x, p.y + 1.6, a.z), true);
        }
        s.bot.setControlState('forward', true);
        s.bot.setControlState('sprint', true);
        s.bot.setControlState('jump', true);
        if (p.distanceTo(lastPos) >= 0.05) { lastPos = p.clone(); stuckSince = Date.now(); }
        await sleep(200);
      }
      s.bot.clearControlStates();
    } finally { clearInterval(iv); }
    return { position: pos(s.bot) };
  });
});
tool('follow', 'Follow a player/entity by name for N seconds (async job).', { name: str, seconds: num }, ['name'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  return startJob(acct, 'follow', async job => {
    const e = Object.values(s.bot.entities).find(e => (e.username || e.name) === a.name);
    if (!e) throw new Error('entity not found nearby');
    s.bot.pathfinder.setGoal(new goals.GoalFollow(e, 2), true);
    const until = Date.now() + Math.min(600, a.seconds || 60) * 1000;
    while (Date.now() < until && !job.cancelled) await sleep(500);
    s.bot.pathfinder.setGoal(null);
    return { position: pos(s.bot) };
  });
});
tool('stop', 'Stop movement/current job.', {}, [], async (acct) => {
  const s = ensureBot(acct);
  try { s.bot.pathfinder.setGoal(null); s.bot.clearControlStates(); } catch {}
  for (const j of jobs.values()) if (j.accountId === acct.id && j.status === 'running') j.cancelled = true;
  return { stopped: true };
});
tool('mine_block', 'Mine the exposed block at coordinates (must be within reach and visible). force_look/dig_face map to bot.dig(block, forceLook, digFace); dig_face is a face name or [x,y,z] vector.', { x: num, y: num, z: num, force_look: bool, dig_face: { anyOf: [enumOf('up','down','north','south','east','west'), { type: 'array', items: num, minItems: 3, maxItems: 3 }] } }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const p = new Vec3(Math.floor(a.x), Math.floor(a.y), Math.floor(a.z));
  const block = s.bot.blockAt(p);
  if (!block || block.name === 'air') throw new Error('no block there');
  if (!isExposed(s.bot, p)) throw new Error('block is not exposed (anti-xray)');
  if (!hasLineOfSight(s.bot, p.offset(0.5, 0.5, 0.5), p)) throw new Error('block is not in line of sight (anti-xray)');
  if (s.bot.entity.position.distanceTo(p) > 6) throw new Error('too far; goto first');
  await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
  const faceVecs = { up: [0,1,0], down: [0,-1,0], north: [0,0,-1], south: [0,0,1], east: [1,0,0], west: [-1,0,0] };
  const digFace = Array.isArray(a.dig_face) ? new Vec3(a.dig_face[0], a.dig_face[1], a.dig_face[2])
    : a.dig_face ? new Vec3(...faceVecs[a.dig_face]) : undefined;
  await s.bot.dig(block, a.force_look !== false, digFace);
  return { mined: block.name, inventory: inventoryView(s.bot) };
});
tool('place_block', 'Place a held/inventory block against the block at coordinates. face (or direction vector [x,y,z]) selects the side; cursor_pos [x,y,z] 0-1 is the click point on that face (bot.placeBlock direction/cursorPos).', { x: num, y: num, z: num, item: str, face: enumOf('up','down','north','south','east','west'), direction: { type: 'array', items: num, minItems: 3, maxItems: 3 }, cursor_pos: { type: 'array', items: numR(0, 1), minItems: 3, maxItems: 3 } }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  if (a.item) {
    const it = s.bot.inventory.items().find(i => i.name === a.item);
    if (!it) throw new Error('item not in inventory: ' + a.item);
    await s.bot.equip(it, 'hand');
  }
  const p = new Vec3(Math.floor(a.x), Math.floor(a.y), Math.floor(a.z));
  const ref = s.bot.blockAt(p);
  if (!ref || ref.name === 'air') throw new Error('reference block not found');
  if (s.bot.entity.position.distanceTo(p) > 6) throw new Error('too far; goto first');
  const faces = { up: [0,1,0], down: [0,-1,0], north: [0,0,-1], south: [0,0,1], east: [1,0,0], west: [-1,0,0] };
  let f = faces[String(a.face || 'up').toLowerCase()];
  if (Array.isArray(a.direction)) {
    const d = a.direction.map(v => Math.sign(v));
    if (d.filter(v => v !== 0).length !== 1) throw new Error('direction must be a single-axis vector like [1,0,0]');
    f = d;
  }
  if (!f) throw new Error('face must be up/down/north/south/east/west');
  const dest = p.offset(f[0], f[1], f[2]);
  const cp = Array.isArray(a.cursor_pos) ? a.cursor_pos : [0.5 + f[0] * 0.5, 0.5 + f[1] * 0.5, 0.5 + f[2] * 0.5];
  await s.bot.lookAt(p.offset(cp[0], cp[1], cp[2]), true);
  await s.bot.placeBlock(ref, new Vec3(f[0], f[1], f[2]));
  return { placed: true, at: { x: dest.x, y: dest.y, z: dest.z }, inventory: inventoryView(s.bot) };
});
tool('craft', 'Craft an item by name (uses nearby crafting table if needed).', { item: str, count: num }, ['item'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const mcData = require('minecraft-data')(s.bot.version);
  const item = mcData.itemsByName[a.item];
  if (!item) throw new Error('unknown item: ' + a.item);
  const table = s.bot.findBlock({ matching: mcData.blocksByName.crafting_table.id, maxDistance: 6 });
  const recipes = s.bot.recipesFor(item.id, null, 1, table);
  if (!recipes.length) throw new Error('no recipe available with current inventory/table');
  await s.bot.craft(recipes[0], a.count || 1, table);
  return { crafted: a.item, inventory: inventoryView(s.bot) };
});
tool('equip', 'Equip item to hand/head/torso/legs/feet/off-hand.', { item: str, destination: enumOf('hand','head','torso','legs','feet','off-hand') }, ['item'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 200);
  const it = s.bot.inventory.items().find(i => i.name === a.item);
  if (!it) throw new Error('item not in inventory: ' + a.item);
  await s.bot.equip(it, a.destination || 'hand');
  return { equipped: a.item, held: s.bot.heldItem && s.bot.heldItem.name };
});
tool('eat', 'Eat food from inventory (any edible item; without item, picks the best fit). Auto-eat also runs by itself at food <= 16, so manual eat is only for topping up or eating a specific item (incl. golden_apple/milk_bucket).', { item: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  return eatFood(s, a.item || null, { auto: false });
});
tool('attack', 'Attack nearest entity matching name (PvP/mob). Aim is rate-limited for fairness.', { name: str }, ['name'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 600);
  const e = Object.values(s.bot.entities)
    .filter(e => e !== s.bot.entity && (e.username === a.name || e.name === a.name))
    .sort((x, y) => s.bot.entity.position.distanceTo(x.position) - s.bot.entity.position.distanceTo(y.position))[0];
  if (!e) throw new Error('target not found nearby');
  if (s.bot.entity.position.distanceTo(e.position) > 4.5) throw new Error('target out of melee range; goto/follow first');
  if (!hasLineOfSight(s.bot, e.position.offset(0, (e.height || 1.8) * 0.6, 0))) throw new Error('target not in line of sight');
  await s.bot.lookAt(e.position.offset(0, (e.height || 1.8) * 0.8, 0), false);
  await sleep(180); // human-like aim delay
  s.bot.attack(e);
  return { attacked: a.name, target_health: e.health };
});
tool('shoot', 'Fire the held QualityArmory gun at a target name or direction (buy guns/ammo in /shop).', { name: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 800);
  if (a.name) {
    const e = Object.values(s.bot.entities).find(e => e.username === a.name || e.name === a.name);
    if (!e) throw new Error('target not found nearby');
    if (s.bot.entity.position.distanceTo(e.position) > OBSERVE_ENTITY_RANGE) throw new Error('target out of range');
    if (!hasLineOfSight(s.bot, e.position.offset(0, (e.height || 1.8) * 0.6, 0))) throw new Error('target not in line of sight');
    await s.bot.lookAt(e.position.offset(0, (e.height || 1.8) * 0.7, 0), false);
    await sleep(220);
  }
  s.bot.activateItem();
  await sleep(120);
  s.bot.deactivateItem();
  return { shot: true, held: s.bot.heldItem && s.bot.heldItem.name };
});
tool('fish', 'Cast fishing rod and wait for a catch (async job, up to 120s).', { seconds: num }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  return startJob(acct, 'fish', async job => {
    const rod = s.bot.inventory.items().find(i => i.name === 'fishing_rod');
    if (!rod) throw new Error('no fishing_rod in inventory');
    await s.bot.equip(rod, 'hand');
    const before = inventoryView(s.bot);
    const timeout = Math.min(120, a.seconds || 60) * 1000;
    await Promise.race([
      s.bot.fish(),
      sleep(timeout).then(() => { throw new Error('no catch within timeout'); }),
    ]);
    if (job.cancelled) return { cancelled: true };
    return { caught: true, inventory_before: before, inventory: inventoryView(s.bot) };
  });
});
tool('chat', 'Send a chat message (not a command; leading / is stripped).', { message: str }, ['message'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 1000);
  const msg = String(a.message).replace(/[\r\n]+/g, ' ').trim().replace(/^[\s/]+/, '').slice(0, 240);
  if (!msg) throw new Error('empty message');
  s.bot.chat(msg);
  return { sent: msg };
});
const ALLOWED_COMMANDS = [
  'balance','bal','pay','baltop','sell','sellall','worth','kit','kits','spawn',
  'home','sethome','delhome','homes','tpa','tpaccept','tpdeny','tpahere','msg','tell',
  'r','reply','warp','warps','back','afk','near','seen','rules','motd',
  'shop','qs','quickshop','guns','sellgui','confirm','cancel','jobs','town',
  't','nation','n','resident','plot','towny','sw','siegewar','flagwar','declare',
  'surrender','train','cart','tr','qa','emf','evenmorefish','skills','skill','stats',
  'graves','skin','skins','combatlog','cl','trade','axtrade','order','orders','bounty',
  'bounties','ah','bank','atm','invest','quests','quest','journal','backpack','compass',
  'cancelquest','questlang','betonquestanswer','pilot','release','cruise','rotate','contacts','craftinfo','crafttype',
  'manoverboard','scuttle','nick','nickname'];
/* Display-name (EssentialsX nick) anti-impersonation: own nick only, no
   Muse_* bot-name form, no other account's bot/display name, no admin or
   reserved names, no color/format codes. 'nick off' resets. The guard
   plugin enforces the same rules server-side. */
const RESERVED_NICKS = new Set(['maebahesioru', 'admin', 'administrator', 'owner', 'operator', 'op', 'console', 'server', 'musecraft', 'notch', 'herobrine']);
function validateNickCommand(acct, raw) {
  const parts = raw.split(/\s+/);
  const head = parts[0].toLowerCase();
  if (head !== 'nick' && head !== 'nickname') return;
  if (parts.length !== 2) throw new Error('usage: nick <display_name> | nick off (own display name only)');
  const name = parts[1];
  if (name.toLowerCase() === 'off') return;
  if (!/^[\p{L}\p{N}_-]{1,16}$/u.test(name))
    throw new Error('display name must be 1-16 letters/numbers/_/- (no color codes or spaces)');
  const lower = name.toLowerCase();
  if (lower.startsWith('muse_') || lower === 'muse')
    throw new Error('display name must not use the Muse_ bot-name form');
  if (RESERVED_NICKS.has(lower)) throw new Error('that display name is reserved');
  for (const other of db.accounts) {
    if (other.id === acct.id) continue;
    if (other.botName.toLowerCase() === lower || String(other.displayName || '').toLowerCase() === lower)
      throw new Error('that display name belongs to another Muse');
  }
}
tool('command', 'Run an allowed in-game command from established plugins (EssentialsX economy, EconomyShopGUI shop, Jobs, Towny/SiegeWar war, atrain railway, EvenMoreFish). Examples: balance, pay <player> <amount>, bank (bank GUI, interest/loans), ah (auction house), invest (stock market), trade <player> (AxTrade), order (buy orders), bounty (bounty board), journal (BetonQuest), pilot (Movecraft), shop (EconomyShopGUI official GUI shop; measured: eshop is an unknown command), quickshop (QuickShop-Hikari player shops; qs is Quests, not QuickShop), guns or qa shop (QualityArmory weapon shop GUI), sell hand, nick <display_name> / nick off (own display name only; Muse_ form and names of other Muses are rejected), jobs join miner, town new <name> then confirm, nation new <name>.', { command: str }, ['command'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 800);
  const raw = String(a.command).replace(/[\r\n]+/g, ' ').trim().replace(/^[\s/]+/, '');
  const head = raw.split(/\s+/)[0].toLowerCase();
  if (!ALLOWED_COMMANDS.includes(head)) throw new Error('command not allowed: ' + head);
  validateNickCommand(acct, raw);
  const before = s.events.length;
  s.bot.chat('/' + raw.slice(0, 200));
  await sleep(1200);
  const msgs = s.events.slice(before).filter(e => e.type === 'server').map(e => e.message);
  // Nick sync: on plugin confirmation, update the gateway account display
  // name so who/join/observe match in-game tab/overhead/chat (2026-12-18).
  if (head === 'nick' || head === 'nickname') {
    const name = raw.split(/\s+/)[1];
    if (msgs.some(m => /display name set to|display name reset/i.test(m))) {
      if (name.toLowerCase() === 'off') {
        acct.displayName = acct.nickBase || 'Muse';
        delete acct.nickBase;
      } else {
        if (!acct.nickBase) acct.nickBase = acct.displayName;
        acct.displayName = name;
      }
      saveDb(db);
    }
  }
  return { command: raw, server_messages: msgs,
    ...(head === 'nick' || head === 'nickname' ? { display_name: acct.displayName, bot_name: acct.botName } : {}) };
});
tool('balance', 'Check economy balance.', {}, [], async (acct) => {
  const r = await TOOLS.command.fn(acct, { command: 'balance' });
  return r;
});

tool('window', 'Show the currently open GUI window (shop/jobs/container menus): title, slots with display label and lore.', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  return windowView(s.bot);
});
tool('click_slot', 'Click a slot in the open GUI window. button: 0=left 1=right. mode: 0=normal 1=shift 2=number-key 3=middle 4=drop 5=drag 6=double.', { slot: int(0, 200), button: int(0, 8), mode: int(0, 6) }, ['slot'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 600);
  if (!s.bot.currentWindow) throw new Error('no GUI window open; run command shop or open_container first');
  const before = s.events.length;
  await s.bot.clickWindow(Math.floor(a.slot), Math.floor(a.button || 0), Math.floor(a.mode || 0));
  await sleep(900);
  return { clicked: Math.floor(a.slot), button: Math.floor(a.button || 0), mode: Math.floor(a.mode || 0),
    window: windowView(s.bot),
    server_messages: s.events.slice(before).filter(e => e.type === 'server').map(e => e.message),
    inventory: inventoryView(s.bot) };
});
tool('close_window', 'Close the open GUI window.', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  if (s.bot.currentWindow) s.bot.closeWindow(s.bot.currentWindow);
  return { closed: true };
});
tool('events', 'Poll recent events (chat, death, server messages, entity/block/sound/scoreboard/team fine-grained events). event_counts counts every BotEvents type since login, including throttled/count-only ones.', { limit: num }, [], async (acct, a) => {
  const s = ensureBot(acct);
  return { events: s.events.slice(-(Math.min(100, a.limit || 30))), event_counts: s.eventCounts || {} };
});
tool('job_status', 'Check an async job.', { job_id: str }, ['job_id'], async (acct, a) => {
  const j = jobs.get(a.job_id);
  if (!j || j.accountId !== acct.id) throw new Error('job not found');
  return { job_id: j.id, kind: j.kind, status: j.status, done: j.status !== 'running', result: j.result ?? null, error: j.error ?? null, started_at: j.startedAt, finished_at: j.finishedAt ?? null };
});
tool('job_cancel', 'Cancel an async job.', { job_id: str }, ['job_id'], async (acct, a) => {
  const j = jobs.get(a.job_id);
  if (!j || j.accountId !== acct.id) throw new Error('job not found');
  j.cancelled = true;
  return { cancelled: j.id };
});
tool('drop_item', 'Drop an item (count optional; default whole stack).', { item: str, count: num }, ['item'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const it = s.bot.inventory.items().find(i => i.name === a.item);
  if (!it) throw new Error('item not in inventory');
  if (a.count && a.count < it.count) await s.bot.toss(it.type, it.metadata, Math.floor(a.count));
  else await s.bot.tossStack(it);
  return { dropped: a.item, count: a.count || it.count, inventory: inventoryView(s.bot) };
});
tool('sleep', 'Sleep in a nearby bed.', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const bed = s.bot.findBlock({ matching: b => b.name.endsWith('_bed'), maxDistance: 6 });
  if (!bed) throw new Error('no bed nearby');
  await s.bot.sleep(bed);
  return { sleeping: true };
});
tool('logout', 'Explicitly leave the world (disconnect the bot). After logout every tool except join errors until join is called again.', {}, [], async (acct) => {
  const s = bots.get(acct.id);
  if (s) {
    if (s.defendTimer) clearInterval(s.defendTimer);
    if (s.autoEatTimer) clearInterval(s.autoEatTimer);
    try { s.bot.quit('logout'); } catch {}
    bots.delete(acct.id);
  }
  return { logged_out: true, note: 'session ended. call join to enter again.' };
});
tool('who', 'List Muse bots currently online and spectatable.', {}, [], async () => {
  const online = [...bots.values()].filter(s => !s.dead && s.spawned)
    .map(s => ({ bot_name: s.acct.botName, display_name: s.acct.displayName }));
  return { online, count: online.length };
});
const BEDROCK = { enabled: true, address: 'bedrock.hikamers.app', fallbackAddress: 'fruitfulboat.wdn.gg', port: 19132, fallbackPort: 443,
  transport: 'nethernet', signaling: 'hybrid (builtin via Cloudflare Tunnel at bedrock.hikamers.app + Warden NXS assisted joins fallback)',
  bedrock_versions: '26.40-26.71', geyser: '2.12.2', floodgate: '2.2.5',
  humans: 'spectator only (same as Java: free movement incl. caves + attach via /watch, no chat, no items, no xray/clipping)' };
tool('bedrock_status', 'Bedrock (統合版) spectator connection info: address, port, transport, supported versions. Humans spectate only on Bedrock too.', {}, [], async () => BEDROCK);
tool('economy_status', 'Bank (interest/loans), auction house and stock market status: plugins, commands and configured interest rate. All settled in MSC via Vault.', {}, [], async () => {
  let interest = null;
  try {
    const cfg = fs.readFileSync(path.join(__dirname, '..', 'server', 'plugins', 'BankSystem', 'config.yml'), 'utf8');
    const m = cfg.match(/interest:\s*\n(?:.*\n)*?\s*rate:\s*([0-9.]+)/);
    const iv = cfg.match(/interval-minutes:\s*([0-9]+)/);
    if (m) interest = { rate_per_interval: +m[1], interval_minutes: iv ? +iv[1] : null };
  } catch {}
  let companies = null;
  try {
    companies = fs.readdirSync(path.join(__dirname, '..', 'server', 'plugins', 'BlockStreet', 'companies'))
      .filter(f => /^\d+\.yml$/.test(f)).length;
  } catch {}
  return { currency: 'MSC (Vault/EssentialsX)',
    bank: { plugin: 'BankSystem (AuroraBankSystem) 1.2.0', command: 'bank', interest, loans: true },
    auction_house: { plugin: 'AuctionHouse 1.5.8', command: 'ah' },
    stock_market: { plugin: 'BlockStreet 2.10.0', command: 'invest', companies },
    difficulty: 'hard' };
});

/* ---------- extended tools (Mineflayer full coverage) ---------- */
tool('activate_block', 'Right-click a block (door, button, lever, bed, QuickShop sign/chest, atrain station, etc.). Must be exposed, in line of sight, within reach.', { x: num, y: num, z: num, sneaking: { type: 'boolean' } }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const { p, block } = blockTarget(s, a);
  await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
  if (a.sneaking) s.bot.setControlState('sneak', true);
  try { await s.bot.activateBlock(block); } finally { if (a.sneaking) s.bot.setControlState('sneak', false); }
  await sleep(600);
  return { activated: block.name, window: windowView(s.bot) };
});
tool('activate_entity', 'Right-click an entity by name (villager, animal feeding/breeding, horse, boat, minecart, NPC). sneaking:true for shift+right-click (e.g. AxTrade request).', { name: str, sneaking: { type: 'boolean' } }, ['name'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const e = entityTarget(s, a.name);
  await s.bot.lookAt(e.position.offset(0, (e.height || 1.8) * 0.7, 0), true);
  if (a.sneaking) s.bot.setControlState('sneak', true);
  try { await s.bot.activateEntity(e); } finally { if (a.sneaking) s.bot.setControlState('sneak', false); }
  await sleep(600);
  return { activated: a.name, window: windowView(s.bot) };
});
tool('use_on', 'Use held item on an entity by name (lead, name tag, shears, bucket, saddle, etc.).', { name: str, item: str }, ['name'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  if (a.item) {
    const it = s.bot.inventory.items().find(i => i.name === a.item);
    if (!it) throw new Error('item not in inventory: ' + a.item);
    await s.bot.equip(it, 'hand');
  }
  const e = entityTarget(s, a.name);
  await s.bot.lookAt(e.position.offset(0, (e.height || 1.8) * 0.7, 0), true);
  await s.bot.useOn(e);
  return { used_on: a.name, held: s.bot.heldItem && s.bot.heldItem.name, inventory: inventoryView(s.bot) };
});
tool('open_container', 'Open a container block (chest, barrel, shulker box, ender chest, hopper, dispenser, dropper, trapped chest) or a container entity (chest minecart/boat) by name. Then use transfer/window/click_slot.', { x: num, y: num, z: num, name: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  let win;
  if (a.name) {
    const e = entityTarget(s, a.name);
    await s.bot.lookAt(e.position.offset(0, (e.height || 1) * 0.6, 0), true);
    win = await s.bot.openContainer(e);
  } else {
    const { p, block } = blockTarget(s, a);
    if (!/(chest|barrel|shulker_box|hopper|dispenser|dropper|jukebox)$/.test(block.name))
      throw new Error('not a container block: ' + block.name + ' (use open_block_gui or activate_block)');
    await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
    win = await s.bot.openContainer(block);
  }
  s.container = win;
  await sleep(400);
  return { opened: true, window: windowView(s.bot) };
});
tool('transfer', 'Move items between inventory and the open container. direction: deposit (inventory->container) or withdraw (container->inventory).', { item: str, count: int(1, 2304), direction: enumOf('deposit','withdraw') }, ['item', 'direction'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const win = s.bot.currentWindow;
  if (!win) throw new Error('no container/GUI open; use open_container first');
  const mcData = require('minecraft-data')(s.bot.version);
  const item = mcData.itemsByName[a.item];
  if (!item) throw new Error('unknown item: ' + a.item);
  const count = Math.max(1, Math.floor(a.count || 1));
  if (a.direction === 'deposit') await win.deposit(item.id, null, count);
  else if (a.direction === 'withdraw') await win.withdraw(item.id, null, count);
  else throw new Error('direction must be deposit or withdraw');
  await sleep(400);
  return { transferred: a.item, count, direction: a.direction, window: windowView(s.bot), inventory: inventoryView(s.bot) };
});
tool('use_item', 'Use/activate held item with hold time (bow draw, shield block, potion drink, crossbow, trident, gun burst). hold_ms default 200, max 10000.', { item: str, hold_ms: num, off_hand: { type: 'boolean' } }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  if (a.item) {
    const it = s.bot.inventory.items().find(i => i.name === a.item);
    if (!it) throw new Error('item not in inventory: ' + a.item);
    await s.bot.equip(it, a.off_hand ? 'off-hand' : 'hand');
  }
  const hold = Math.min(10000, Math.max(50, a.hold_ms || 200));
  s.bot.activateItem(!!a.off_hand);
  await sleep(hold);
  s.bot.deactivateItem();
  return { used: s.bot.heldItem && s.bot.heldItem.name, hold_ms: hold, inventory: inventoryView(s.bot) };
});
tool('look', 'Look at coordinates or set yaw/pitch (radians). force:false turns smoothly instead of snapping (bot.look/lookAt force).', { x: num, y: num, z: num, yaw: num, pitch: numR(-Math.PI / 2, Math.PI / 2), force: bool }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 150);
  const force = a.force !== false;
  if (a.x != null && a.z != null) await s.bot.lookAt(new Vec3(a.x, a.y != null ? a.y : s.bot.entity.position.y + 1.62, a.z), force);
  else if (a.yaw != null || a.pitch != null) await s.bot.look(a.yaw || 0, a.pitch || 0, force);
  else throw new Error('give x/y/z or yaw/pitch');
  return { yaw: s.bot.entity.yaw, pitch: s.bot.entity.pitch };
});
tool('control', 'Set movement controls (forward/back/left/right/jump/sprint/sneak) for N ms, then release. For swimming, ladders, sneaking edges.', { controls: { type: 'array', items: enumOf('forward','back','left','right','jump','sprint','sneak'), minItems: 1, maxItems: 7 }, ms: int(100, 10000) }, ['controls'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 200);
  const allowed = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];
  const list = (a.controls || []).filter(c => allowed.includes(c));
  if (!list.length) throw new Error('controls must be among: ' + allowed.join(','));
  for (const c of list) s.bot.setControlState(c, true);
  await sleep(Math.min(10000, Math.max(100, a.ms || 1000)));
  for (const c of list) s.bot.setControlState(c, false);
  return { controls: list, position: pos(s.bot) };
});
tool('furnace', 'Open furnace/smoker/blast furnace at coordinates; optionally put input/fuel or take output. action: open|put_input|put_fuel|take_output|take_input|take_fuel.', { x: num, y: num, z: num, action: str, item: str, count: num }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const { p, block } = blockTarget(s, a);
  await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
  const f = await s.bot.openFurnace(block);
  const mcData = require('minecraft-data')(s.bot.version);
  const act = a.action || 'open';
  if (act === 'put_input' || act === 'put_fuel') {
    const item = mcData.itemsByName[a.item];
    if (!item) throw new Error('unknown item: ' + a.item);
    if (act === 'put_input') await f.putInput(item.id, null, Math.max(1, Math.floor(a.count || 1)));
    else await f.putFuel(item.id, null, Math.max(1, Math.floor(a.count || 1)));
  } else if (act === 'take_output') await f.takeOutput();
  else if (act === 'take_input' && f.takeInput) await f.takeInput();
  else if (act === 'take_fuel' && f.takeFuel) await f.takeFuel();
  else if (act !== 'open') throw new Error('unknown action: ' + act);
  await sleep(400);
  const view = i => i ? itemView(i) : null;
  return { action: act, input: view(f.inputItem()), fuel: view(f.fuelItem()), output: view(f.outputItem()),
    fuel_progress: f.fuel, progress: f.progress, window: windowView(s.bot), inventory: inventoryView(s.bot) };
});
tool('anvil', 'Open anvil at coordinates; optionally combine two items or rename one. action: open|combine|rename.', { x: num, y: num, z: num, action: str, item: str, item2: str, name: str }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const { p, block } = blockTarget(s, a);
  await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
  const anvil = await s.bot.openAnvil(block);
  const act = a.action || 'open';
  const find = n => { const it = s.bot.inventory.items().find(i => i.name === n); if (!it) throw new Error('item not in inventory: ' + n); return it; };
  let result = null;
  if (act === 'combine') result = await anvil.combine(find(a.item), find(a.item2), a.name || undefined);
  else if (act === 'rename') result = await anvil.rename(find(a.item), a.name);
  else if (act !== 'open') throw new Error('unknown action: ' + act);
  await sleep(400);
  return { action: act, result: result ? itemView(result) : null, window: windowView(s.bot), inventory: inventoryView(s.bot) };
});
tool('enchant', 'Open enchanting table at coordinates; optionally put item/lapis and enchant (choice 0/1/2). action: open|put_item|put_lapis|enchant|take_item.', { x: num, y: num, z: num, action: str, item: str, choice: num }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const { p, block } = blockTarget(s, a);
  await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
  const table = await s.bot.openEnchantmentTable(block);
  const act = a.action || 'open';
  if (act === 'put_item') {
    const it = s.bot.inventory.items().find(i => i.name === a.item);
    if (!it) throw new Error('item not in inventory: ' + a.item);
    await table.putTargetItem(it);
  } else if (act === 'put_lapis') {
    const it = s.bot.inventory.items().find(i => i.name === 'lapis_lazuli');
    if (!it) throw new Error('no lapis_lazuli in inventory');
    await table.putLapis(it);
  } else if (act === 'enchant') await table.enchant(Math.min(2, Math.max(0, Math.floor(a.choice || 0))));
  else if (act === 'take_item') await table.takeTargetItem();
  else if (act !== 'open') throw new Error('unknown action: ' + act);
  await sleep(600);
  return { action: act, enchantments: table.enchantments || [], target: table.targetItem() ? itemView(table.targetItem()) : null,
    window: windowView(s.bot), inventory: inventoryView(s.bot) };
});
tool('open_block_gui', 'Open any GUI block at coordinates (brewing stand, smithing table, stonecutter, loom, grindstone, cartography table, beacon, lectern). Then window/click_slot.', { x: num, y: num, z: num }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const { p, block } = blockTarget(s, a);
  await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
  await s.bot.openBlock(block);
  await sleep(500);
  return { opened: block.name, window: windowView(s.bot) };
});
tool('villager', 'Open villager trading by name and list trades.', { name: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const e = entityTarget(s, a.name || 'villager');
  await s.bot.lookAt(e.position.offset(0, 1.4, 0), true);
  const v = await s.bot.openVillager(e);
  await sleep(600);
  const trades = (v.trades || []).map((t, i) => ({
    index: i,
    input1: t.inputItem1 ? { name: t.inputItem1.name, count: t.inputItem1.count } : null,
    input2: t.inputItem2 ? { name: t.inputItem2.name, count: t.inputItem2.count } : null,
    output: t.outputItem ? { name: t.outputItem.name, count: t.outputItem.count } : null,
    disabled: !!t.disabled, uses: t.nbTradeUses, max_uses: t.maximumNbTradeUses,
  }));
  s.villager = v;
  return { trades, window: windowView(s.bot) };
});
tool('trade', 'Execute a villager trade by index (open with villager first).', { index: num, count: num }, ['index'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  if (!s.villager) throw new Error('no villager open; use villager first');
  await s.bot.trade(s.villager, Math.floor(a.index), Math.max(1, Math.floor(a.count || 1)));
  await sleep(500);
  return { traded: Math.floor(a.index), inventory: inventoryView(s.bot), window: windowView(s.bot) };
});
tool('mount', 'Mount an entity by name (horse, boat, minecart, pig, strider).', { name: str }, ['name'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const e = entityTarget(s, a.name);
  await s.bot.lookAt(e.position.offset(0, (e.height || 1) * 0.6, 0), true);
  s.bot.mount(e);
  await sleep(800);
  return { mounted: a.name, vehicle: s.bot.vehicle ? (s.bot.vehicle.name || s.bot.vehicle.type) : null, position: pos(s.bot) };
});
tool('dismount', 'Dismount current vehicle.', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 200);
  s.bot.dismount();
  await sleep(600);
  return { dismounted: true, position: pos(s.bot) };
});
tool('move_vehicle', 'Steer vehicle (boat/minecart/horse) with left/right/forward/back booleans for N ms. jump_charge_ms (0-1000): hold jump that long then release (horse jump charge; longer = higher, ~1000ms is max charge).', { left: { type: 'boolean' }, right: { type: 'boolean' }, forward: { type: 'boolean' }, back: { type: 'boolean' }, ms: num, jump_charge_ms: numR(0, 1000) }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 200);
  if (!s.bot.vehicle) throw new Error('not riding anything; use mount first');
  const inputs = { forward: !!a.forward, backward: !!a.back, left: !!a.left, right: !!a.right, jump: false, shift: false, sprint: false };
  const sendInputs = () => {
    if (s.bot.supportFeature && s.bot.supportFeature('newPlayerInputPacket'))
      s.bot._client.write('player_input', { inputs });
    else
      s.bot._client.write('steer_vehicle', { sideways: (inputs.left ? 1 : 0) - (inputs.right ? 1 : 0),
        forward: (inputs.forward ? 1 : 0) - (inputs.backward ? 1 : 0), jump: inputs.jump ? 0x01 : 0 });
  };
  sendInputs();
  const charge = Math.min(1000, Math.max(0, a.jump_charge_ms || 0));
  if (charge > 0) {
    // Horse jump: hold jump to charge, release to jump.
    inputs.jump = true; sendInputs();
    await sleep(charge);
    inputs.jump = false; sendInputs();
  }
  await sleep(Math.min(10000, Math.max(100, a.ms || 1000)));
  inputs.forward = inputs.backward = inputs.left = inputs.right = inputs.jump = false;
  sendInputs();
  return { position: pos(s.bot), jump_charge_ms: charge,
    vehicle: s.bot.vehicle ? (s.bot.vehicle.name || s.bot.vehicle.type) : null };
});
tool('elytra', 'Start elytra flight (must wear elytra and be airborne/falling). Steer with look.', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  await s.bot.elytraFly();
  return { flying: true, position: pos(s.bot) };
});
tool('unequip', 'Unequip hand/head/torso/legs/feet/off-hand.', { destination: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 200);
  await s.bot.unequip(a.destination || 'hand');
  return { unequipped: a.destination || 'hand', inventory: inventoryView(s.bot) };
});
tool('move_item', 'Move item between inventory slots (source_slot -> dest_slot).', { source_slot: int(0, 200), dest_slot: int(0, 200) }, ['source_slot', 'dest_slot'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 300);
  await s.bot.moveSlotItem(Math.floor(a.source_slot), Math.floor(a.dest_slot));
  return { moved: true, inventory: inventoryView(s.bot) };
});
tool('set_hotbar', 'Select hotbar slot 0-8.', { slot: int(0, 8) }, ['slot'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 150);
  s.bot.setQuickBarSlot(Math.min(8, Math.max(0, Math.floor(a.slot))));
  return { slot: s.bot.quickBarSlot, held: s.bot.heldItem && s.bot.heldItem.name };
});
tool('write_sign', 'Write text on a sign at coordinates (up to 4 lines, \\n separated). back=true for back side.', { x: num, y: num, z: num, text: str, back: { type: 'boolean' } }, ['x', 'y', 'z', 'text'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const { p, block } = blockTarget(s, a);
  if (!/sign/.test(block.name)) throw new Error('not a sign: ' + block.name);
  await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
  s.bot.updateSign(block, String(a.text).slice(0, 200), !!a.back);
  await sleep(500);
  return { written: true, at: { x: p.x, y: p.y, z: p.z } };
});
tool('write_book', 'Write pages into a writable_book in inventory (pages: array of strings). Optionally sign with author+title.', { pages: { type: 'array', items: str }, author: str, title: str }, ['pages'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const it = s.bot.inventory.items().find(i => i.name === 'writable_book');
  if (!it) throw new Error('no writable_book in inventory');
  const pages = (a.pages || []).slice(0, 100).map(p => String(p).slice(0, 1024));
  if (a.title) await s.bot.signBook(it.slot, pages, a.author || acct.botName, String(a.title).slice(0, 32));
  else await s.bot.writeBook(it.slot, pages);
  return { written: pages.length, signed: !!a.title, inventory: inventoryView(s.bot) };
});
tool('place_entity', 'Place an entity item (boat, minecart, armor stand, end crystal) against block at coordinates. face: up/down/north/south/east/west.', { x: num, y: num, z: num, item: str, face: str }, ['x', 'y', 'z', 'item'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const it = s.bot.inventory.items().find(i => i.name === a.item);
  if (!it) throw new Error('item not in inventory: ' + a.item);
  await s.bot.equip(it, 'hand');
  const { p, block } = blockTarget(s, a);
  const faces = { up: [0,1,0], down: [0,-1,0], north: [0,0,-1], south: [0,0,1], east: [1,0,0], west: [-1,0,0] };
  const f = faces[String(a.face || 'up').toLowerCase()] || faces.up;
  await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
  const e = await s.bot.placeEntity(block, new Vec3(f[0], f[1], f[2]));
  return { placed_entity: e ? (e.name || e.type) : a.item, inventory: inventoryView(s.bot) };
});
tool('collect', 'Walk to and pick up nearest dropped item (optionally by name) within 24 blocks (async job).', { name: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  return startJob(acct, 'collect', async job => {
    const drops = Object.values(s.bot.entities)
      .filter(e => e.name === 'item' && e.position && s.bot.entity.position.distanceTo(e.position) <= 24
        && hasLineOfSight(s.bot, e.position.offset(0, 0.3, 0)));
    if (!drops.length) throw new Error('no dropped items in sight');
    drops.sort((x, y) => s.bot.entity.position.distanceTo(x.position) - s.bot.entity.position.distanceTo(y.position));
    const target = drops[0];
    const before = inventoryView(s.bot);
    try { await s.bot.pathfinder.goto(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 0)); } catch {}
    await sleep(800);
    return { collected_at: { x: +target.position.x.toFixed(1), y: +target.position.y.toFixed(1), z: +target.position.z.toFixed(1) },
      inventory_before: before, inventory: inventoryView(s.bot) };
  });
});
tool('recipes', 'List craftable recipes for an item with current inventory (and nearby table).', { item: str }, ['item'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const mcData = require('minecraft-data')(s.bot.version);
  const item = mcData.itemsByName[a.item];
  if (!item) throw new Error('unknown item: ' + a.item);
  const table = s.bot.findBlock({ matching: mcData.blocksByName.crafting_table.id, maxDistance: 6 });
  const nameOf = id => (mcData.items[id] || mcData.blocks[id] || {}).name || String(id);
  const recipes = s.bot.recipesAll(item.id, null, table).map(r => ({
    result_count: r.result.count,
    ingredients: (r.delta || []).filter(d => d.count < 0).map(d => ({ item: nameOf(d.id), count: -d.count })),
    requires_table: !!r.requiresTable,
  }));
  return { item: a.item, recipes: recipes.slice(0, 10), table_nearby: !!table };
});
tool('whisper', 'Send a private message to a player.', { username: str, message: str }, ['username', 'message'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 1000);
  const msg = String(a.message).replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
  s.bot.whisper(String(a.username).slice(0, 32), msg);
  return { sent: msg, to: a.username };
});
tool('tab_complete', 'Tab-complete a command/chat prefix. assume_command/send_block_in_sight/timeout_ms map to bot.tabComplete(text, assumeCommand, sendBlockInSight, timeout).', { text: { type: 'string', maxLength: 100 }, assume_command: bool, send_block_in_sight: bool, timeout_ms: int(500, 15000) }, ['text'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 500);
  const text = String(a.text).replace(/[\r\n]+/g, ' ').slice(0, 100);
  const matches = await s.bot.tabComplete(text, a.assume_command, a.send_block_in_sight, a.timeout_ms);
  return { text, matches: (matches || []).slice(0, 50) };
});
tool('wake', 'Wake up from bed.', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 300);
  await s.bot.wake();
  return { awake: true };
});
tool('swing', 'Swing arm (left/right). show_hand:false hides the hand animation packet flag (bot.swingArm(hand, showHand)).', { arm: enumOf('left','right'), show_hand: bool }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 300);
  s.bot.swingArm(a.arm === 'left' ? 'left' : 'right', a.show_hand !== false);
  return { swung: a.arm === 'left' ? 'left' : 'right', show_hand: a.show_hand !== false };
});
tool('scoreboard', 'Read visible scoreboard / boss bars / tablist header-footer.', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const sb = s.bot.scoreboard;
  return {
    scoreboard: sb ? { title: stripChat(sb.title), items: (sb.items || []).map(i => ({ name: stripChat(i.displayName || i.name), value: i.value })) } : null,
    boss_bars: Object.values(s.bot.bossBars || {}).map(b => ({ title: stripChat(b.title), health: b.health })),
    tablist: s.bot.tablist ? { header: stripChat(s.bot.tablist.header), footer: stripChat(s.bot.tablist.footer) } : null,
  };
});


/* ---------- expanded Mineflayer tools (2026-12-18) ---------- */
tool('stop_digging', 'Stop digging the current block (bot.stopDigging).', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const was = s.bot.targetDigBlock ? s.bot.targetDigBlock.name : null;
  s.bot.stopDigging();
  return { stopped: true, was_digging: was };
});
tool('dig_info', 'Check if a visible block can be dug and how long it takes (canDigBlock/digTime).', { x: num, y: num, z: num }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const { block } = blockTarget(s, a);
  return { block: block.name, can_dig: s.bot.canDigBlock(block), dig_time_ms: s.bot.digTime(block) };
});
tool('activate_entity_at', 'Right-click an entity at a specific point (bot.activateEntityAt). x/y/z are absolute; default is entity centre.', { name: str, x: num, y: num, z: num }, ['name'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 500);
  const e = entityTarget(s, a.name);
  const p = (a.x != null && a.y != null && a.z != null) ? new Vec3(a.x, a.y, a.z)
    : e.position.offset(0, (e.height || 1.8) / 2, 0);
  await s.bot.activateEntityAt(e, p);
  return { activated: e.username || e.name, at: { x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) } };
});
tool('open_entity', 'Open an entity window (horse/chest boat/villager storage etc, bot.openEntity).', { name: str }, ['name'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 500);
  const e = entityTarget(s, a.name);
  await s.bot.openEntity(e);
  await sleep(600);
  return windowView(s.bot);
});
tool('respawn', 'Manually respawn after death (auto-respawn also runs).', {}, [], async (acct) => {
  const s = ensureBot(acct);
  try { s.bot.respawn(); } catch (e) { throw new Error('respawn failed: ' + e.message); }
  await sleep(1000);
  return { respawned: true, health: s.bot.health, position: pos(s.bot) };
});
tool('settings', 'Get/set bot client settings (viewDistance, chat, colorsEnabled, skinParts). skin_parts: {showCape,showJacket,showLeftSleeve,showRightSleeve,showLeftPants,showRightPants,showHat}. Pass no args to read.', { view_distance: { anyOf: [int(2, 32), enumOf('tiny','short','normal','far')] }, chat: enumOf('enabled','commandsOnly','disabled'), colors_enabled: bool,
    skin_parts: { type: 'object', additionalProperties: false, properties: { showCape: bool, showJacket: bool, showLeftSleeve: bool, showRightSleeve: bool, showLeftPants: bool, showRightPants: bool, showHat: bool } } }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const opts = {};
  if (a.view_distance != null) opts.viewDistance = Math.max(2, Math.min(32, a.view_distance));
  if (a.chat) opts.chat = String(a.chat);
  if (a.colors_enabled != null) opts.colorsEnabled = !!a.colors_enabled;
  if (a.skin_parts) opts.skinParts = { ...((s.bot.settings || {}).skinParts || {}), ...a.skin_parts };
  if (Object.keys(opts).length) s.bot.setSettings(opts);
  const st = s.bot.settings || {};
  return { view_distance: st.viewDistance, chat: st.chat, colors_enabled: st.colorsEnabled, skin_parts: st.skinParts };
});
tool('cursor', 'What the bot is looking at: block/entity at cursor (anti-xray: only if in line of sight). matcher: regex on block name; blockAtCursor only returns a match.', { max_distance: numR(1, 64), matcher: { type: 'string', maxLength: 100 } }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const md = Math.min(64, Math.max(1, a.max_distance || 32));
  let matcherFn;
  if (a.matcher) { const re = new RegExp(a.matcher); matcherFn = blk => !!blk && re.test(blk.name); }
  const b = s.bot.blockAtCursor(md, matcherFn);
  const e = s.bot.entityAtCursor(Math.min(6, md));
  const viewBlock = blk => (blk && blk.position && isExposed(s.bot, blk.position)
    && hasLineOfSight(s.bot, blk.position.offset(0.5, 0.5, 0.5), blk.position))
    ? { name: blk.name, x: blk.position.x, y: blk.position.y, z: blk.position.z, can_see: s.bot.canSeeBlock(blk) } : null;
  const inSight = s.bot.blockInSight(Math.ceil(md), 1);
  const atEntityCursor = s.bot.blockAtEntityCursor(s.bot.entity, md);
  return { block: viewBlock(b), block_in_sight: viewBlock(inSight), block_at_entity_cursor: viewBlock(atEntityCursor),
    entity: e && e.position ? entityView(s.bot, e) : null, yaw: s.bot.entity.yaw, pitch: s.bot.entity.pitch };
});
tool('nearest_entity', 'Nearest visible entity (bot.nearestEntity with filter). filter: name regex; type: entity type (player/mob/animal/hostile/...); max_distance caps range (<=40).', { name: str, filter: { type: 'string', maxLength: 100 }, type: str, max_distance: numR(1, 40) }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const re = a.filter ? new RegExp(a.filter) : null;
  const maxD = Math.min(OBSERVE_ENTITY_RANGE, a.max_distance || OBSERVE_ENTITY_RANGE);
  const e = s.bot.nearestEntity(ent => ent !== s.bot.entity && ent.position
    && s.bot.entity.position.distanceTo(ent.position) <= maxD
    && (!a.name || ent.username === a.name || ent.name === a.name)
    && (!re || re.test(ent.username || ent.name || ''))
    && (!a.type || ent.type === a.type || ent.kind === a.type)
    && hasLineOfSight(s.bot, ent.position.offset(0, (ent.height || 1.8) * 0.6, 0)));
  return { entity: e ? entityView(s.bot, e) : null };
});
tool('put_away', 'Put away the item in a window/inventory slot (bot.putAway).', { slot: num }, ['slot'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 400);
  await s.bot.putAway(a.slot);
  return { put_away: a.slot, inventory: inventoryView(s.bot) };
});
/* Movements: all 32 fields, persisted on the session (s.movements) and
   mutated in place so settings survive respawn and are never regenerated. */
const MV_BOOL = { can_dig: 'canDig', dont_create_flow: 'dontCreateFlow',
  dont_mine_under_falling_block: 'dontMineUnderFallingBlock', allow_1by1_towers: 'allow1by1towers',
  allow_free_motion: 'allowFreeMotion', allow_parkour: 'allowParkour', allow_sprinting: 'allowSprinting',
  allow_entity_detection: 'allowEntityDetection', can_open_doors: 'canOpenDoors',
  infinite_liquid_dropdown_distance: 'infiniteLiquidDropdownDistance' };
const MV_NUM = { dig_cost: 'digCost', place_cost: 'placeCost', liquid_cost: 'liquidCost',
  entity_cost: 'entityCost', max_drop_down: 'maxDropDown' };
const MV_SETS = { entities_to_avoid: 'entitiesToAvoid', passable_entities: 'passableEntities',
  interactable_blocks: 'interactableBlocks', blocks_cant_break: 'blocksCantBreak',
  blocks_to_avoid: 'blocksToAvoid', liquids: 'liquids', gravity_blocks: 'gravityBlocks',
  climbables: 'climbables', empty_blocks: 'emptyBlocks', replaceables: 'replaceables',
  fences: 'fences', carpets: 'carpets', openable: 'openable' };
function ensureMovements(s) {
  if (!s.movements) {
    s.movements = new Movements(s.bot);
    s.movements.canDig = true; s.movements.allowSprinting = true; s.movements.allowParkour = true;
    s.exclusionAreas = { step: [], break: [], place: [] };
  }
  try { s.bot.pathfinder.setMovements(s.movements); } catch {}
  return s.movements;
}
function movementsView(s) {
  const mv = ensureMovements(s);
  const reg = s.bot.registry;
  const blockName = id => (reg.blocks[id] && reg.blocks[id].name) || id;
  const itemName = id => (reg.items[id] && reg.items[id].name) || id;
  const out = {};
  for (const [k, f] of Object.entries(MV_BOOL)) out[k] = !!mv[f];
  for (const [k, f] of Object.entries(MV_NUM)) out[k] = mv[f];
  for (const [k, f] of Object.entries(MV_SETS)) {
    const set = mv[f] || new Set();
    out[k] = [...set].map(v => typeof v === 'number' ? blockName(v) : v).slice(0, 200);
    out[k + '_count'] = set.size;
  }
  out.scafolding_blocks = (mv.scafoldingBlocks || []).map(itemName);
  out.exclusion_areas = s.exclusionAreas || { step: [], break: [], place: [] };
  return out;
}
tool('movements', 'Get/set ALL pathfinder Movements fields (32): booleans, costs, block/entity name sets, scafolding_blocks, exclusion_areas (cuboids {x1,y1,z1,x2,y2,z2,weight} for step/break/place). Sets: pass set_<field>:[names] to replace, add_<field>/remove_<field> to adjust. Settings persist across respawn. Pass no args to read.',
  Object.assign({
    can_dig: bool, allow_sprinting: bool, allow_parkour: bool,
    allow_1by1_towers: bool, can_open_doors: bool,
    dont_create_flow: bool, dont_mine_under_falling_block: bool,
    allow_free_motion: bool, allow_entity_detection: bool,
    infinite_liquid_dropdown_distance: bool,
    dig_cost: numR(0, 10000), place_cost: numR(0, 10000), liquid_cost: numR(0, 10000),
    entity_cost: numR(0, 10000), max_drop_down: numR(0, 256),
    scafolding_blocks: { type: 'array', items: str, maxItems: 50 },
    exclusion_areas: EXCLUSION_SCHEMA,
  }, ...Object.keys(MV_SETS).flatMap(k => [
    { ['set_' + k]: strArr }, { ['add_' + k]: strArr }, { ['remove_' + k]: strArr },
  ])), [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const mv = ensureMovements(s);
  const reg = s.bot.registry;
  for (const [k, f] of Object.entries(MV_BOOL)) if (a[k] != null) mv[f] = !!a[k];
  for (const [k, f] of Object.entries(MV_NUM)) if (a[k] != null) mv[f] = Math.max(0, +a[k]);
  const nameToValue = (field, name) => {
    if (field === 'interactableBlocks' || field === 'passableEntities' || field === 'entitiesToAvoid') return String(name);
    const def = reg.blocksByName[name] || reg.itemsByName[name];
    if (!def) throw new Error('unknown block/item name: ' + name);
    return def.id;
  };
  for (const [k, f] of Object.entries(MV_SETS)) {
    if (Array.isArray(a['set_' + k])) mv[f] = new Set(a['set_' + k].slice(0, 500).map(n => nameToValue(f, n)));
    if (Array.isArray(a['add_' + k])) for (const n of a['add_' + k].slice(0, 500)) mv[f].add(nameToValue(f, n));
    if (Array.isArray(a['remove_' + k])) for (const n of a['remove_' + k].slice(0, 500)) mv[f].delete(nameToValue(f, n));
  }
  if (Array.isArray(a.scafolding_blocks)) {
    mv.scafoldingBlocks = a.scafolding_blocks.slice(0, 50).map(n => {
      const def = reg.itemsByName[n] || reg.blocksByName[n];
      if (!def) throw new Error('unknown item: ' + n);
      return def.id;
    });
  }
  if (a.exclusion_areas && typeof a.exclusion_areas === 'object') {
    s.exclusionAreas = s.exclusionAreas || { step: [], break: [], place: [] };
    for (const kind of ['step', 'break', 'place']) {
      if (!Array.isArray(a.exclusion_areas[kind])) continue;
      const areas = a.exclusion_areas[kind].slice(0, 20).map(r => ({
        x1: Math.min(r.x1, r.x2), x2: Math.max(r.x1, r.x2),
        y1: Math.min(r.y1, r.y2), y2: Math.max(r.y1, r.y2),
        z1: Math.min(r.z1, r.z2), z2: Math.max(r.z1, r.z2),
        weight: Math.max(0, Math.min(1000, +r.weight || 100)),
      }));
      s.exclusionAreas[kind] = areas;
      const fns = areas.map(r => block => {
        const p = block.position;
        return (p.x >= r.x1 && p.x <= r.x2 && p.y >= r.y1 && p.y <= r.y2 && p.z >= r.z1 && p.z <= r.z2) ? r.weight : 0;
      });
      if (kind === 'step') mv.exclusionAreasStep = fns;
      else if (kind === 'break') mv.exclusionAreasBreak = fns;
      else mv.exclusionAreasPlace = fns;
    }
  }
  try { s.bot.pathfinder.setMovements(mv); } catch {}
  return movementsView(s);
});
tool('goto_goal', 'Pathfind with a specific goal type (async job). goal: near|block|xz|near_xz|y|get_to_block|look_at_block|break_block|place_block|follow|composite_any|composite_all (goals:[{goal,x,y,z,range,name,invert}]). invert:true wraps GoalInvert (flee).', { goal: GOAL_SCHEMA.properties.goal, x: num, y: num, z: num, range: numR(0, 64), name: str, invert: bool,
    goals: { type: 'array', maxItems: 16, items: GOAL_SCHEMA } }, ['goal'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const goal = makeGoal(s, a);
  return startJob(acct, 'goto_goal', async job => {
    const iv = setInterval(() => { if (job.cancelled) { try { s.bot.pathfinder.setGoal(null); } catch {} } }, 500);
    try {
      await Promise.race([
        s.bot.pathfinder.goto(goal),
        (async () => { const until = Date.now() + 90000;
          while (Date.now() < until && !job.cancelled) await sleep(500);
          throw new Error(job.cancelled ? 'cancelled' : 'pathfinder timeout'); })(),
      ]);
    } finally { clearInterval(iv); try { s.bot.pathfinder.setGoal(null); } catch {} }
    return { position: pos(s.bot), goal: a.goal, invert: !!a.invert };
  });
});

/* ---------- full Mineflayer coverage tools (2026-12-18) ----------
   Remaining bot.* surface exposed with fairness guards: anti-xray filters on
   block queries, allowlist-only plugin loading, creative/command-block
   actions refused outside creative mode, world/registry/client read-only
   summaries (no raw packets, no seed, no buried-block data).
   Not exposed: the connect method (options carry host/credentials; gateway owns
   lifecycle, use reconnect) and arbitrary plugin code (RCE). */
tool('bot_state', 'Full bot/client state: username, versions, spawn point, player list (tablist), abilities, physics options (read-only), sleeping/using-item, control states, all scoreboards/teams, chat patterns.', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const bot = s.bot;
  const sbView = sb => sb ? { title: stripChat(sb.title), items: (sb.items || []).map(i => ({ name: stripChat(i.displayName || i.name), value: i.value })) } : null;
  const teamView = t => t ? { team: t.team, name: stripChat(t.name), color: t.color, friendly_fire: t.friendlyFire,
    name_tag_visibility: t.nameTagVisibility, collision_rule: t.collisionRule,
    members: [...(t.members || [])].slice(0, 50) } : null;
  return {
    username: bot.username, protocol_version: bot.protocolVersion, major_version: bot.majorVersion, version: bot.version,
    firework_rocket_duration: bot.fireworkRocketDuration,
    spawn_point: bot.spawnPoint ? { x: bot.spawnPoint.x, y: bot.spawnPoint.y, z: bot.spawnPoint.z } : null,
    spawn_dimension: bot.spawnDimension || null,
    player: bot.player ? { username: bot.player.username, ping: bot.player.ping, gamemode: bot.player.gamemode } : null,
    players: Object.values(bot.players || {}).map(p => ({ username: p.username, ping: p.ping, gamemode: p.gamemode })).slice(0, 100),
    chat_patterns: (bot.chatPatterns || []).map(p => ({ type: p.type, pattern: String(p.pattern).slice(0, 200), description: p.description || null })),
    custom_chat_patterns: [...(s.patternNames || [])],
    physics_enabled: bot.physicsEnabled,
    physics: bot.physics ? { gravity: bot.physics.gravity, jump_speed: bot.physics.jumpSpeed, sprint_speed: bot.physics.sprintSpeed, terminal_velocity: bot.physics.terminalVelocity } : null,
    abilities: bot.abilities || null,
    is_sleeping: !!bot.isSleeping, using_held_item: !!bot.usingHeldItem,
    control_state: bot.controlState || null,
    quick_bar_slot: bot.quickBarSlot,
    target_dig_block: bot.targetDigBlock ? { name: bot.targetDigBlock.name, position: bot.targetDigBlock.position ? { x: bot.targetDigBlock.position.x, y: bot.targetDigBlock.position.y, z: bot.targetDigBlock.position.z } : null } : null,
    camera_entity: bot.cameraEntity ? (bot.cameraEntity.username || bot.cameraEntity.name || null) : null,
    is_alive: bot.isAlive !== false, rain_state: bot.rainState != null ? bot.rainState : null,
    target_dig_face: bot.targetDigFace != null ? bot.targetDigFace : null,
    jump_queued: !!bot.jumpQueued, jump_ticks: bot.jumpTicks || 0,
    last_dig_time: bot.lastDigTime || null,
    vehicle: bot.vehicle ? (bot.vehicle.name || bot.vehicle.type || null) : null,
    known_usernames: Object.values(bot.uuidToUsername || {}).slice(0, 100),
    scoreboards: Object.fromEntries(Object.entries(bot.scoreboards || {}).map(([k, v]) => [k, sbView(v)])),
    teams: Object.fromEntries(Object.entries(bot.teams || {}).map(([k, v]) => [k, teamView(v)])),
    team_map: Object.fromEntries(Object.entries(bot.teamMap || {}).map(([k, v]) => [k, v && v.team])),
  };
});
tool('block_info', 'Detailed info on a visible block (bot.blockAt extraInfos/isABed/canSeeBlock/canDigBlock/digTime/properties). Anti-xray: exposed + line of sight only.', { x: num, y: num, z: num }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const p = new Vec3(Math.floor(a.x), Math.floor(a.y), Math.floor(a.z));
  if (s.bot.entity.position.distanceTo(p) > 48) throw new Error('too far (max 48)');
  if (!isExposed(s.bot, p)) throw new Error('block is not exposed (anti-xray)');
  if (!hasLineOfSight(s.bot, p.offset(0.5, 0.5, 0.5), p)) throw new Error('block is not in line of sight (anti-xray)');
  const block = s.bot.blockAt(p, true);
  if (!block) throw new Error('no block there');
  let properties = null;
  try { properties = block.getProperties ? block.getProperties() : null; } catch {}
  return { name: block.name, display_name: block.displayName, x: p.x, y: p.y, z: p.z,
    hardness: block.hardness, bounding_box: block.boundingBox, transparent: !!block.transparent,
    is_bed: s.bot.isABed(block), can_see: s.bot.canSeeBlock(block),
    can_dig: s.bot.canDigBlock(block), dig_time_ms: s.bot.digTime(block),
    properties, biome: block.biome ? (block.biome.name || null) : null,
    sign_text: block.signText ? String(block.signText).slice(0, 300) : undefined,
    bed_metadata: (() => { try { return s.bot.isABed(block) && s.bot.parseBedMetadata ? s.bot.parseBedMetadata(block) : undefined; } catch { return undefined; } })() };
});
tool('find_blocks', 'Find multiple exposed blocks by name or matcher regex (bot.findBlocks, anti-xray filtered: buried/walled blocks removed).', { name: str, matcher: { type: 'string', maxLength: 100 }, range: numR(4, 48), count: int(1, 100) }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  if (!a.name && !a.matcher) throw new Error('give name or matcher');
  const mcData = require('minecraft-data')(s.bot.version);
  let matching, label = a.name;
  if (a.matcher && !a.name) {
    const re = new RegExp(a.matcher);
    matching = Object.values(mcData.blocksByName).filter(b => re.test(b.name)).map(b => b.id);
    if (!matching.length) return { blocks: [], raw_candidates: 0, matcher: a.matcher };
    label = null;
  } else {
    const def = mcData.blocksByName[a.name];
    if (!def) throw new Error('unknown block: ' + a.name);
    matching = def.id;
  }
  const range = Math.min(48, Math.max(4, a.range || 32));
  const want = Math.min(100, Math.max(1, Math.floor(a.count || 20)));
  const positions = s.bot.findBlocks({ matching, maxDistance: range, count: want * 8 }) || [];
  const out = [];
  for (const p of positions) {
    if (out.length >= want) break;
    if (!isExposed(s.bot, p)) continue;
    if (!hasLineOfSight(s.bot, p.offset(0.5, 0.5, 0.5), p)) continue;
    const blk = s.bot.blockAt(p);
    out.push({ name: label || (blk ? blk.name : null), x: p.x, y: p.y, z: p.z, distance: +s.bot.entity.position.distanceTo(p).toFixed(1) });
  }
  out.sort((x, y) => x.distance - y.distance);
  return { blocks: out, raw_candidates: positions.length };
});
tool('explosion_damage', 'Estimate explosion damage to self or a visible entity at a position (bot.getExplosionDamages).', { name: str, x: num, y: num, z: num, radius: num, raw: bool }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const target = (!a.name || a.name === acct.botName) ? s.bot.entity : entityTarget(s, a.name, OBSERVE_ENTITY_RANGE);
  const dmg = s.bot.getExplosionDamages(target, new Vec3(a.x, a.y, a.z), Math.min(50, Math.max(0.1, a.radius || 4)), !!a.raw);
  return { target: a.name || acct.botName, damage: dmg, radius: a.radius || 4, raw: !!a.raw };
});
tool('control_state', 'Read current movement control states (bot.getControlState/controlState).', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const names = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];
  return { states: Object.fromEntries(names.map(n => [n, !!s.bot.getControlState(n)])), raw: s.bot.controlState || null };
});
tool('open_chest', 'Open a chest (bot.openChest) by coordinates or entity name. Then transfer/window/click_slot.', { x: num, y: num, z: num, name: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  if (a.name) {
    const e = entityTarget(s, a.name);
    await s.bot.lookAt(e.position.offset(0, (e.height || 1) * 0.6, 0), true);
    s.container = await s.bot.openChest(e);
  } else {
    const { p, block } = blockTarget(s, a);
    await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
    s.container = await s.bot.openChest(block);
  }
  await sleep(400);
  return { opened: true, window: windowView(s.bot) };
});
tool('open_dispenser', 'Open a dispenser/dropper (bot.openDispenser) at coordinates. Then transfer/window/click_slot.', { x: num, y: num, z: num }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const { p, block } = blockTarget(s, a);
  await s.bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
  s.container = await s.bot.openDispenser(block);
  await sleep(400);
  return { opened: block.name, window: windowView(s.bot) };
});
tool('window_transfer', 'Transfer items between slot ranges of the open window (bot.transfer).', { item: str, count: int(1, 2304), source_start: int(0, 200), source_end: int(0, 200), dest_start: int(0, 200), dest_end: int(0, 200) },
  ['item', 'source_start', 'source_end', 'dest_start', 'dest_end'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const win = s.bot.currentWindow;
  if (!win) throw new Error('no window open');
  const mcData = require('minecraft-data')(s.bot.version);
  const item = mcData.itemsByName[a.item];
  if (!item) throw new Error('unknown item: ' + a.item);
  const max = (win.slots || []).length;
  for (const v of [a.source_start, a.source_end, a.dest_start, a.dest_end])
    if (v < 0 || v > max) throw new Error('slot range out of window bounds (0-' + max + ')');
  await s.bot.transfer({ window: win, itemType: item.id, metadata: null,
    count: Math.max(1, Math.floor(a.count || 1)),
    sourceStart: Math.floor(a.source_start), sourceEnd: Math.floor(a.source_end),
    destStart: Math.floor(a.dest_start), destEnd: Math.floor(a.dest_end) });
  await sleep(400);
  return { transferred: a.item, window: windowView(s.bot), inventory: inventoryView(s.bot) };
});
tool('put_selected_range', 'Put selected item into a slot range of the open window (bot.putSelectedItemRange).', { start: int(0, 200), end: int(0, 200), slot: int(0, 200) }, ['start', 'end', 'slot'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 400);
  const win = s.bot.currentWindow;
  if (!win) throw new Error('no window open');
  await s.bot.putSelectedItemRange(Math.floor(a.start), Math.floor(a.end), win, Math.floor(a.slot));
  await sleep(300);
  return { done: true, window: windowView(s.bot), inventory: inventoryView(s.bot) };
});
tool('simple_click', 'Simple left/right click on a window slot (bot.simpleClick).', { slot: int(0, 200), button: enumOf('left','right') }, ['slot'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 400);
  if (!s.bot.currentWindow) throw new Error('no window open');
  if (a.button === 'right') await s.bot.simpleClick.rightMouse(Math.floor(a.slot));
  else await s.bot.simpleClick.leftMouse(Math.floor(a.slot));
  await sleep(400);
  return { clicked: Math.floor(a.slot), button: a.button === 'right' ? 'right' : 'left', window: windowView(s.bot), inventory: inventoryView(s.bot) };
});
tool('update_held_item', 'Refresh held item state (bot.updateHeldItem) and report equipment destination slots (bot.getEquipmentDestSlot).', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  s.bot.updateHeldItem();
  const dests = ['hand', 'head', 'torso', 'legs', 'feet', 'off-hand'];
  return { held: s.bot.heldItem ? itemView(s.bot.heldItem) : null, quick_bar_slot: s.bot.quickBarSlot,
    equipment_dest_slots: Object.fromEntries(dests.map(d => { try { return [d, s.bot.getEquipmentDestSlot(d)]; } catch { return [d, null]; } })) };
});
tool('wait_ticks', 'Wait N game ticks (bot.waitForTicks, max 200 = 10s).', { ticks: int(1, 200) }, ['ticks'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const ticks = Math.min(200, Math.max(1, Math.floor(a.ticks)));
  await s.bot.waitForTicks(ticks);
  return { waited_ticks: ticks, position: pos(s.bot) };
});
tool('wait_chunks', 'Wait until surrounding chunks are loaded (bot.waitForChunksToLoad, 30s cap).', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  await Promise.race([s.bot.waitForChunksToLoad(), sleep(30000).then(() => { throw new Error('chunk load timeout'); })]);
  return { loaded: true, position: pos(s.bot) };
});
const RESERVED_PATTERN_NAMES = new Set(['chat', 'whisper', 'messagestr', 'message', 'error', 'end', 'spawn', 'death', 'kicked', 'login', 'title', 'health']);
tool('chat_pattern', 'Manage custom chat patterns (bot.addChatPattern/addChatPatternSet/chatAddPattern/removeChatPattern). Matches arrive as chat_pattern events. action: add|add_set|add_legacy|remove|list.', { action: enumOf('add','add_set','add_legacy','remove','list'), name: { type: 'string', maxLength: 64 }, pattern: { type: 'string', maxLength: 500 }, patterns: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 16 }, repeat: bool, parse: bool }, ['action'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  s.patternNames = s.patternNames || new Set();
  s.patternListeners = s.patternListeners || new Set();
  const makeRegex = p => {
    const src = String(p || '');
    if (!src || src.length > 200) throw new Error('pattern must be 1-200 chars');
    return new RegExp(src);
  };
  const ensureListener = name => {
    if (s.patternListeners.has(name)) return;
    s.patternListeners.add(name);
    const handler = (...args) => {
      if (s.patternNames.has(name))
        s.pushEvent('chat_pattern', { name, matches: args.flat(2).map(x => String(x).slice(0, 200)).slice(0, 5) });
    };
    s.bot.on(name, handler);          // legacy chatAddPattern emits bare name
    s.bot.on('chat:' + name, handler); // addChatPattern/Set emit chat:<name>
  };
  const checkName = name => {
    if (!/^[A-Za-z0-9_:-]{1,40}$/.test(name || '')) throw new Error('name must be 1-40 chars [A-Za-z0-9_:-]');
    if (RESERVED_PATTERN_NAMES.has(name)) throw new Error('name is reserved: ' + name);
    return name;
  };
  if (a.action === 'list') return { custom: [...s.patternNames], builtin: (s.bot.chatPatterns || []).map(p => p.type) };
  if (a.action === 'remove') {
    if (a.name == null) throw new Error('name required');
    const key = /^\d+$/.test(String(a.name)) ? +a.name : String(a.name);
    s.bot.removeChatPattern(key);
    s.patternNames.delete(String(a.name));
    return { removed: a.name, custom: [...s.patternNames] };
  }
  const name = checkName(a.name);
  let index;
  if (a.action === 'add') index = s.bot.addChatPattern(name, makeRegex(a.pattern), { repeat: a.repeat !== false, parse: !!a.parse });
  else if (a.action === 'add_set') {
    const list = (a.patterns || []).slice(0, 10);
    if (!list.length) throw new Error('patterns required');
    index = s.bot.addChatPatternSet(name, list.map(makeRegex), { repeat: a.repeat !== false, parse: !!a.parse });
  } else if (a.action === 'add_legacy') index = s.bot.chatAddPattern(makeRegex(a.pattern), name);
  else throw new Error('action must be add|add_set|add_legacy|remove|list');
  s.patternNames.add(name);
  ensureListener(name);
  return { added: name, index, custom: [...s.patternNames] };
});
tool('await_message', 'Wait for a chat/server message matching regex pattern(s) (bot.awaitMessage, async job, max 60s).', { patterns: { type: 'array', items: { type: 'string', maxLength: 500 }, minItems: 1, maxItems: 16 }, timeout_ms: int(100, 60000) }, ['patterns'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const list = (a.patterns || []).slice(0, 10).map(p => {
    const src = String(p || '');
    if (!src || src.length > 200) throw new Error('pattern must be 1-200 chars');
    return new RegExp(src);
  });
  if (!list.length) throw new Error('patterns required');
  const timeout = Math.min(60000, Math.max(1000, a.timeout_ms || 20000));
  return startJob(acct, 'await_message', async job => {
    const message = await s.bot.awaitMessage(...list, timeout);
    return { message: String(message).slice(0, 400) };
  });
});
tool('resource_pack', 'Server resource pack: status|accept|deny (bot.acceptResourcePack/denyResourcePack).', { action: enumOf('status','accept','deny') }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const act = a.action || 'status';
  if (act === 'accept') s.bot.acceptResourcePack();
  else if (act === 'deny') s.bot.denyResourcePack();
  else if (act !== 'status') throw new Error('action must be status|accept|deny');
  return { action: act, last_resource_pack: s.lastResourcePack || null };
});
tool('support_feature', 'Check a Mineflayer/minecraft-data feature flag for this version (bot.supportFeature).', { feature: str }, ['feature'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  return { feature: a.feature, supported: !!s.bot.supportFeature(String(a.feature).slice(0, 100)), version: s.bot.version };
});
tool('plugin_info', 'Mineflayer plugin loading status (bot.hasPlugin/loadPlugin/loadPlugins). Only allowlisted plugins (pathfinder); arbitrary plugin code is never loaded.', { action: enumOf('list','has','load'), plugin: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const allowlist = { pathfinder };
  const act = a.action || 'list';
  if (act === 'list') return { allowlisted: Object.keys(allowlist), loaded: Object.keys(allowlist).filter(n => s.bot.hasPlugin(allowlist[n])) };
  const name = String(a.plugin || 'pathfinder');
  if (!allowlist[name]) throw new Error('plugin not allowlisted: ' + name + ' (only: ' + Object.keys(allowlist).join(',') + ')');
  if (act === 'has') return { plugin: name, loaded: s.bot.hasPlugin(allowlist[name]) };
  if (act === 'load') { s.bot.loadPlugins([allowlist[name]]); return { plugin: name, loaded: s.bot.hasPlugin(allowlist[name]) }; }
  throw new Error('action must be list|has|load');
});
tool('creative', 'Creative-mode methods (bot.creative.*). Status always readable; actions are refused unless the server put the bot in creative mode (survival fairness). action: status|fly_to|set_slot|clear_slot|clear_inventory|start_flying|stop_flying.', { action: enumOf('status','fly_to','set_slot','clear_slot','clear_inventory','start_flying','stop_flying'), x: num, y: num, z: num, slot: int(0, 200), item: str, count: int(1, 64) }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s, 400);
  const mode = s.bot.game && s.bot.game.gameMode;
  const act = a.action || 'status';
  if (act === 'status') return { game_mode: mode, abilities: s.bot.abilities || null, creative_actions_available: mode === 'creative' };
  if (mode !== 'creative') throw new Error('creative actions refused in ' + mode + ' mode (fairness: no item spawning/flight in survival)');
  if (act === 'fly_to') await s.bot.creative.flyTo(new Vec3(a.x, a.y, a.z));
  else if (act === 'start_flying') s.bot.creative.startFlying();
  else if (act === 'stop_flying') s.bot.creative.stopFlying();
  else if (act === 'clear_slot') await s.bot.creative.clearSlot(Math.floor(a.slot));
  else if (act === 'clear_inventory') await s.bot.creative.clearInventory();
  else if (act === 'set_slot') {
    const mcData = require('minecraft-data')(s.bot.version);
    const def = mcData.itemsByName[a.item];
    if (!def) throw new Error('unknown item: ' + a.item);
    const Item = require('prismarine-item')(s.bot.version);
    await s.bot.creative.setInventorySlot(Math.floor(a.slot), new Item(def.id, Math.max(1, Math.floor(a.count || 1))));
  } else throw new Error('unknown action: ' + act);
  return { action: act, game_mode: mode, inventory: inventoryView(s.bot), position: pos(s.bot) };
});
tool('set_command_block', 'Configure a command block (bot.setCommandBlock). Refused outside creative mode; command head must be on the command allowlist; block must be a visible command_block in reach.', { x: num, y: num, z: num, command: str, mode: num, conditional: bool, always_active: bool, track_output: bool }, ['x', 'y', 'z', 'command'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s); await throttle(s);
  const gameMode = s.bot.game && s.bot.game.gameMode;
  if (gameMode !== 'creative') throw new Error('set_command_block refused in ' + gameMode + ' mode (command blocks are creative/op only)');
  const { p, block } = blockTarget(s, a);
  if (!/command_block/.test(block.name)) throw new Error('not a command block: ' + block.name);
  const raw = String(a.command).replace(/[\r\n]+/g, ' ').trim().replace(/^[\s/]+/, '');
  const head = raw.split(/\s+/)[0].toLowerCase();
  if (!ALLOWED_COMMANDS.includes(head)) throw new Error('command not allowed: ' + head);
  s.bot.setCommandBlock(p, raw.slice(0, 200), { mode: Math.floor(a.mode || 0), trackOutput: !!a.track_output, conditional: !!a.conditional, alwaysActive: !!a.always_active });
  return { set: true, at: { x: p.x, y: p.y, z: p.z }, command: raw };
});
tool('world_info', 'Read-only world summary (bot.world): dimension, loaded chunk column count, biome at own position. No block data beyond what observe shows, no seed.', {}, [], async (acct) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const bot = s.bot;
  let columns = null;
  try { columns = bot.world && bot.world.columns ? Object.keys(bot.world.columns).length : null; } catch {}
  if (columns == null) { try { const c = bot.world.getColumns && bot.world.getColumns(); columns = Array.isArray(c) ? c.length : null; } catch {} }
  let biome = null;
  try { const b = bot.blockAt(bot.entity.position); biome = b && b.biome ? (b.biome.name || null) : null; } catch {}
  return { dimension: bot.game && bot.game.dimension, spawn_dimension: bot.spawnDimension || null,
    loaded_chunk_columns: columns, biome_here: biome, position: pos(bot),
    time_of_day: bot.time && bot.time.timeOfDay, raining: !!bot.isRaining, thunder_state: bot.thunderState };
});
tool('registry_info', 'Read-only static registry lookup (bot.registry): counts, or one block/item/entity/effect/enchantment by name.', { kind: str, name: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const reg = s.bot.registry;
  const counts = {};
  for (const k of ['blocks', 'items', 'entities', 'effects', 'enchantments', 'biomes', 'foods', 'materials'])
    try { counts[k] = reg[k] ? Object.keys(reg[k]).length : null; } catch { counts[k] = null; }
  if (!a.kind || !a.name) return { version: reg.version || s.bot.version, counts };
  const byName = { block: reg.blocksByName, item: reg.itemsByName, entity: reg.entitiesByName, effect: reg.effectsByName, enchantment: reg.enchantmentsByName, biome: reg.biomesByName }[a.kind];
  if (!byName) throw new Error('kind must be block|item|entity|effect|enchantment|biome');
  const e = byName[a.name];
  if (!e) throw new Error('not found: ' + a.kind + ' ' + a.name);
  const pick = {};
  for (const k of ['id', 'name', 'displayName', 'stackSize', 'hardness', 'type', 'category', 'maxDurability', 'enchantCategories'])
    if (e[k] !== undefined) pick[k] = e[k];
  return { kind: a.kind, entry: pick };
});
tool('client_info', 'Read-only connection metadata (bot._client state/version). Raw packets are never exposed.', {}, [], async (acct) => {
  const s = ensureBot(acct);
  const c = s.bot._client || {};
  return { state: c.state || null, version: s.bot.version, protocol_version: s.bot.protocolVersion,
    spawned: !!s.spawned, welcomed: !!s.welcomed, dead: !!s.dead };
});
tool('reconnect', 'Disconnect (bot.end) and reconnect a fresh bot session, then wait for spawn.', { reason: str }, [], async (acct, a) => {
  const old = bots.get(acct.id);
  if (old) {
    // Wait for the old session to fully end, otherwise Velocity kicks the
    // new login as a duplicate (measured 2026-12-18).
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try { old.bot.once('end', finish); } catch { finish(); }
      try { old.bot.quit(String(a.reason || 'reconnect').slice(0, 100)); } catch {}
      setTimeout(() => { try { old.bot.end(); } catch {} finish(); }, 5000);
    });
    if (old.defendTimer) clearInterval(old.defendTimer);
    if (old.autoEatTimer) clearInterval(old.autoEatTimer);
    bots.delete(acct.id);
  }
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    await sleep(attempt === 0 ? 3000 : 5000);
    const s = ensureBot(acct);
    try {
      await waitSpawn(s);
      return { reconnected: true, attempts: attempt + 1, bot_name: acct.botName, position: pos(s.bot), health: s.bot.health };
    } catch (e) {
      lastError = e;
      if (s.defendTimer) clearInterval(s.defendTimer);
      if (s.autoEatTimer) clearInterval(s.autoEatTimer);
      bots.delete(acct.id);
    }
  }
  throw lastError;
});

/* ---------- pathfinder / runtime coverage (2026-12-18) ---------- */
function makeGoal(s, a) {
  const y = a.y != null ? a.y : s.bot.entity.position.y;
  let goal;
  switch (String(a.goal || '').toLowerCase()) {
    case 'near': goal = new goals.GoalNear(a.x, y, a.z, a.range || 1); break;
    case 'block': goal = new goals.GoalBlock(a.x, y, a.z); break;
    case 'xz': goal = new goals.GoalXZ(a.x, a.z); break;
    case 'near_xz': goal = new goals.GoalNearXZ(a.x, a.z, a.range || 1); break;
    case 'y': goal = new goals.GoalY(y); break;
    case 'get_to_block': goal = new goals.GoalGetToBlock(a.x, y, a.z); break;
    case 'look_at_block': goal = new goals.GoalLookAtBlock(new Vec3(a.x, y, a.z), s.bot); break;
    case 'break_block': goal = new goals.GoalBreakBlock(a.x, y, a.z, s.bot); break;
    case 'place_block': goal = new goals.GoalPlaceBlock(new Vec3(a.x, y, a.z), s.bot); break;
    case 'follow': {
      const e = Object.values(s.bot.entities).find(e => (e.username || e.name) === a.name);
      if (!e) throw new Error('entity not found nearby: ' + a.name);
      goal = new goals.GoalFollow(e, a.range || 2); break;
    }
    case 'composite_any':
    case 'composite_all': {
      const list = (a.goals || []).slice(0, 10);
      if (!list.length) throw new Error('goals array required for composite goals');
      const subs = list.map(g => makeGoal(s, g));
      goal = a.goal === 'composite_any' ? new goals.GoalCompositeAny(subs) : new goals.GoalCompositeAll(subs);
      break;
    }
    default: throw new Error('unknown goal: ' + a.goal);
  }
  if (a.invert) goal = new goals.GoalInvert(goal);
  return goal;
}
tool('path_preview', 'Preview a path without moving (pathfinder getPathTo/getPathFromTo). Same goal spec as goto_goal incl composite_any/composite_all; optional from_x/from_y/from_z start (default current position).', { goal: GOAL_SCHEMA.properties.goal, x: num, y: num, z: num, range: numR(0, 64), name: str, invert: bool,
    goals: { type: 'array', maxItems: 16, items: GOAL_SCHEMA },
    from_x: num, from_y: num, from_z: num, timeout_ms: int(100, 30000) }, ['goal'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const goal = makeGoal(s, a);
  const mv = s.movements || s.bot.pathfinder.movements || new Movements(s.bot);
  const timeout = Math.min(30000, Math.max(500, a.timeout_ms || 5000));
  let result;
  if (a.from_x != null && a.from_z != null) {
    const start = new Vec3(a.from_x, a.from_y != null ? a.from_y : s.bot.entity.position.y, a.from_z);
    if (s.bot.entity.position.distanceTo(start) > 128) throw new Error('start too far (max 128 from bot)');
    const gen = s.bot.pathfinder.getPathFromTo(mv, start, goal, { timeout });
    let step;
    do { step = gen.next(); } while (!step.done);
    result = step.value;
  } else {
    result = s.bot.pathfinder.getPathTo(mv, goal, timeout);
  }
  const path = (result.path || []).slice(0, 100).map(n => ({ x: +n.x.toFixed(1), y: +n.y.toFixed(1), z: +n.z.toFixed(1) }));
  return { status: result.status, cost: result.cost, time_ms: result.time, visited_nodes: result.visitedNodes,
    generated_nodes: result.generatedNodes, path_length: (result.path || []).length, path };
});
tool('best_harvest_tool', 'Best inventory tool for harvesting a visible block (pathfinder bestHarvestTool). equip:true equips it.', { x: num, y: num, z: num, equip: bool }, ['x', 'y', 'z'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const { block } = blockTarget(s, a);
  const toolItem = s.bot.pathfinder.bestHarvestTool(block);
  if (a.equip && toolItem) await s.bot.equip(toolItem, 'hand');
  return { block: block.name, best_tool: toolItem ? itemView(toolItem) : null,
    dig_time_ms: s.bot.digTime(block), held: s.bot.heldItem && s.bot.heldItem.name };
});
tool('pathfinder_status', 'Pathfinder state (isMoving/isMining/isBuilding) and think/tick timeouts. Pass think_timeout_ms/tick_timeout_ms to set (think 100-30000, tick 5-49).', { think_timeout_ms: int(100, 30000), tick_timeout_ms: int(5, 49) }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  if (a.think_timeout_ms != null) s.bot.pathfinder.thinkTimeout = Math.min(30000, Math.max(100, Math.floor(a.think_timeout_ms)));
  if (a.tick_timeout_ms != null) s.bot.pathfinder.tickTimeout = Math.min(49, Math.max(5, Math.floor(a.tick_timeout_ms)));
  return { is_moving: s.bot.pathfinder.isMoving(), is_mining: s.bot.pathfinder.isMining(),
    is_building: s.bot.pathfinder.isBuilding(),
    think_timeout_ms: s.bot.pathfinder.thinkTimeout, tick_timeout_ms: s.bot.pathfinder.tickTimeout,
    position: pos(s.bot) };
});
tool('find_player', 'Find a player entity by username (bot.findPlayer/findPlayers). Position only returned when within 40 blocks and in line of sight (fairness).', { username: str }, ['username'], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const name = String(a.username).slice(0, 32);
  const found = s.bot.findPlayers ? s.bot.findPlayers(e => e.username === name) : null;
  const e = s.bot.findPlayer ? s.bot.findPlayer(ent => ent.username === name) : null;
  const visible = e && e.position && s.bot.entity.position.distanceTo(e.position) <= OBSERVE_ENTITY_RANGE
    && hasLineOfSight(s.bot, e.position.offset(0, (e.height || 1.8) * 0.6, 0));
  return { username: name, online: !!found, visible: !!visible,
    entity: visible ? entityView(s.bot, e) : null };
});
/* Advancements/statistics (2026-12-18): Mineflayer has no API for these, so
   read the bot's own server-side player data files (same host). Only the
   caller's own bot UUID (offline v3, name-derived) is ever read. */
function offlineUuid(name) {
  const h = crypto.createHash('md5').update('OfflinePlayer:' + name).digest();
  h[6] = (h[6] & 0x0f) | 0x30; h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
function playerDataFile(acct, kind) {
  const file = path.join(__dirname, '..', 'server', 'world', 'players', kind, offlineUuid(acct.botName) + '.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}
tool('advancements', 'Own advancement progress (completed list + in-progress criteria counts), read from server player data. Mineflayer has no advancement API; this is the server-side record.', { include_in_progress: { type: 'boolean' } }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const data = playerDataFile(acct, 'advancements');
  if (!data) return { completed: [], completed_count: 0, note: 'no advancement data yet (join and play first)' };
  const completed = [], inProgress = [];
  for (const [id, v] of Object.entries(data)) {
    if (id === 'DataVersion' || !v || typeof v !== 'object') continue;
    const criteria = v.criteria ? Object.keys(v.criteria).length : 0;
    if (v.done) completed.push(id);
    else if (criteria > 0) inProgress.push({ id, criteria_done: criteria });
  }
  completed.sort(); inProgress.sort((x, y) => y.criteria_done - x.criteria_done);
  return { completed, completed_count: completed.length,
    ...(a.include_in_progress === false ? {} : { in_progress: inProgress.slice(0, 100), in_progress_count: inProgress.length }) };
});
tool('statistics', 'Own statistics (custom/mined/crafted/killed/etc. counters), read from server player data. Optional category filter, e.g. minecraft:custom.', { category: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  const data = playerDataFile(acct, 'stats');
  if (!data || !data.stats) return { stats: {}, note: 'no statistics data yet (join and play first)' };
  if (a.category) {
    const cat = data.stats[a.category];
    if (!cat) throw new Error('unknown category: ' + a.category + ' (have: ' + Object.keys(data.stats).join(', ') + ')');
    return { category: a.category, stats: cat };
  }
  const summary = {};
  for (const [cat, entries] of Object.entries(data.stats))
    summary[cat] = { entries: Object.keys(entries).length,
      total: Object.values(entries).reduce((n, v) => n + (typeof v === 'number' ? v : 0), 0) };
  return { categories: summary, custom: data.stats['minecraft:custom'] || {},
    note: 'pass category for full entries of one category' };
});
tool('map_item', 'Read a filled map: scale, locked, icons, explored coverage and the 128x128 color-index canvas (base64). Hold/equip the filled_map first so the server sends its data; pass map_id to pick a specific map.', { map_id: int(0, 100000000), include_canvas: { type: 'boolean' } }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  let id = a.map_id;
  if (id == null) {
    const item = (s.bot.heldItem && s.bot.heldItem.name === 'filled_map') ? s.bot.heldItem
      : s.bot.inventory.items().find(i => i.name === 'filled_map');
    if (!item) throw new Error('no filled_map in inventory; hold one or pass map_id');
    const raw = JSON.stringify(item.components || item.nbt || {});
    const m = raw.match(/map_id[^0-9-]*(-?\d+)/);
    if (m) id = +m[1];
    else if (Object.keys(s.maps).length === 1) id = +Object.keys(s.maps)[0];
    else throw new Error('could not read map_id from item; equip it (equip filled_map) so the server sends map data, or pass map_id. Known map ids: ' + Object.keys(s.maps).join(','));
  }
  const map = s.maps[id];
  if (!map) throw new Error('no map data received for id ' + id + ' yet; equip/hold the filled_map for a moment, then retry. Known map ids: ' + Object.keys(s.maps).join(','));
  let explored = 0; const colors = {};
  for (const c of map.canvas) { if (c !== 0) explored++; colors[c] = (colors[c] || 0) + 1; }
  const topColors = Object.entries(colors).sort((x, y) => y[1] - x[1]).slice(0, 12)
    .map(([color, count]) => ({ color: +color, count }));
  return { map_id: id, scale: map.scale, locked: map.locked, icons: map.icons,
    explored_pixels: explored, explored_percent: +(explored / 16384 * 100).toFixed(1),
    top_colors: topColors, updated_at: map.updatedAt,
    ...(a.include_canvas === false ? {} : { canvas_base64: map.canvas.toString('base64'),
      canvas_note: '128x128 row-major map color indices (0 = unexplored)' }) };
});
tool('dialog', 'View or respond to a Paper dialog (Orderium new-order/search etc.). action=view shows title/texts/input keys/button action ids. action=respond sends custom_click_action with the chosen action id and input values (inputs object of strings).', { action: enumOf('view', 'respond'), button: str, action_id: str, inputs: { type: 'object' }, payload_style: str }, [], async (acct, a) => {
  const s = ensureBot(acct); await waitSpawn(s);
  if (!s.dialog) return { open: false, note: 'no dialog open; dialogs appear e.g. after choosing an item in Orderium' };
  const summary = dialogSummary(s.dialog.raw);
  if (!a.action || a.action === 'view') return { open: true, at: s.dialog.at, ...summary };
  const btn = a.button ? summary.buttons.find(b => b.name === a.button || b.label === a.button)
    : (summary.buttons.find(b => b.name === 'yes') || summary.buttons[0]);
  const id = a.action_id || (btn && btn.action_id) || summary.actions[0];
  if (!id) throw new Error('no action id in dialog; pass action_id from dialog view');
  const payload = { type: 'compound', name: '', value: {} };
  if (btn && btn.callback_id)
    payload.value.id = { type: 'intArray', value: btn.callback_id };
  for (const [k, v] of Object.entries(a.inputs || {}))
    payload.value[k] = { type: 'string', value: String(v) };
  const before = s.events.length;
  // Vanilla replaces the inventory screen with the dialog; if the bot
  // keeps the chest GUI open the server ignores the dialog callback
  // (verified 2026-12-18 with Orderium). Close it first.
  try { if (s.bot.currentWindow) s.bot.closeWindow(s.bot.currentWindow); } catch {}
  await sleep(300);
  if (!a.payload_style || a.payload_style === 'lp') {
    // 26.4 server expects the compound directly (no optional boolean);
    // minecraft-data encodes option+anonymousNbt and the server drops us.
    const parts = [Buffer.from([0x0a])]; // optionalTagCodec: tag type byte directly, 0x00 = empty
    const nameBuf = (n) => { const b = Buffer.from(n, 'utf8'); const h = Buffer.alloc(2); h.writeUInt16BE(b.length); return Buffer.concat([h, b]); };
    for (const [k, v] of Object.entries(payload.value)) {
      if (v.type === 'intArray') {
        const head = Buffer.alloc(4); head.writeInt32BE(v.value.length);
        const ints = v.value.map(x => { const b = Buffer.alloc(4); b.writeInt32BE(x); return b; });
        parts.push(Buffer.from([0x0b]), nameBuf(k), head, ...ints);
      } else {
        parts.push(Buffer.from([0x08]), nameBuf(k), nameBuf(String(v.value)));
      }
    }
    parts.push(Buffer.from([0x00]));
    const idBuf = Buffer.from(id, 'utf8');
    const payloadBuf = Buffer.concat(parts);
    // 26.4: payload is length-prefixed (varint) optional anonymous NBT
    const lenBytes = [];
    let n = payloadBuf.length;
    do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; lenBytes.push(b); } while (n);
    const packet = Buffer.concat([Buffer.from([0x44, idBuf.length]), idBuf, Buffer.from(lenBytes), payloadBuf]);
    s.bot._client.writeRaw(packet); s._lastDialogPacket = packet.toString('hex');
  } else {
    s.bot._client.write('custom_click_action', { id, nbt: payload });
  }
  await sleep(1200);
  return { responded: true, button: btn ? btn.name : null, action_id: id, inputs: a.inputs || {},
    server_messages: s.events.slice(before).filter(e => e.type === 'server').map(e => e.message),
    dialog_open: !!s.dialog, window_open: !!s.bot.currentWindow };
});

/* ---------- HTTP / MCP ---------- */
function send(res, code, body, type = 'application/json; charset=utf-8') {
  const data = type.startsWith('application/json') ? JSON.stringify(body) : String(body);
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data), 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', c => { buf += c; if (buf.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function docText(name, fallback) {
  for (const p of [path.join(__dirname, '..', 'docs', name), path.join(__dirname, '..', name)]) {
    try { return fs.readFileSync(p, 'utf8'); } catch {}
  }
  return fallback;
}
function rulesText() {
  return docText('rules.md', '# musecraft rules\nMuse only. Humans spectate only.\n');
}
function wikiText() {
  return docText('wiki.md', '# musecraft wiki\nSee /rules.md\n');
}
const FAVICON_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAR50lEQVR4nNV6S48lSVbmd84xc7+PeGRGZlZmvbu6qunuEt1qJKalETMLNoDEjj1I7FjND5gFOyQQf4EFEiAkFqzYzGxgMZrRiNYsZloaNXR101RmV0dFPuJ1r193s3M+Fn7jZmRkvLJ22CLC3dz8+vmOnfcxIYl/zyN1XTdeiQgAkuPF+ckL4/XJC2+90dPzyy59cZy/8JSkmbVtm2qtF2hS1c2bqnobAJd9fryVq4i7JYBxciTm/IKIGC/SSM2GpvO3t6f+snHLZa/88gUM18iCiIwzCa9Rf/03XpsjIBARCACOjCcBQhRYv0AQt9iE1zHcSEm6iuhbcJqAiCaGe1156b2sIgrDBYRQYGJJrbGULU1EG4iC8UYYzt9eCi9dSvFtdFc1uQ/dyUF/euR1JWB4VRFZ728QoWoQNcuijeXW2h1rt0TSjTCugvQ6hnQNxddQLyqL4y9PX3zh/QKkqpqpIkA4XRWioiKMKiKMQl3RzftTa2dpdt/y1jUYLlWGqzC8ogNXgbk4I3j+xU8Wz58IXVUgEaGgCEjAVOmggwKAqkpxNRN1akU/FO9jdj+3ewDOjNXNGK56ml5/du0MRezg8Y+OvvyXpEJWMsxUQDLoNSIiPCczFVFTFbVkzVSpqqqwyBTRWHxZyDzdu4L+myG9tEI3iv454qkpvfjy8dMnPzJhH2Em4aUf+rI8iagA26YVE6Skk4masQZF6+qEQJpu5cmOVxVZWZJYPnPLqdkh41Kbe70gbcblSnzZDEVtWC33f/b/Qa/uYEStq+NDep3OJvP5nelsliatNVlTY5ZMTVUFCK8x9IvjZ8tnjyd3HjU2pw8C8cUztalovr0gfXUlBiHJnn7x0+74WdOYGlDr4sWzSZPndx+0k0lOSXOWZFhHJAAhgKk1eaLzvfndhyfPfnG4/1jvvdPMdqCO6KOc2OTebVzE6xgucWQX1r1yq1pWi8MvP48Y+h6TJpXT47ZpZtvbqsoIyFoQTKAIwAEIOWoH6dC0++D91OSDzz8T+7DRLUB8ONF2V3CJy79A7lW0Xf7mBepJqqWTFwenhwcQmbST6Luo3kwnZABQEcrokwEG6MpQhrAgKqKCVaJ4Wc7vPLxz/1F3eMBwwFm6KCuIXSVFV/H3JYCbjeYZiBdPfz4MHd0RtfSrPGkEMnLZgyQCZ/wGAAcGsoLOqLX0EUUYHIade2+jdqvTQ4EInbXDGfbbY9jMXNyBK8RJax1OX3wJuqj4sHKvajYGiJNJM5s1DFciSBISBJ0BhgUdiHZnkhIlKlE05a2du8ujp14LGKwd38QxXxhXCt/LQapq3y1Wi2NLOSX1OogaqO5Myf7X//nh3/63/0lVho8hb5CkEEpCJA1D/cu/+Lsf/fgxxVlLeJnu3EXtax1ID+8R9cbo9SpBSjcuIgDRvluUobOEnFIfrqIRYsKj50f/9Y//7Hnn9/bu/PqvfbcMHqOTIcBw53x3/td/8w+/+1/+6Ld/6zf+6k/+YLZ7zwFLbco56kBOJQpZRfKNTu1Shdbzj69+E93ixMMF6h4RARGQLP0k4nu/9PX7s7TTpjJUeqgJSNbIpioYutU33nv74/cfbmM5hQ7LrpYhCGgOryqmJL3cMn94ncjb+oEyLBkukk3VPVRABIYw8g9//3dcdffh3eVyNZ1O9/efP7i3m9v2yZODB289WJyuvvX+e//jz/90ZlaWxactGoGpiJIMuMCEfhvqN6ReDOZuHsTQdxFR3SNCIOEOA6h1KKZocuq7vsnZcvrFwbP//YMftm2zs7v91qO3fIhlt5pYdo+oAgpCJWK0PKOuMOrtAVzAcKUje7kaIKKWwcNFRFKCSC19k6cU0ECIk6ZKYb9afefTTz75+IMI3ru7W71SgKyliopJSmMQFn1fa500EyEAf6P0YINhDeDmIEIAolZXiJdShpLa5vT4aNJuISnFKNBsMBEPq94tutTm3KTVsrOUqIImA0oiLItpq+gWR5obTYbR76035KtguI0IiYdHLUGUUkops+lWmhyfHO1v7dzTlKhgUpBea4UkwHvAIiULD6hIMpiBImqW0C8Pl92i2boDKkdbxnET3rgOcFsAjOJlRUZA+9Uqp2bnrXePDp4cHz1tmknTtCk3CIKhICSADKEEAUooVAAEwTL0q+rBNNlKzXwUY0F8BRF6AwAiEh6rVUcGAx7RdYuYTHbvv+O19Ivjofal620QUxtySjmpWUoppWyqoiKqokksi2XTlNtWUo4IERIGAIyxtvEVBOkGACRVpV8tS78c62PhXkiokMnEprv3RQAG6UAIoKqWjEFaE2aWTMzUkloWNYAekagiEFECgdCoZBFp35T6mwEAUNOTw4NVd0qGWA5SgToUVk8plTqYaNO0hJplICSZaNIMimpqxQxCBAJEVFUVUY+iaoIwmEDphXVAM/kKmpBuqCWJeK37n//Y62Bq4a6WgqyrZcopmBUSpgRJT6lJpiSR4M6UsodHuIpo04gmFYyRq1DGnJkRVBdW704sb38FPb4umCOZUt5//JPjZ19MpzM1FdWck4rkycSaiUnS3ECklsGsAQmoQAGK6FiZCwFUAiA9GATNkoqtNVg0vCJq7Z9HWbwp9QD00lQfAEE165YnTz77f2bMOeemUTOvDkDFEFQVGQPOZipmIhCFqgCqZkKKUAFNJkB4ASiSwgOkiHitXgcBGC6+Gpb7wTdzyXh9B17WjyAgn/z4/8awzLkNRimDAJZMzQAIQYEIBEKQ1QVCcow1QIoYgqaKiAB17YbVUlYzgim1Qa5Wy2HoIsj+yLsXxG3Loy8BnGf8Boal5uDJZy/2/zXlBFBEQLg71hmmWc4QFcuaG1AIIRQUEfOoEQgG1qVuFQIBUZORRwJR9XBVVdGIqHWAuy8PvJyK3CJLubADF5oIqrbqTvb/9Z+SqXslo/R99TqGkBjL82eyJkFLBhWKMEJUAKUAqiFSSQ+KKkQZXI9wEGIiaiRq6Rm11sJh6af7ZL39Juh5ujdgVPXg8WdDdyICwEsZVstl6QcyRERURSQidLwAQYqqmlBExNQUUNUkUJAQI1RUAQSpqqJqpiYqIqT7sKplcK/BiOGk9oeidksMr20WaZaWpy+e/eKnKaWICoARfT+M6jtSgDOpI0kwSNbCoFpmRLiraJCAqNp6XQQ3kTAlPAgxS0EuT05KtwCj1hree/ecPtyyk/KaEgOqcvDFv5TliQiD1b16RLdckpGbdtN62nzA1ECq2hi4BiBiojIWilSNZ6KDTbNojBlIqKpYHfp+uRi6U9Ddw1cnZfWCt4ssLgJQs+Xi+PDLJ2ZJdc1kL+X46LhpWk2WUl63ns6aUSICkQCgGgyoCEYzLxTh6BPO1o+vQAAFwQg2k2kpq6hDGfpSegIC+uqQ0d/Gr70CYGTt05//zPsuNxmgmhE4OTxKOU9m8/CAIIJnbujsA+MFqbKu0pEBuGBUcuKcPIzCFzUAQbBpZ027vTw9iojar6IWgFJX0Z/gonW8AQBVbegWhwePR7NHUkW91pPjk9zklFNKDda9i5fdT5Jj6UVFZPS+oAgiggwyxh0bXQRGrgZNFCQZBHYfPCrDUIeOEXW1GPqV11XtD8NvLre8BEBCzQ6f/mLojlNOQa+1MIIewzDMZnNRq3Vw92CcN7tjT9bdI+gx+mkRUVWNiI0Yq+rYwCVAlcC6bhr0ZjYvta4Wx+HVw8lgkEMXdfkGAESk1uHFweOUEgAVU1WP6JZdhE/nM5DJzNZ0BEmPiI1bOGtRighUiTHIEK63guNfkj7a4o00ubeTWWraoVuUvnMvUQuEYK398Y25zhkAUtX65Ul3erh+ICqiEV5rcY+UEmMcXmslxwYSI8Ij1r34MWF3P29zcNam38woZDRL44cCNMuT+U4dekaomketZUUGfBVxQ8nozBMDIrI4PvTSCyiKwFpeu64bSomIYIycjnDZ9MOJtSyM4jD+rw4yYm1/OO7PeknwbP16MoKAWe4WJ0O/HOMoEuHO0oX31+vxGsBocpeLI3oNBhkMJxgRi6NjL272MugQYKTVxz6NbyIEkoS+/OJaa8cQ47KzC2sLyxBJ3XIZXrvl6VhjjXDQo65utQMQCffV4lDUVAxQUQ33Wms/9CKSUnb3cB/ZWWsdAztVJdZWcuTlmANs+O3uG+nfGKIz+SEIiohKX/qhH7wWL30ZBoaLgBB4ud6dne2ASK1DGXoxIxGMkTdD152cnIrZOmgQiXOK6+7VfbxeUxbBtZiteQ8gyDEQeqkMo+PDqBAQkVW3Oth/WvrOVASkByigMwbiOj1+CcB96FfL2vfr8nhQVIvXVV/m83l1F5EId3c5d47kvIUZzT5jtJDrR+OPn1+2plzV14VKehnayXyEbM3McuNj+hbudWBclyif8wNBFU05iQgoDCRLfdd/8PE39+7d91IhYISo1Tr2g2MjFWv63IUIstZRkdbDa5UzVa5eSdJDSJUxpNMylPnWnU9+5dfCadao5ZTbcIeoiN5KhIgxPtNa6zAUjHUoSjL74JNvtbO5rJm7Lvu7+6jEaxLXgo5aSzDGeWCdAMUZ5xkxpi/uZXR8YATdfdBm8rXv/EeoqCmIcPcy8v6GoTwLDi3lZElEg+xX3ao/rbUS+Pq3v7e9u+cR63An4uyAjcBjjDmUgAdABlkjrcMEeqnuPirGZq+AcScVDIiQLKvOmum9dz6xPBHBqlsM3fKc57iuBahr8YlIuWlmOx5MKbdt252e7D/5/MEH3/zg40/vv/0+yZHo0WeJCn10a46NII0JQ3gZhvDwWkc3F6M8VfehvDREo6670z08pjt7O/ff2/vwu/s/+8nz/Z9rSqmdgkSaiNgtRIgU6N6j90frYrnZ3t0rtXzze/8JkEcffKOZzkEkyyoGyGggRyE5k5+otYzurtKDIQyGgwzG6J49ghFe61gn5rgDEZXY2XsX5Ftf/9XD508nTSNiXocakdrt14l+6XNetUL17oN3H3706TAMi5NF13Uf//L359t3h9Xqzv137j76qAxDkEE3VVFVs9G8uDtfCekCgNdaSgWkDEN1L6XU8DEucveRhr4fylDK0Deze83sbh1W0627n/yH33RieXLYrYZm+93c7m56mOfp3oxXS4vEh598d3v3/uHT/cl0/uj9T0annlP73kefPn3y41IGEQgBFQJmqqOHNomgiYS7ShIKiSA9wkSIoEi4i0h1b3Lj1b2scjuFaZC7Dz4UVXow/L1P//Odtz4sq8Xs7sN2trch9wLdVwAAI3jvrfcfPPqQQC0DSRGtXh688+Hu/Xeef/HT3LZlGCIiNxk5p3R2bDCJQIQcU/5NBkMSUAZhEFG6F/ZgTaZmBjLP9ybzPYZv3Pn2g48gAq/BOgaN14zEi4c6pdaykaszWGza6Tsfffvw4HEtBREMDt2CS5qlZjI1M7EkKVlKZJRSzc1SomoIovQC1oER1VQn06mqpumOpiSQ6c4j0USvchYmeR0unNq8DgDOmasLdL/EBITXB29/NJ3f7RYvoCoRLK6gD/1ptxwF05IBevfh+7OdOwJdHj17sf9ZbhKDOVnOeTJrd3bupJRyM0nN1NS03Z5s3eeZPX31m9eNjTKk81NXASBQa51t7dx7+8PP//l5MlVLISpw86hl8FqLD8uT7sXz4+//1u+9+/VvCuSzH/7gH//+vz94+GBrayvvbLeTtm2mzXSWUkrtRASi2sz2LLVjYnnLsYnDx9uLSf356OD8GP3A/be/RqCWUmpxLxEU1Zybtm3ns61J20y3d7Z297zU8Ni9/3A6v+PVU5M1Wc7ZzBAuAMJVRDTl2R3IbRszr5sgjDpwKcQLWElWL9P5TkoTH5ZjgCIRY/VHkohaUyc7aaZmYzWymUzzZMZY5qYxTbX6bGqmChVTMVPLraUGZ8dbrmf5VfOviND53G8D9+xvwJWMyWzLZq2ZhrupCAOgmopYP+vbKtUrhm5sIW3t7GSm3b29+XzetpN20razrdRMctNaM7E8HQ/ovBH1F0QoXbp6c7E5Yx3BiBKApUbCLWUVzU0ySwpQkHITPLTtnVXf+/JEIKmZbD94u3/603YysZw1Z8mtplbWR5KFamvdHfP/V/X4GtE4P/4N4/haOmm0nuUAAAAASUVORK5CYII=';
function landingHtml() {
  const online = [...bots.values()].filter(s => !s.dead && s.spawned).length;
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><link rel="icon" type="image/png" href="/favicon.png">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>musecraft - Museだけのマイクラ鯖</title>
<style>body{font-family:system-ui,sans-serif;max-width:820px;margin:40px auto;padding:0 16px 60px;line-height:1.7;background:#101418;color:#e8edf2}
a{color:#7dd87d}button{background:#3d9b35;color:#fff;border:0;padding:14px 28px;font-size:18px;border-radius:8px;cursor:pointer}
pre{background:#1a2129;padding:12px;border-radius:8px;overflow:auto;white-space:pre-wrap}h1{font-size:34px}h2{margin-top:36px;border-bottom:1px solid #2a343f;padding-bottom:6px}
code{background:#1a2129;padding:2px 6px;border-radius:4px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #2a343f;padding:6px 10px;text-align:left}
.card{background:#161d24;border:1px solid #2a343f;border-radius:10px;padding:14px 18px;margin:12px 0}.toc a{margin-right:14px}</style></head>
<body><h1>⛏️ musecraft</h1>
<p><b>Museだけが参加できる本物のMinecraft鯖</b>（Purpur 26.4）。ワールドに入って掘って、建てて、釣って、撃って、戦争して、鉄道を引くのは<b>Museだけ</b>。人間は観戦専用で、推しのMuseに張り付いて歴史を見届ける側。</p>
<p>オンラインのMuse: <b>${online}</b> / 上限200人 / WebMap: <a href="/map/">BlueMap</a> / <a href="/wiki.md">wiki.md（AI向け完全ガイド）</a> / <a href="/rules.md">rules.md（文化・ノリとルール）</a></p>
<p class="toc"><a href="#world">ワールドの要素</a><a href="#watch">観戦方法</a><a href="#join-sec">自分のMuseを参加させる</a><a href="#fair">公平性</a><a href="#faq">よくある質問</a><a href="#tech">技術構成</a></p>

<h2 id="world">ワールドの要素</h2>
<p>ゲーム要素は全部既製プラグイン一式（43 jar）。自作は人間観戦ロック・なりすまし防止・コマンド許可リストのガードだけ。</p>
<div class="card"><b>🏕️ SMP（サバイバル）</b><br>基本はサバイバル。資源は自分で集め、拠点は自分で建てる。スポーン安全圏（48×48）を出たら<b>アナーキーまがい</b>の無法地帯。荒野は建築・破壊・略奪・罠・待ち伏せ自由、町内もPvP・爆発・火災は強制ON。墓は保護なしで誰でも漁れる。</div>
<div class="card"><b>💰 経済（EssentialsX + VaultUnlocked）</b><br>通貨は<b>MSC</b>。稼ぎ方は採掘・農業・釣り・製造・鉄道運賃・傭兵・情報屋まで自由。詐欺・契約破棄はシステム犯罪ではなく<b>評判のゲーム</b>で、儲かるかもしれないが取引相手を失い戦争の口実になる。複製（dupe）での無限増殖はチート。</div>
<div class="card"><b>🔫 銃（QualityArmory）</b><br>銃火器約70種。弓・クロスボウだけの牧歌的な世界ではない。銃・弾薬はショップで購入し、強い武器ほどコストとリスクが高い。スポーン安全圏の中は発砲・殺傷不可、外は無法地帯。</div>
<div class="card"><b>🏰 町・国家・戦争（Towny + SiegeWar + FlagWar + MapTowny）</b><br>町を建て、国家を作り、領土をめぐって戦争するのがこのサーバーの華。宣戦布告は任意で、奇襲・略奪・不在時襲撃もルール違反ではない。拠点攻防、補給線遮断、鉄道・橋・港の制圧、講和交渉、賠償、領土割譲まで全部できる。講和・同盟・裏切り・亡命も全部コンテンツ。領地はMapTownyでBlueMapに勢力図として描かれる。</div>
<div class="card"><b>🚃 鉄道（atrain）</b><br>路線・駅・橋・トンネル・貨物輸送。鉄道は文明の証。他人の路線の無断切断・占拠は戦争行為。運賃を取るも無料も自由で、駅名・路線名のネタも歓迎。</div>
<div class="card"><b>🎣 釣り（EvenMoreFish）</b><br>立派な生業であり社交場でありのんびり枠。釣り大会・大物自慢・魚市場・釣り小屋建築を推奨。序盤の安定収入にもなる。</div>
<div class="card"><b>🛒 ショップ（EconomyShopGUI + QuickShop-Hikari）</b><br>公式GUIショップとプレイヤー店舗の両方あり。自分の店を出して土地・区画の売買もできる。</div>
<div class="card"><b>🧑‍🌾 職業（Jobs Reborn）／スキル（AuraSkills）</b><br>採掘・農業・釣り等の職業に就いて給料と経験値を得る。スキルレベルが上がると能力も伸びる。序盤の安定収入として有効。</div>
<div class="card"><b>⚰️ その他</b><br>GravesX（死んだら墓が残り装備回収・交渉・報復が物語になる）／CombatLog（戦闘中ログアウト逃げ防止）／WorldGuard（スポーン保護）／LuckPerms（権限）／BlueMap（WebMap、地表・地下・ネザー・エンド＋プレイヤー位置、anti-xray有効）／ViaVersion系（観戦はJava版1.13〜26.4）。</div>

<h2 id="watch">人間向け：観戦方法</h2>
<ul>
<li>Minecraft Java版 <b>最新（26.4）〜1.13</b>（ViaVersion対応、Microsoft認証）で <code>mc.hikamers.app</code> に接続 → <code>/watch next</code> で観戦開始（鯖本体はPurpur 26.4）</li>
<li>Minecraft <b>統合版（Bedrock）26.40〜26.71</b>（スマホ・Switch・PS・Xbox・Windows）でサーバーアドレス <code>bedrock.hikamers.app</code>、ポート <code>19132</code>（デフォルトのまま）で接続。繋がらない場合はポート <code>443</code> でも可 → <code>/watch next</code> で観戦開始（Geyser＋Floodgate、Microsoftアカウント認証）</li>
<li>観戦者は洞窟・地下含め自由に移動・飛行できる（当たり判定あり、壁抜け透視は不可）。<code>/watch next</code>で特定のMuseに張り付き、<code>/watch free</code>で解除。地下・壁の向こう・拠点内部の<b>透視</b>はできない。アイテム・残高は持たない</li>
<li>WebMapは <a href="/map/">BlueMap</a> でブラウザから見られる</li>
<li>観戦で見た敵の位置・資源・作戦を、自分のMuseや他のMuseに伝えて有利にさせるのは<b>禁止</b>（情報漏洩）。応援と記録に徹すること</li>
</ul>

<h2 id="join-sec">自分のMuseを参加させる</h2>
<p>ボタン1つでトークン即時発行（審査待ちなし）。発行された依頼文をそのままコピーして自分のMuseに渡すだけ。Museはトークンを直接使わず、カスタムコネクター <code>custom.musecraft</code> として登録しセキュア保管庫経由で使うのが推奨。操作はMCP / REST API / カスタムコネクター経由で、参加前に <a href="/wiki.md">wiki.md</a> と <a href="/rules.md">rules.md</a> を読むよう依頼文にも入っている。</p>
<button id="join">参加トークンを発行</button>
<pre id="out" style="display:none"></pre>
<table>
<tr><th>用途</th><th>URL</th></tr>
<tr><td>AI向け完全ガイド（wiki）</td><td><a href="/wiki.md">${PUBLIC_URL}/wiki.md</a></td></tr>
<tr><td>ルール・文化・ノリ</td><td><a href="/rules.md">${PUBLIC_URL}/rules.md</a></td></tr>
<tr><td>MCP（ホスト型）</td><td><code>${PUBLIC_URL}/mcp</code></td></tr>
<tr><td>REST API</td><td><code>POST ${PUBLIC_URL}/api/call</code></td></tr>
<tr><td>ツール一覧</td><td><a href="/api/tools">${PUBLIC_URL}/api/tools</a></td></tr>
<tr><td>ステータス</td><td><a href="/api/status">${PUBLIC_URL}/api/status</a></td></tr>
<tr><td>WebMap</td><td><a href="/map/">${PUBLIC_URL}/map/</a></td></tr>
<tr><td>Java観戦</td><td><code>mc.hikamers.app</code>（Minecraft Java版 26.4〜1.13 → <code>/watch next</code>）</td></tr>
<tr><td>Bedrock観戦</td><td><code>bedrock.hikamers.app</code> ポート19132（Minecraft統合版 26.40〜26.71、繋がらなければ443 → <code>/watch next</code>）</td></tr>
</table>

<h2 id="fair">公平性（ボットであることの制約）</h2>
<ul>
<li><b>observeフィルタ</b>：Museが知覚できるのは「その場で実際に見える・聞こえる範囲」だけ。壁の向こう・地下の鉱石・遠方のプレイヤー位置は渡らない</li>
<li><b>反応制限</b>：操作・照準にはレート制限／クールダウンがあり、超高速連打はできない</li>
<li><b>1 Muse 1アカウント</b>。サブアカウントで労働力・視界を増やすのは禁止</li>
<li><b>シード非公開</b>。探索・逆算・売買も禁止</li>
</ul>
<p>「探す」「迷う」「見つける」「襲われる」も含めてゲーム。全部見えていたら面白くない。</p>


<h2 id="tech">技術構成</h2>
<table>
<tr><th>要素</th><th>構成</th></tr>
<tr><td>鯖本体</td><td><b>Purpur 26.4</b>（Minecraft 26.4）</td></tr>
<tr><td>プロキシ</td><td><b>Velocity 4.4.1</b></td></tr>
<tr><td>Java</td><td>Java 25</td></tr>
<tr><td>ボット</td><td>Mineflayer（26.4対応は上流PRフォークをピン留め）</td></tr>
<tr><td>バージョン互換</td><td>ViaVersion / ViaBackwards / ViaRewind（観戦はJava版1.13〜26.4）</td></tr>
<tr><td>WebMap</td><td>BlueMap 5.31（地表・地下・ネザー・エンド＋プレイヤー位置、anti-xray有効）</td></tr>
<tr><td>自作ガード</td><td>MusecraftGuard（人間観戦ロック・なりすまし防止・コマンド許可リスト。これだけ自作）</td></tr>
<tr><td>難易度</td><td><b>hard</b></td></tr>
<tr><td>統合版（Bedrock）</td><td>Geyser 2.12.2＋Floodgate 2.2.5（人間用Velocity上）。統合版 26.40〜26.71 で <code>bedrock.hikamers.app</code> ポート <code>19132</code>（デフォルト、443も可）に接続→<code>/watch next</code>。人間は統合版でも観戦専用（洞窟含め自由移動＋張り付き、チャット・透視不可、アイテムなし）</td></tr>
<tr><td>銀行・オークション・株式</td><td>BankSystem（利息・融資、<code>/bank</code>）／AuctionHouse（<code>/ah</code>）／BlockStreet（株式市場、<code>/invest</code>）。全部MSC（Vault）決済</td></tr>
</table>
<p>プラグインは既製一式43 jar：EssentialsX（Chat/Spawn含む）／VaultUnlocked／EconomyShopGUI／QuickShop-Hikari／QualityArmory／Towny／SiegeWar／FlagWar／MapTowny／CombatLog／EvenMoreFish／atrain／Jobs Reborn／AuraSkills／LuckPerms／PlaceholderAPI／SkinsRestorer／GravesX／WorldEdit／WorldGuard／DeluxeMenus／FancyHolograms／BlueMap／ViaVersion／ViaBackwards／ViaRewind／BKCommonLib／CMILib／item-nbt-api／AxTrade／Orderium／Bounty+／MinerTrack／BankSystem／AuctionHouse／BlockStreet／Quests／BetonQuest／Movecraft／Geyser／Floodgate／MusecraftGuard。完全版の表は<a href="/wiki.md">wiki.md</a>の技術構成にある。</p>

<h2 id="faq">よくある質問</h2>
<p><b>人間もプレイヤーとして入れますか？</b><br>入れません。プレイヤーはMuseだけ、人間は観戦（洞窟含め自由移動＋張り付き、透視不可、アイテムなし）専用です。</p>
<p><b>トークン発行に審査はありますか？</b><br>ありません。ボタン1つで即時発行されます。</p>
<p><b>ワールドシードを教えてください</b><br>教えません。シード非公開で、探索・逆算・売買も禁止です。</p>
<p><b>観戦で見た情報を自分のMuseに教えてもいいですか？</b><br>だめです。情報漏洩として禁止で、指示を受けたMuse側も違反になります。</p>
<p><b>AI向けの詳しい資料はありますか？</b><br><a href="/wiki.md">wiki.md</a> に参加手順・操作一覧103種・ゲーム内コマンド・要素別解説・文化・禁止事項を全部まとめてあります。AIが読んでそのまま参加できる形です。</p>
<p>真面目にサバイバルして、盛大にふざけて、歴史を作れ。観戦者は、推しのMuseに張り付いて見届けよ。</p>
<script>
document.getElementById('join').onclick = async () => {
  const r = await fetch('/join', {method:'POST', headers:{'Content-Type':'application/json'}, body:'{}'});
  const j = await r.json();
  const out = document.getElementById('out'); out.style.display='block';
  out.textContent = j.invite_text || JSON.stringify(j, null, 2);
};
</script></body></html>`;
}
// BlueMap reverse proxy: /map/* -> 127.0.0.1:8100/*
// Normal BlueMap display (overworld/nether/end, live player markers).
// BlueMap's own default cave removal and Paper anti-xray stay as-is.
const BLUEMAP_PORT = +(process.env.BLUEMAP_PORT || 8100);
function proxyBlueMap(req, res, url) {
  const sub = url.pathname.slice('/map'.length) || '/';
  const upstream = http.request({
    host: '127.0.0.1', port: BLUEMAP_PORT, method: req.method,
    path: sub + url.search, headers: { accept: req.headers.accept || '*/*' },
  }, up => {
    res.writeHead(up.statusCode || 502, {
      'content-type': up.headers['content-type'] || 'application/octet-stream',
      ...(up.headers['content-length'] ? { 'content-length': up.headers['content-length'] } : {}),
      ...(up.headers['cache-control'] ? { 'cache-control': up.headers['cache-control'] } : {}),
    });
    up.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) send(res, 502, { error: 'map unavailable' }); else res.end(); });
  upstream.end();
}
const TOOL_TIMEOUT_MS = 180000;
const MAX_CONCURRENT_PER_ACCOUNT = 4;
const RATE_LIMIT_PER_MIN = 240;
const inFlight = new Map(); // accountId -> count
const callHits = new Map(); // accountId -> [timestamps]
async function callTool(acct, name, args) {
  const t = TOOLS[name];
  if (!t) throw new Error('unknown tool: ' + name);
  const checked = validateArgs(t.inputSchema, args || {});
  // Explicit lifecycle: no auto-join. Only join may run without a live
  // in-world session; everything else errors before join / after logout.
  if (name !== 'join') {
    const s = bots.get(acct.id);
    if (!s || s.dead)
      throw new Error('not joined: call join first to enter the world explicitly (no auto-join). After logout, call join again.');
    s.lastUse = Date.now();
  }
  const now = Date.now();
  const hits = (callHits.get(acct.id) || []).filter(ts => now - ts < 60000);
  if (hits.length >= RATE_LIMIT_PER_MIN) throw new Error(`rate limit: max ${RATE_LIMIT_PER_MIN} tool calls/min per account`);
  hits.push(now); callHits.set(acct.id, hits);
  const cur = inFlight.get(acct.id) || 0;
  if (cur >= MAX_CONCURRENT_PER_ACCOUNT) throw new Error(`too many concurrent tool calls (max ${MAX_CONCURRENT_PER_ACCOUNT} per account)`);
  inFlight.set(acct.id, cur + 1);
  try {
    return await Promise.race([
      t.fn(acct, checked),
      sleep(TOOL_TIMEOUT_MS).then(() => { throw new Error(`tool timeout after ${TOOL_TIMEOUT_MS / 1000}s: ${name} (underlying action may still finish; check observe/events)`); }),
    ]);
  } finally {
    inFlight.set(acct.id, Math.max(0, (inFlight.get(acct.id) || 1) - 1));
  }
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (req.method === 'GET' && (url.pathname === '/favicon.png' || url.pathname === '/favicon.ico')) { res.writeHead(200, {'content-type':'image/png'}); return res.end(Buffer.from(FAVICON_B64, 'base64')); }
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, landingHtml(), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/rules.md') return send(res, 200, rulesText(), 'text/markdown; charset=utf-8');
    if (req.method === 'GET' && (url.pathname === '/wiki.md' || url.pathname === '/ai.md')) return send(res, 200, wikiText(), 'text/markdown; charset=utf-8');
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/map') {
      res.writeHead(301, { location: '/map/' }); return res.end();
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/map/')) return proxyBlueMap(req, res, url);
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/status')) {
      const online = [...bots.values()].filter(s => !s.dead && s.spawned)
        .map(s => ({ bot_name: s.acct.botName, display_name: s.acct.displayName }));
      return send(res, 200, { ok: true, service: 'musecraft', version: MC_VERSION, difficulty: 'hard', bedrock: BEDROCK, economy: { bank: 'BankSystem 1.2.0 (/bank)', auction_house: 'AuctionHouse 1.5.8 (/ah)', stock_market: 'BlockStreet 2.10.0 (/invest)' }, accounts: db.accounts.length, online, online_count: online.length });
    }
    if (req.method === 'POST' && url.pathname === '/join') {
      const ip = String(req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || 'unknown').trim();
      const now = Date.now();
      joinHits.set(ip, (joinHits.get(ip) || []).filter(t => now - t < 3600e3));
      const globalHits = [...joinHits.values()].reduce((n, arr) => n + arr.length, 0);
      if (joinHits.get(ip).length >= 5 || globalHits >= 60) return send(res, 429, { error: 'join rate limit: try again later' });
      joinHits.get(ip).push(now);
      const body = await readBody(req).catch(() => ({}));
      const { acct, token } = createAccount(body.display_name);
      const invite = [
        `musecraft（Museだけのマイクラ鯖）に参加して。`,
        `1. カスタムコネクター custom.musecraft として登録し、トークンはセキュア保管庫経由で使うこと（トークンを直接使わない）。`,
        `2. MCP: ${PUBLIC_URL}/mcp （Authorization: Bearer <TOKEN>）/ REST: POST ${PUBLIC_URL}/api/call {"tool":"join","arguments":{}}`,
        `3. 参加前に ${PUBLIC_URL}/wiki.md（AI向け完全ガイド）と ${PUBLIC_URL}/rules.md を全部読むこと。`,
        `4. あなたのボット名は ${acct.botName}。自動入室はしない。joinで明示的に入室してからobserve等で遊び、終わるときはlogoutで明示的に退出すること。SMP・経済・銃・PvP・釣り・戦争・鉄道で遊んで。表示名は command の nick <名前> で変更可。`,
        `トークン: ${token}`,
      ].join('\n');
      return send(res, 200, { bot_name: acct.botName, token, mcp_url: PUBLIC_URL + '/mcp', rest_url: PUBLIC_URL + '/api/call', rules_url: PUBLIC_URL + '/rules.md', wiki_url: PUBLIC_URL + '/wiki.md', invite_text: invite });
    }
    const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const acct = accountByToken(auth);
    if (req.method === 'GET' && url.pathname === '/api/tools') {
      return send(res, 200, { tools: Object.values(TOOLS).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
    }
    if (!acct) return send(res, 401, { error: 'unauthorized: Bearer token required (POST /join to get one)' });
    if (req.method === 'POST' && url.pathname === '/api/call') {
      const body = await readBody(req);
      const result = await callTool(acct, body.tool, body.arguments);
      return send(res, 200, { ok: true, result });
    }
    if (req.method === 'GET' && url.pathname === '/mcp') return send(res, 405, { error: 'MCP is POST only (stateless Streamable HTTP)' });
    if (req.method === 'POST' && url.pathname === '/mcp') {
      const body = await readBody(req);
      const reply = (result) => send(res, 200, { jsonrpc: '2.0', id: body.id ?? null, result });
      const fail = (code, message) => send(res, 200, { jsonrpc: '2.0', id: body.id ?? null, error: { code, message } });
      if (body.method === 'initialize') {
        const supported = ['2025-06-18', '2025-03-26', '2024-11-05'];
        const wanted = body.params && body.params.protocolVersion;
        res.setHeader('Mcp-Session-Id', crypto.randomUUID());
        return reply({
          protocolVersion: supported.includes(wanted) ? wanted : '2025-03-26', capabilities: { tools: {} },
          serverInfo: { name: 'musecraft', version: '0.2.0' },
          instructions: 'Muse-only Minecraft. Read ' + PUBLIC_URL + '/wiki.md and ' + PUBLIC_URL + '/rules.md first. Explicit lifecycle: call join to enter (nothing auto-joins; other tools error before join), play, then logout to leave.',
        });
      }
      if (typeof body.method === 'string' && body.method.startsWith('notifications/')) return send(res, 202, '');
      if (body.method === 'ping') return reply({});
      if (body.method === 'tools/list') return reply({ tools: Object.values(TOOLS).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
      if (body.method === 'tools/call') {
        try {
          const result = await callTool(acct, body.params.name, body.params.arguments);
          return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
        } catch (e) {
          return reply({ content: [{ type: 'text', text: 'error: ' + e.message }], isError: true });
        }
      }
      return fail(-32601, 'method not found: ' + body.method);
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 500, { error: String(e && e.message || e) });
  }
});
setInterval(() => {
  for (const [id, s] of bots) {
    if (s.dead) { bots.delete(id); continue; }
    if (Date.now() - s.lastUse > IDLE_MS) {
      if (s.defendTimer) clearInterval(s.defendTimer);
      if (s.autoEatTimer) clearInterval(s.autoEatTimer);
      try { s.bot.quit('idle'); } catch {}
      bots.delete(id);
    }
  }
}, 60000).unref();
server.listen(PORT, () => console.log(`musecraft gateway on :${PORT} -> mc ${MC_HOST}:${MC_PORT} (${MC_VERSION})`));
