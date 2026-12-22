const path = require('path');
const http = require('http');
const express = require('express');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 30;
const WORLD_RADIUS = 2400;
const TICK_RATE = 20; // 20 Hz พอดีกับ Render แผนฟรี (client interpolate เอง)
const MAX_FRUITS = 260;
const FRUIT_TYPES = ['apple', 'berry', 'citrus', 'watermelon', 'starfruit'];

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true, players: clients.size });
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, perMessageDeflate: false });

const clients = new Map(); // id -> { ws, worm }
const fruits = new Map();  // id -> fruit
let nextFruitId = 1;
let nextPlayerId = 1;

function randomPoint(margin = 200) {
  const r = Math.sqrt(Math.random()) * (WORLD_RADIUS - margin);
  const a = Math.random() * Math.PI * 2;
  return { x: Math.cos(a) * r, y: Math.sin(a) * r };
}

function createFruit(x, y, type, value = 1) {
  if (fruits.size >= MAX_FRUITS) return;
  const id = nextFruitId++;
  const chosenType = type || FRUIT_TYPES[Math.floor(Math.random() * FRUIT_TYPES.length)];
  fruits.set(id, {
    id,
    x,
    y,
    type: chosenType,
    value
  });
}

function seedFruits() {
  while (fruits.size < 180) {
    const p = randomPoint(180);
    createFruit(p.x, p.y, null, Math.random() < 0.15 ? 2 : 1);
  }
}

function createWorm(id, name, skin) {
  const start = randomPoint(350);
  const angle = Math.random() * Math.PI * 2;
  const segments = [];
  for (let i = 0; i < 14; i++) {
    segments.push({ x: start.x - Math.cos(angle) * i * 8, y: start.y - Math.sin(angle) * i * 8 });
  }
  return {
    id,
    name: (name || 'Player').slice(0, 16),
    skin: skin || 'neon_cyber',
    x: start.x,
    y: start.y,
    angle,
    targetAngle: angle,
    boosting: false,
    stamina: 100,
    staminaLocked: false,
    score: 0,
    fruitsEaten: 0,
    eatenHistory: [],
    segments,
    alive: true,
    respawnAt: 0,
    eatTongueUntil: 0,
    regenPauseUntil: 0
  };
}

function wormRadius(score) {
  return Math.min(34, 13 + Math.sqrt(Math.max(0, score)) * 0.45);
}

function dropFruitsOnDeath(worm) {
  const history = worm.eatenHistory.slice(-70); // จำกัดเพื่อกัน lag บน Render ฟรี
  const totalDrops = Math.min(75, Math.max(12, history.length));
  for (let i = 0; i < totalDrops; i++) {
    const seg = worm.segments[i % worm.segments.length] || { x: worm.x, y: worm.y };
    const type = history[i % history.length] || FRUIT_TYPES[i % FRUIT_TYPES.length];
    const jitter = 18 + Math.random() * 55;
    const ang = Math.random() * Math.PI * 2;
    createFruit(
      Math.max(-WORLD_RADIUS + 80, Math.min(WORLD_RADIUS - 80, seg.x + Math.cos(ang) * jitter)),
      Math.max(-WORLD_RADIUS + 80, Math.min(WORLD_RADIUS - 80, seg.y + Math.sin(ang) * jitter)),
      type,
      2
    );
  }
}

wss.on('connection', (ws) => {
  if (clients.size >= MAX_PLAYERS) {
    ws.send(JSON.stringify({ type: 'room_full', maxPlayers: MAX_PLAYERS }));
    ws.close();
    return;
  }

  const id = nextPlayerId++;
  const worm = createWorm(id, `Player ${id}`, 'neon_cyber');
  clients.set(id, { ws, worm });

  ws.send(JSON.stringify({
    type: 'welcome',
    id,
    maxPlayers: MAX_PLAYERS,
    worldRadius: WORLD_RADIUS
  }));

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    const entry = clients.get(id);
    if (!entry) return;
    const w = entry.worm;

    if (msg.type === 'join') {
      const fresh = createWorm(id, msg.name, msg.skin);
      entry.worm = fresh;
      return;
    }

    if (msg.type === 'input') {
      if (typeof msg.angle === 'number' && Number.isFinite(msg.angle)) {
        w.targetAngle = msg.angle;
      }
      w.boosting = Boolean(msg.boosting);
    }

    if (msg.type === 'respawn' && !w.alive) {
      const fresh = createWorm(id, msg.name || w.name, msg.skin || w.skin);
      entry.worm = fresh;
    }
  });

  ws.on('close', () => {
    const entry = clients.get(id);
    if (entry && entry.worm.alive) {
      dropFruitsOnDeath(entry.worm);
    }
    clients.delete(id);
  });
});

