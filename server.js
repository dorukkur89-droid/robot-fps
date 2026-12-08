
// FPS Robot Savaşı — Co-op sunucusu.
// Çalıştır: npm install && npm start
// Aynı sunucu hem oyunu (HTML) servis eder hem de WebSocket üzerinden odaları yönetir.
// Robot HP / hasar / ölüm SUNUCUDA doğrulanır; robot hareket yapay zekâsını odanın "host" oyuncusu çalıştırır,
// host düşerse sunucu diğer oyuncuyu host yapar (son bilinen robot konumlarıyla devam eder).

const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HTML = path.join(__dirname, 'index.html');

const TOTAL = 20, HP = [40, 70, 160], RC = [-110, -66, -22, 22, 66, 110], KEEP_MS = 60000;

const server = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');

  fs.readFile(HTML, (e, d) => {
    if (e) {
      res.writeHead(500);
      return res.end('index.html bulunamadı');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(d);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 65536 });
const rooms = new Map();

const rnd = (a, b) => a + Math.random() * (b - a);
const send = (ws, o) => {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(o));
};

function makeRobots() {
  const l = [];

  for (let i = 0; i < TOTAL; i++) {
    let x, z;

    do {
      const r = RC[(Math.random() * 6) | 0], o = rnd(-140, 140);

      if (Math.random() < .5) {
        x = r;
        z = o;
      } else {
        x = o;
        z = r;
      }
    } while (Math.hypot(x, z - 14) < 50);

    const type = i < 8 ? 0 : i < 16 ? 1 : 2;

    l.push({ id: i, type, hp: HP[type], x, z, dead: false });
  }

  return l;
}

const alive = room => room.robots
  .filter(r => !r.dead)
  .map(r => ({ id: r.id, type: r.type, hp: r.hp, x: r.x, z: r.z }));

function newCode() {
  const c = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s;

  do {
    s = '';
    for (let i = 0; i < 5; i++) {
      s += c[(Math.random() * c.length) | 0];
    }
  } while (rooms.has(s));

  return s;
}

const token = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

const others = (room, pid) => room.slots
  .map((s, i) => (i !== pid && s && s.ws) ? s : null)
  .filter(Boolean);

const bcast = (room, o) => room.slots.forEach(s => s && send(s.ws, o));

function ensureHost(room) {
  const h = room.slots[room.host];

  if (h && h.ws) return;

  const p = room.slots.findIndex(s => s && s.ws);

  if (p >= 0) {
    room.host = p;
    send(room.slots[p].ws, { t: 'host' });
  }
}

function dropSlot(room, pid) {
  const s = room.slots[pid];

  if (!s) return;

  clearTimeout(s.expire);
  room.slots[pid] = undefined;

  if (!room.slots.some(Boolean)) rooms.delete(room.code);
}

