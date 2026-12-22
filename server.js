import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8080;

const ROOM_CAP = 50; // เพดานรวม คน + บอท
const TICK_MS = 50;  // 20 Hz
const ARENA_RADIUS = 2400;
const FOOD_TARGET = 360;
const FRUITS = ["apple", "banana", "berry", "orange", "grape"];

const server = http.createServer((req, res) => {
  const filePath = path.join(__dirname, "public", "index.html");
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(500);
      res.end("Error loading game");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

const humans = new Map();
const bots = new Map();
const foods = [];
let nextId = 1;
let nextFoodId = 1;

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function spawnFood(x, y, value = 10, kind = null) {
  const angle = rand(0, Math.PI * 2);
  const r = Math.sqrt(Math.random()) * (ARENA_RADIUS - 120);
  foods.push({
    id: nextFoodId++,
    x: x ?? Math.cos(angle) * r,
    y: y ?? Math.sin(angle) * r,
    value,
    kind: kind || FRUITS[Math.floor(Math.random() * FRUITS.length)],
  });
}

function ensureFoods() {
  while (foods.length < FOOD_TARGET) spawnFood();
}

function createSnake(id, name, isBot, skinIndex = 0) {
  const angle = rand(0, Math.PI * 2);
  const r = rand(0, 900);
  const x = Math.cos(angle) * r;
  const y = Math.sin(angle) * r;
  const segments = [];
  for (let i = 0; i < 12; i++) segments.push({ x: x - i * 8, y });
  return {
    id,
    name,
    isBot,
    skinIndex,
    x,
    y,
    angle,
    boosting: false,
    score: 60,
    alive: true,
    eatTimer: 0,
    spawnGrace: 60,
    segments,
  };
}

function syncBots() {
  const desired = Math.max(0, ROOM_CAP - humans.size);
  while (bots.size < desired) {
    const id = `bot_${nextId++}`;
    bots.set(id, createSnake(id, `Bot ${nextId}`, true, Math.floor(Math.random() * 6)));
  }
  while (bots.size > desired) {
    const firstKey = bots.keys().next().value;
    bots.delete(firstKey);
  }
}

function killSnake(s, dropFood = true) {
  if (!s.alive) return;
  s.alive = false;
  if (dropFood) {
    const drops = Math.min(28, Math.max(6, Math.floor(s.score / 25)));
    for (let i = 0; i < drops; i++) {
      const seg = s.segments[Math.floor(Math.random() * s.segments.length)] || { x: s.x, y: s.y };
      spawnFood(seg.x + rand(-24, 24), seg.y + rand(-24, 24), 14);
    }
  }
}

function allSnakes() {
  return [...humans.values(), ...bots.values()];
}

ensureFoods();
syncBots();

wss.on("connection", (ws) => {
  if (humans.size >= ROOM_CAP) {
    ws.send(JSON.stringify({ type: "full" }));
    ws.close();
    return;
  }

  const id = `p_${nextId++}`;
  const snake = createSnake(id, "คุณ", false, 0);
  snake.ws = ws;
  humans.set(id, snake);
  syncBots();

  ws.send(JSON.stringify({ type: "welcome", id, roomCap: ROOM_CAP, arenaRadius: ARENA_RADIUS }));

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "join") {
        if (typeof msg.name === "string" && msg.name.trim()) {
          snake.name = msg.name.trim().slice(0, 14);
        }
        if (typeof msg.skinIndex === "number") snake.skinIndex = Math.abs(msg.skinIndex) % 6;
        if (!snake.alive) {
          const fresh = createSnake(id, snake.name, false, snake.skinIndex);
          fresh.ws = ws;
          humans.set(id, fresh);
        }
      } else if (msg.type === "input") {
        const cur = humans.get(id);
        if (!cur || !cur.alive) return;
        if (typeof msg.angle === "number" && Number.isFinite(msg.angle)) cur.angle = msg.angle;
        cur.boosting = Boolean(msg.boosting);
      }
    } catch {}
  });

  ws.on("close", () => {
    humans.delete(id);
    syncBots();
  });
});

