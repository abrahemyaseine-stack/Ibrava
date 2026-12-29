const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type"
};
const DAY = 24 * 60 * 60 * 1000;
const ROOM_TTL = 30 * DAY;
const MATCH_TTL = 18 * 1000;
const CONNECT_TTL = 15 * 1000;
function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: JSON_HEADERS });
}
function makeId() { return crypto.randomUUID(); }
function makeSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, x => x.toString(16).padStart(2, "0")).join("");
}
function makeCode() {
  const v = crypto.getRandomValues(new Uint32Array(1))[0] % 100000000;
  return String(v).padStart(8, "0");
}
async function bodyJson(request) {
  try { return await request.json(); } catch (_) { return {}; }
}
function safeName(value) {
  const s = String(value || "رسام").trim().replace(/[<>]/g, "").slice(0, 24);
  return s || "رسام";
}

export class EbravaRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.queue = (await ctx.storage.get("queue")) || [];
      this.tickets = (await ctx.storage.get("tickets")) || {};
      this.privateRooms = (await ctx.storage.get("privateRooms")) || {};
      this.board = (await ctx.storage.get("board")) || null;
    });
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: JSON_HEADERS });

    if (url.pathname === "/api/match/join" && request.method === "POST") return this.matchJoin(request);
    if (url.pathname === "/api/match/status" && request.method === "GET") return this.matchStatus(url);
    if (url.pathname === "/api/match/cancel" && request.method === "POST") return this.matchCancel(request);
    if (url.pathname === "/api/private/create" && request.method === "POST") return this.privateCreate(request);
    if (url.pathname === "/api/private/join" && request.method === "POST") return this.privateJoin(request);

    if (url.pathname.endsWith("/init") && request.method === "POST") return this.initRoom(request);
    if (url.pathname.endsWith("/room-info") && request.method === "GET") return this.roomInfo();
    if (url.pathname.endsWith("/ws") && request.headers.get("Upgrade") === "websocket") return this.connectSocket(request);
    return json({ error: "Not found" }, 404);
  }

  async persistLobby() {
    await this.ctx.storage.put("queue", this.queue);
    await this.ctx.storage.put("tickets", this.tickets);
    await this.ctx.storage.put("privateRooms", this.privateRooms);
  }

  async initRoomData(roomId, data) {
    const id = this.env.ROOMS.idFromName(roomId);
    const stub = this.env.ROOMS.get(id);
    const req = new Request("https://ebrava.internal/init", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data)
    });
    const response = await stub.fetch(req);
    if (!response.ok) throw new Error("Could not initialize the room");
  }

  async matchJoin(request) {
    const input = await bodyJson(request);
    const userId = String(input.userId || "");
    if (!/^[a-f0-9-]{20,64}$/i.test(userId)) return json({ error: "Invalid user" }, 400);
    const name = safeName(input.name);
    const now = Date.now();

    this.queue = this.queue.filter(ticket => {
      const t = this.tickets[ticket];
      if (!t || t.status !== "waiting" || t.expiresAt <= now) {
        if (t && t.status === "waiting") t.status = "expired";
        return false;
      }
      return true;
    });

    const ownTicket = this.queue.find(ticket => this.tickets[ticket] && this.tickets[ticket].userId === userId);
    if (ownTicket) {
      await this.persistLobby();
      return json({ status: "waiting", ticket: ownTicket, expiresAt: this.tickets[ownTicket].expiresAt });
    }

    const firstTicket = this.queue.shift();
    if (firstTicket) {
      const first = this.tickets[firstTicket];
      const roomId = makeId();
      const token = makeSecret();
      const secondTicket = makeId();
      const roomData = {
        roomId,
        token,
        mode: "random",
        capacity: 2,
        ownerId: first.userId,
        title: "سبورة إبرافا",
        objects: [],
        locked: false,
        ready: false,
        createdAt: now,
        expiresAt: now + ROOM_TTL
      };
      this.tickets[firstTicket] = {
        ...first,
        status: "matched",
        roomId,
        token,
        mode: "random",
        ownerId: first.userId
      };
      this.tickets[secondTicket] = {
        userId,
        name,
        status: "matched",
        roomId,
        token,
        mode: "random",
        ownerId: first.userId,
        expiresAt: now + 2 * 60 * 1000
      };
      try {
        await this.initRoomData(roomId, roomData);
      } catch (error) {
        this.tickets[firstTicket].status = "expired";
        this.tickets[secondTicket].status = "expired";
        await this.persistLobby();
        return json({ error: "تعذر تجهيز الغرفة. حاول مرة أخرى." }, 503);
      }
      await this.persistLobby();
      return json({
        status: "matched",
        ticket: secondTicket,
        roomId,
        token,
        ownerId: first.userId,
        mode: "random"
      });
    }

    const ticket = makeId();
    this.tickets[ticket] = {
      userId,
      name,
      status: "waiting",
      expiresAt: now + MATCH_TTL
    };
    this.queue.push(ticket);
    await this.persistLobby();
    return json({ status: "waiting", ticket, expiresAt: now + MATCH_TTL });
  }

  async matchStatus(url) {
    const ticket = url.searchParams.get("ticket") || "";
    const t = this.tickets[ticket];
    if (!t) return json({ status: "expired" });
    if (t.status === "waiting" && t.expiresAt <= Date.now()) {
      t.status = "expired";
      this.queue = this.queue.filter(x => x !== ticket);
      await this.persistLobby();
    }
    return json({
      status: t.status,
      ticket,
      roomId: t.roomId,
      token: t.token,
      ownerId: t.ownerId,
      mode: t.mode
    });
  }

  async matchCancel(request) {
    const input = await bodyJson(request);
    const ticket = String(input.ticket || "");
    const t = this.tickets[ticket];
    if (t && t.status === "waiting") {
      t.status = "cancelled";
      this.queue = this.queue.filter(x => x !== ticket);
      await this.persistLobby();
    }
    return json({ status: t ? t.status : "cancelled" });
  }

  async privateCreate(request) {
    const input = await bodyJson(request);
    const userId = String(input.userId || "");
    if (!/^[a-f0-9-]{20,64}$/i.test(userId)) return json({ error: "Invalid user" }, 400);
    const capacity = Math.max(2, Math.min(8, Number(input.capacity) || 8));
    const now = Date.now();
    let code = makeCode();
    for (let i = 0; i < 8 && this.privateRooms[code]; i++) code = makeCode();
    if (this.privateRooms[code]) return json({ error: "Could not allocate a room code" }, 503);

    const roomId = makeId();
    const token = makeSecret();
    const record = {
      roomId,
      token,
      code,
      ownerId: userId,
      capacity,
      createdAt: now,
      expiresAt: now + ROOM_TTL
    };
    try {
      await this.initRoomData(roomId, {
        roomId,
        token,
        mode: "private",
        capacity,
        ownerId: userId,
        title: "سبورة إبرافا",
        objects: [],
        locked: false,
        ready: false,
        createdAt: now,
        expiresAt: now + ROOM_TTL
      });
    } catch (error) {
      return json({ error: "تعذر إنشاء الغرفة الآن" }, 503);
    }
    this.privateRooms[code] = record;
    await this.ctx.storage.put("privateRooms", this.privateRooms);
    return json({ status: "created", ...record, mode: "private" });
  }

  async privateJoin(request) {
    const input = await bodyJson(request);
    const code = String(input.code || "");
    if (!/^\d{8}$/.test(code)) return json({ error: "Invalid room code" }, 400);
    const record = this.privateRooms[code];
    if (!record || record.expiresAt <= Date.now()) return json({ error: "Room not found or expired" }, 404);

    const stub = this.env.ROOMS.get(this.env.ROOMS.idFromName(record.roomId));
    const infoResponse = await stub.fetch(new Request("https://ebrava.internal/room-info"));
    if (!infoResponse.ok) return json({ error: "Room unavailable" }, 404);
    const info = await infoResponse.json();
    if (info.members >= info.capacity) return json({ error: "Room full" }, 409);

    return json({
      status: "joined",
      roomId: record.roomId,
      token: record.token,
      code,
      ownerId: record.ownerId,
      capacity: record.capacity,
      mode: "private"
    });
  }

  async initRoom(request) {
    const data = await bodyJson(request);
    if (!data.roomId || !data.token || !data.mode) return json({ error: "Missing room data" }, 400);
    const existing = await this.ctx.storage.get("board");
    if (existing) {
      if (existing.token !== data.token) return json({ error: "Room already exists" }, 409);
      this.board = existing;
      return json({ status: "ready" });
    }
    this.board = {
      roomId: data.roomId,
      token: data.token,
      mode: data.mode === "random" ? "random" : "private",
      capacity: Math.max(2, Math.min(8, Number(data.capacity) || 2)),
      ownerId: String(data.ownerId || ""),
      title: String(data.title || "سبورة إبرافا").slice(0, 80),
      objects: Array.isArray(data.objects) ? data.objects.slice(0, 1200) : [],
      locked: !!data.locked,
      ready: false,
      partnerDeadline: 0,
      createdAt: Number(data.createdAt) || Date.now(),
      expiresAt: Number(data.expiresAt) || Date.now() + ROOM_TTL
    };
    await this.ctx.storage.put("board", this.board);
    await this.ctx.storage.setAlarm(this.board.expiresAt);
    return json({ status: "created" });
  }

  async roomInfo() {
    const board = await this.ctx.storage.get("board");
    if (!board) return json({ error: "Room not found" }, 404);
    return json({
      capacity: board.capacity,
      members: this.liveSockets().length,
      expiresAt: board.expiresAt
    });
  }

  liveSockets() {
    return (this.ctx.getWebSockets("room") || []).filter(socket => socket.readyState === 1);
  }

  users() {
    return this.liveSockets().map(socket => {
      try {
        const data = socket.deserializeAttachment() || {};
        return { userId: data.userId, name: data.name || "رسام" };
      } catch (_) {
        return { name: "رسام" };
      }
    });
  }

  sendSocket(socket, message) {
    try { if (socket.readyState === 1) socket.send(JSON.stringify(message)); } catch (_) {}
  }

  broadcast(message, except) {
    for (const socket of this.liveSockets()) {
      if (socket !== except) this.sendSocket(socket, message);
    }
  }

  async connectSocket(request) {
    const board = await this.ctx.storage.get("board");
    if (!board || board.expiresAt <= Date.now()) return json({ error: "Room expired" }, 404);
    const url = new URL(request.url);
    const token = url.searchParams.get("token") || "";
    if (token !== board.token) return json({ error: "Invalid room token" }, 403);

    const current = this.liveSockets();
    if (current.length >= board.capacity) return json({ error: "Room full" }, 409);
    const userId = url.searchParams.get("userId") || "";
    if (!/^[a-f0-9-]{20,64}$/i.test(userId)) return json({ error: "Invalid user" }, 400);
    const name = safeName(url.searchParams.get("name"));

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment({ userId, name, joinedAt: Date.now() });
    this.ctx.acceptWebSocket(server, "room");

    let users = this.users();
    if (users.length >= 2) {
      board.ready = true;
      board.partnerDeadline = 0;
      await this.ctx.storage.put("board", board);
      await this.ctx.storage.setAlarm(board.expiresAt);
    } else if (board.mode === "random") {
      board.ready = false;
      board.partnerDeadline = Date.now() + CONNECT_TTL;
      await this.ctx.storage.put("board", board);
      await this.ctx.storage.setAlarm(board.partnerDeadline);
    }
    this.board = board;

    this.sendSocket(server, {
      k: "init",
      board: {
        title: board.title,
        objects: board.objects,
        locked: board.locked,
        ownerId: board.ownerId
      },
      users,
      ready: board.ready
    });

    if (users.length >= 2) {
      this.broadcast({ k: "ready", users });
      this.broadcast({ k: "users", users });
    } else {
      this.sendSocket(server, { k: "waiting_partner" });
      this.broadcast({ k: "users", users });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    const board = await this.ctx.storage.get("board");
    if (!board || board.expiresAt <= Date.now()) {
      this.sendSocket(socket, { k: "room_expired" });
      try { socket.close(1000, "expired"); } catch (_) {}
      return;
    }
    let raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (raw.length > 700000) return;
    let data;
    try { data = JSON.parse(raw); } catch (_) { return; }
    if (!data || typeof data.k !== "string") return;

    let attachment = {};
    try { attachment = socket.deserializeAttachment() || {}; } catch (_) {}
    const isOwner = attachment.userId === board.ownerId;
    const editKinds = ["v", "u", "d", "s"];
    if (board.locked && !isOwner && editKinds.includes(data.k)) return;

    if (data.k === "h") {
      this.sendSocket(socket, {
        k: "init",
        board: { title: board.title, objects: board.objects, locked: board.locked, ownerId: board.ownerId },
        users: this.users(),
        ready: board.ready
      });
      return;
    }
    if (data.k === "v" && data.o && data.o.id) {
      this.broadcast({ k: "v", o: data.o }, socket);
      return;
    }
    if (data.k === "u" && data.o && data.o.id) {
      const index = board.objects.findIndex(o => o.id === data.o.id);
      if (index < 0 && board.objects.length >= 1200) return;
      if (index < 0) board.objects.push(data.o); else board.objects[index] = data.o;
      await this.ctx.storage.put("board", board);
      this.board = board;
      this.broadcast({ k: "u", o: data.o }, socket);
      return;
    }
    if (data.k === "d" && data.id) {
      board.objects = board.objects.filter(o => o.id !== data.id);
      await this.ctx.storage.put("board", board);
      this.board = board;
      this.broadcast({ k: "d", id: data.id }, socket);
      return;
    }
    if (data.k === "s" && Array.isArray(data.o) && data.o.length <= 1200) {
      board.objects = data.o;
      if (isOwner && data.lk !== undefined) board.locked = !!data.lk;
      if (data.n !== undefined && isOwner) board.title = String(data.n).slice(0, 80);
      await this.ctx.storage.put("board", board);
      this.board = board;
      this.broadcast({ k: "s", o: board.objects, n: board.title, lk: board.locked }, socket);
      return;
    }
    if (data.k === "m" && isOwner) {
      if (data.n !== undefined) board.title = String(data.n).slice(0, 80);
      if (data.lk !== undefined) board.locked = !!data.lk;
      await this.ctx.storage.put("board", board);
      this.board = board;
      this.broadcast({ k: "m", n: board.title, lk: board.locked }, socket);
    }
  }

  async webSocketClose(socket, code, reason, wasClean) {
    const board = await this.ctx.storage.get("board");
    if (!board) return;
    const users = this.users();
    if (board.mode === "random" && board.ready && users.length < 2) {
      board.ready = false;
      board.partnerDeadline = Date.now() + CONNECT_TTL;
      await this.ctx.storage.put("board", board);
      await this.ctx.storage.setAlarm(board.partnerDeadline);
      this.broadcast({ k: "partner_left", users });
    } else {
      this.broadcast({ k: "users", users });
    }
  }

  async webSocketError(socket, error) {
    await this.webSocketClose(socket, 1006, "socket error", false);
  }

  async alarm() {
    const board = await this.ctx.storage.get("board");
    if (!board) return;
    const now = Date.now();
    if (now >= board.expiresAt) {
      this.broadcast({ k: "room_expired" });
      for (const socket of this.liveSockets()) {
        try { socket.close(1000, "room retention expired"); } catch (_) {}
      }
      await this.ctx.storage.deleteAll();
      this.board = null;
      return;
    }
    if (board.mode === "random" && !board.ready && board.partnerDeadline && now >= board.partnerDeadline) {
      this.broadcast({ k: "partner_missing" });
      for (const socket of this.liveSockets()) {
        try { socket.close(1000, "partner did not join"); } catch (_) {}
      }
      await this.ctx.storage.delete("board");
      this.board = null;
      return;
    }
    await this.ctx.storage.setAlarm(board.expiresAt);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: JSON_HEADERS });

    if (url.pathname === "/health") {
      return json({ status: "ok", service: "EBRAVA", version: "2.0.0", storage: "Cloudflare Durable Objects" });
    }

    if (url.pathname.startsWith("/api/match/") || url.pathname.startsWith("/api/private/")) {
      const lobby = env.ROOMS.get(env.ROOMS.idFromName("ebrava-global-lobby"));
      return lobby.fetch(request);
    }

    const roomMatch = url.pathname.match(/^\/api\/room\/([a-f0-9-]{36})\/ws$/i);
    if (roomMatch) {
      const room = env.ROOMS.get(env.ROOMS.idFromName(roomMatch[1]));
      return room.fetch(request);
    }

    if (url.pathname === "/favicon.ico") {
      return new Response(await (await env.ASSETS.fetch(new Request(new URL("/logo.svg", request.url)))).arrayBuffer(), {
        headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" }
      });
    }
    if (url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml" || url.pathname === "/site.webmanifest" || url.pathname === "/logo.svg") {
      return env.ASSETS.fetch(request);
    }
    return env.ASSETS.fetch(request);
  }
};