seedFruits();

const dt = 1 / TICK_RATE;
setInterval(() => {
  const now = Date.now();
  const activeWorms = [];

  for (const { worm: w } of clients.values()) {
    if (!w.alive) continue;

    // หมุนมุมอย่างนุ่มนวล
    let diff = w.targetAngle - w.angle;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    w.angle += diff * Math.min(1, 9 * dt);

    // สเตมิน่า + ล็อกที่ 35%
    const wantsBoost = w.boosting && !w.staminaLocked && w.stamina > 0.5;
    if (wantsBoost) {
      w.stamina = Math.max(0, w.stamina - 36 * dt);
      w.regenPauseUntil = now + 650;
      if (w.stamina <= 0.5) {
        w.stamina = 0;
        w.staminaLocked = true;
      }
    } else if (now >= w.regenPauseUntil) {
      w.stamina = Math.min(100, w.stamina + 20 * dt);
      if (w.staminaLocked && w.stamina >= 35) {
        w.staminaLocked = false;
      }
    }

    const speed = wantsBoost ? 330 : 195;
    w.x += Math.cos(w.angle) * speed * dt;
    w.y += Math.sin(w.angle) * speed * dt;

    // ชนขอบสนาม
    const distFromCenter = Math.hypot(w.x, w.y);
    if (distFromCenter > WORLD_RADIUS - 24) {
      w.alive = false;
      dropFruitsOnDeath(w);
      continue;
    }

    // อัปเดตปล้องตามขนาด
    const radius = wormRadius(w.score);
    const spacing = Math.max(7, radius * 0.58);
    w.segments[0] = { x: w.x, y: w.y };
    for (let i = 1; i < w.segments.length; i++) {
      const prev = w.segments[i - 1];
      const curr = w.segments[i];
      const dx = prev.x - curr.x;
      const dy = prev.y - curr.y;
      const d = Math.hypot(dx, dy) || 0.0001;
      if (d > spacing) {
        curr.x = prev.x - (dx / d) * spacing;
        curr.y = prev.y - (dy / d) * spacing;
      }
    }

    // เก็บผลไม้
    const eatRange = radius + 16;
    for (const [fid, f] of fruits.entries()) {
      const dx = f.x - w.x;
      const dy = f.y - w.y;
      if (dx * dx + dy * dy <= eatRange * eatRange) {
        fruits.delete(fid);
        w.score += f.value * 10;
        w.fruitsEaten += f.value;
        w.eatTongueUntil = now + 450;
        w.eatenHistory.push(f.type);
        if (w.eatenHistory.length > 240) w.eatenHistory.shift();

        const targetLen = Math.min(180, 14 + Math.floor(w.score / 25));
        while (w.segments.length < targetLen) {
          const tail = w.segments[w.segments.length - 1];
          w.segments.push({ x: tail.x, y: tail.y });
        }
      }
    }

    activeWorms.push(w);
  }

  // ตรวจชนระหว่างผู้เล่น
  for (const a of activeWorms) {
    if (!a.alive) continue;
    const ra = wormRadius(a.score) * 0.72;
    for (const b of activeWorms) {
      if (a.id === b.id || !b.alive) continue;
      const rb = wormRadius(b.score) * 0.72;
      for (let i = 2; i < b.segments.length; i += 2) {
        const seg = b.segments[i];
        const dx = a.x - seg.x;
        const dy = a.y - seg.y;
        if (dx * dx + dy * dy < (ra + rb) * (ra + rb)) {
          a.alive = false;
          dropFruitsOnDeath(a);
          break;
        }
      }
      if (!a.alive) break;
    }
  }

  seedFruits();

  const snapshot = {
    type: 'state',
    t: now,
    playerCount: clients.size,
    maxPlayers: MAX_PLAYERS,
    worms: Array.from(clients.values()).map(({ worm: w }) => ({
      id: w.id,
      name: w.name,
      skin: w.skin,
      alive: w.alive,
      score: w.score,
      fruitsEaten: w.fruitsEaten,
      stamina: Math.round(w.stamina),
      staminaLocked: w.staminaLocked,
      boosting: w.boosting && !w.staminaLocked && w.stamina > 0.5,
      angle: w.angle,
      eatTongue: now < w.eatTongueUntil,
      radius: wormRadius(w.score),
      segments: w.segments.filter((_, idx) => idx % 2 === 0 || idx === w.segments.length - 1)
    })),
    fruits: Array.from(fruits.values())
  };

  const payload = JSON.stringify(snapshot);
  for (const { ws } of clients.values()) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
    }
  }
}, 1000 / TICK_RATE);

server.listen(PORT, () => {
  console.log(`worms-online listening on ${PORT}`);
});