function detach(ws, explicit) {
  const room = ws.room;

  if (!room) return;

  const pid = ws.pid, s = room.slots[pid];
  ws.room = null;

  if (!s || s.ws !== ws) return;

  if (explicit) {
    dropSlot(room, pid);
  } else {
    s.ws = null;
    s.expire = setTimeout(() => dropSlot(room, pid), KEEP_MS);
  }

  others(room, pid).forEach(o => send(o.ws, { t: 'peerleft' }));
  ensureHost(room);
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => ws.isAlive = true);

  let bucket = 120, last = Date.now();

  ws.on('message', raw => {
    const now = Date.now();

    bucket = Math.min(120, bucket + (now - last) * .12);
    last = now;

    if (bucket < 1) return;
    bucket--;

    let m;

    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }

    if (!m || typeof m.t !== 'string') return;

    const name = String(m.name || 'Oyuncu')
      .replace(/[<>]/g, '')
      .slice(0, 14);

    if (m.t === 'create') {
      const requestedCode = String(m.code || '').trim().toUpperCase();

      if (!/^[A-Z0-9]{5}$/.test(requestedCode)) {
        return send(ws, { t: 'err', m: '5 karakterli bir oda kodu gir' });
      }

      if (rooms.has(requestedCode)) {
        return send(ws, { t: 'err', m: 'Bu oda kodu zaten kullanımda' });
      }

      detach(ws, true);

      const room = {
        code: requestedCode,
        robots: makeRobots(),
        slots: [],
        host: 0,
        kills: [0, 0]
      };

      const tk = token();

      room.slots[0] = {
        ws,
        name,
        tk,
        hitTokens: 20,
        hitT: now
      };

      rooms.set(room.code, room);
      ws.room = room;
      ws.pid = 0;

      return send(ws, {
        t: 'joined',
        code: room.code,
        pid: 0,
        token: tk,
        host: true,
        created: true,
        robots: alive(room),
        peer: null
      });
    }

    if (m.t === 'join') {
      const room = rooms.get(String(m.code || '').toUpperCase());

      if (!room) {
        return send(ws, { t: 'err', m: 'Oda bulunamadı' });
      }

      detach(ws, true);

      let pid = room.slots.findIndex(s => s && m.token && s.tk === m.token);
      let rejoin = pid >= 0;

      if (!rejoin) {
        pid = [0, 1].find(i => !room.slots[i]);
      }

      if (pid === undefined) {
        return send(ws, { t: 'err', m: 'Oda dolu' });
      }

      if (rejoin) {
        const old = room.slots[pid];

        clearTimeout(old.expire);

        if (old.ws && old.ws !== ws) {
          old.ws.room = null;
          old.ws.close();
        }

        old.ws = ws;
        old.name = name;
      } else {
        room.slots[pid] = {
          ws,
          name,
          tk: token(),
          hitTokens: 20,
          hitT: now
        };
      }

      ws.room = room;
      ws.pid = pid;

      ensureHost(room);

      const peer = others(room, pid)[0];

      send(ws, {
        t: 'joined',
        code: room.code,
        pid,
        token: room.slots[pid].tk,
        host: room.host === pid,
        rejoin,
        robots: alive(room),
        peer: peer ? peer.name : null
      });

      others(room, pid).forEach(o => send(o.ws, {
        t: 'peer',
        pid,
        name
      }));

      return;
    }

    const room = ws.room, pid = ws.pid;

    if (!room) return;

    const me = room.slots[pid];

    if (!me || me.ws !== ws) return;

    const relay = o => others(room, pid).forEach(s => send(s.ws, o));

    switch (m.t) {
      case 'p':
        relay({
          t: 'p',
          id: pid,
          x: +m.x,
          y: +m.y,
          z: +m.z,
          yaw: +m.yaw,
          pitch: +m.pitch,
          dash: m.dash ? 1 : 0,
          mv: m.mv ? 1 : 0,
          a: m.a ? 1 : 0
        });
        break;

      case 'f':
        if (Array.isArray(m.a) && Array.isArray(m.b)) {
          relay({
            t: 'f',
            a: m.a.slice(0, 3).map(Number),
            b: m.b.slice(0, 3).map(Number)
          });
        }
        break;

      case 'hit': {
        const r = room.robots[m.id], d = Number(m.d);

        if (!r || r.dead || (d !== 14 && d !== 28)) break;

        me.hitTokens = Math.min(20, me.hitTokens + (now - me.hitT) * .016);
        me.hitT = now;

        if (me.hitTokens < 1) break;

        me.hitTokens--;

        r.hp = Math.max(0, r.hp - d);

        bcast(room, {
          t: 'rh',
          id: r.id,
          hp: r.hp,
          by: pid
        });

        if (r.hp <= 0 && !r.dead) {
          r.dead = true;
          room.kills[pid]++;

          bcast(room, {
            t: 'rk',
            id: r.id,
            by: pid
          });

          if (room.robots.every(x => x.dead)) {
            bcast(room, {
              t: 'win',
              kills: room.kills
            });
          }
        }

        break;
      }

      case 'rs':
        if (room.host !== pid || !Array.isArray(m.r)) break;

        m.r.forEach(a => {
          const r = room.robots[a[0]];

          if (r && !r.dead) {
            r.x = +a[1];
            r.z = +a[2];
          }
        });

        relay({ t: 'rs', r: m.r });
        break;

      case 'rp':
        if (room.host === pid) {
          relay({
            t: 'rp',
            o: m.o,
            v: m.v,
            d: +m.d,
            s: +m.s
          });
        }
        break;

      case 'restart':
        if (room.robots.every(x => x.dead)) {
          room.robots = makeRobots();
          room.kills = [0, 0];

          bcast(room, {
            t: 'start',
            robots: alive(room)
          });
        }
        break;

      case 'leave':
        detach(ws, true);
        break;
    }
  });

  ws.on('close', () => detach(ws, false));
});

setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) return ws.terminate();

    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

server.listen(PORT, () => {
  console.log('Sunucu hazır: http://localhost:' + PORT);
});