setInterval(() => {
  ensureFoods();
  const snakes = allSnakes();

  for (const s of snakes) {
    if (!s.alive) continue;
    if (s.spawnGrace > 0) s.spawnGrace--;
    if (s.eatTimer > 0) s.eatTimer--;

    if (s.isBot) {
      const distCenter = Math.hypot(s.x, s.y);
      if (distCenter > ARENA_RADIUS - 220) {
        const toCenter = Math.atan2(-s.y, -s.x);
        s.angle += Math.sin(toCenter - s.angle) * 0.25;
      } else {
        let target = null;
        let bestD = 320;
        for (let i = 0; i < foods.length; i += 3) {
          const f = foods[i];
          const d = Math.hypot(f.x - s.x, f.y - s.y);
          if (d < bestD) { bestD = d; target = f; }
        }
        if (target) {
          const desired = Math.atan2(target.y - s.y, target.x - s.x);
          s.angle += Math.sin(desired - s.angle) * 0.14;
        } else {
          s.angle += rand(-0.18, 0.18);
        }
      }
      s.boosting = Math.random() < 0.03 && s.score > 90;
    }

    // บูทได้ตั้งแต่เริ่มต้น จนถึงคะแนน 0
    const canBoost = s.boosting && s.score > 0;
    const speed = canBoost ? 9.5 : 5.6;
    if (canBoost) {
      s.score = Math.max(0, s.score - 0.35);
      if (s.score > 25 && Math.random() < 0.22) spawnFood(s.x, s.y, 6);
    }

    s.x += Math.cos(s.angle) * speed;
    s.y += Math.sin(s.angle) * speed;

    if (Math.hypot(s.x, s.y) > ARENA_RADIUS) {
      killSnake(s, true);
      continue;
    }

    const targetLen = Math.min(90, Math.max(10, Math.floor(s.score / 12)));
    s.segments.unshift({ x: s.x, y: s.y });
    const spacing = 7;
    const trimmed = [{ x: s.x, y: s.y }];
    let acc = 0;
    for (let i = 1; i < s.segments.length && trimmed.length < targetLen; i++) {
      const prev = trimmed[trimmed.length - 1];
      const cur = s.segments[i];
      acc += Math.hypot(cur.x - prev.x, cur.y - prev.y);
      if (acc >= spacing) {
        trimmed.push({ x: cur.x, y: cur.y });
        acc = 0;
      }
    }
    s.segments = trimmed;

    const eatRadius = 18 + Math.min(14, s.score / 140);
    for (let i = foods.length - 1; i >= 0; i--) {
      const f = foods[i];
      if ((f.x - s.x) ** 2 + (f.y - s.y) ** 2 <= eatRadius * eatRadius) {
        s.score += f.value;
        s.eatTimer = 10;
        foods.splice(i, 1);
      }
    }
  }

  // ชนตัวอื่น + ชนตัวเองหลังคอ
  for (const a of snakes) {
    if (!a.alive || a.spawnGrace > 0) continue;
    for (const b of snakes) {
      if (!b.alive) continue;
      const startIdx = a.id === b.id ? 6 : 1;
      for (let i = startIdx; i < b.segments.length; i++) {
        const seg = b.segments[i];
        const hitDist = a.id === b.id ? 9 : 15;
        if ((a.x - seg.x) ** 2 + (a.y - seg.y) ** 2 < hitDist * hitDist) {
          killSnake(a, true);
          break;
        }
      }
      if (!a.alive) break;
    }
  }

  for (const [id, b] of bots.entries()) {
    if (!b.alive) bots.set(id, createSnake(id, b.name, true, b.skinIndex));
  }

  const compactSnakes = snakes
    .filter((s) => s.alive)
    .map((s) => ({
      id: s.id,
      name: s.name,
      isBot: s.isBot,
      skinIndex: s.skinIndex,
      x: Math.round(s.x),
      y: Math.round(s.y),
      angle: Number(s.angle.toFixed(2)),
      boosting: s.boosting && s.score > 0,
      score: Math.round(s.score),
      eatTimer: s.eatTimer,
      segs: s.segments.filter((_, idx) => idx % 2 === 0).map((p) => [Math.round(p.x), Math.round(p.y)]),
    }));

  const compactFoods = foods.map((f) => [f.id, Math.round(f.x), Math.round(f.y), f.kind]);

  for (const [id, p] of humans.entries()) {
    if (!p.ws || p.ws.readyState !== 1) continue;
    p.ws.send(JSON.stringify({
      type: "state",
      youId: id,
      alive: p.alive,
      humans: humans.size,
      bots: bots.size,
      cap: ROOM_CAP,
      snakes: compactSnakes,
      foods: compactFoods,
    }));
  }
}, TICK_MS);

server.listen(PORT, () => {
  console.log(`Online Room (cap ${ROOM_CAP}) running on http://localhost:${PORT}`);
});
