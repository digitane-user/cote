const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { promisify } = require("util");
const { WebSocketServer, WebSocket } = require("ws");

const scrypt = promisify(crypto.scrypt);
const PORT = Number(process.env.PORT || 4173);
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
const DATA_FILE = path.join(DATA_DIR, "data.json");
const SESSION_COOKIE = "mellow_session";
const SESSION_LIFETIME = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 2_800_000;
const socketsByUser = new Map();

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadDatabase() {
  if (!fs.existsSync(DATA_FILE)) {
    return { users: [], posts: [], conversations: [], notifications: [], sessions: [] };
  }
  try {
    const value = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return {
      users: Array.isArray(value.users) ? value.users : [],
      posts: Array.isArray(value.posts) ? value.posts : [],
      conversations: Array.isArray(value.conversations) ? value.conversations : [],
      notifications: Array.isArray(value.notifications) ? value.notifications : [],
      sessions: Array.isArray(value.sessions) ? value.sessions : []
    };
  } catch (error) {
    throw new Error(`Cannot read ${DATA_FILE}: ${error.message}`);
  }
}

const database = loadDatabase();

function saveDatabase() {
  const temporary = `${DATA_FILE}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(database), "utf8");
  fs.renameSync(temporary, DATA_FILE);
}

function json(res, status, value, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    ...headers
  });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        tooLarge = true;
        reject(Object.assign(new Error("リクエストが大きすぎます"), { status: 413 }));
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(Object.assign(new Error("JSON形式のリクエストを送ってください"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function cookieValue(req, key) {
  const cookies = String(req.headers.cookie || "").split(";");
  const entry = cookies.map((part) => part.trim()).find((part) => part.startsWith(`${key}=`));
  return entry ? decodeURIComponent(entry.slice(key.length + 1)) : "";
}

function hashSession(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function sessionUser(req) {
  const token = cookieValue(req, SESSION_COOKIE);
  const tokenHash = token ? hashSession(token) : "";
  const session = database.sessions.find((entry) => entry.tokenHash === tokenHash);
  if (!session || session.expiresAt < Date.now()) {
    return null;
  }
  return database.users.find((user) => user.id === session.userId) || null;
}

function issueSession(req, res, user, rememberDevice) {
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + SESSION_LIFETIME;
  database.sessions = database.sessions.filter((session) => session.expiresAt > Date.now());
  database.sessions.push({ tokenHash: hashSession(token), userId: user.id, expiresAt });
  saveDatabase();
  const secure = req.headers["x-forwarded-proto"] === "https" || req.socket.encrypted;
  const persistence = rememberDevice ? `; Max-Age=${SESSION_LIFETIME / 1000}` : "";
  res.setHeader("Set-Cookie",
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/${persistence}${secure ? "; Secure" : ""}`);
}

function publicUser(user, viewerId) {
  return {
    id: user.id,
    name: user.name,
    handle: user.username,
    bio: user.bio || "",
    avatar: user.avatar || user.name.slice(0, 1),
    color: user.color || "#7b72df",
    image: user.image || "",
    verified: false,
    following: user.following.includes(viewerId),
    followers: database.users.filter((candidate) => candidate.following.includes(user.id)).length
  };
}

function meProfile(user) {
  return {
    id: user.id,
    name: user.name,
    handle: user.username,
    bio: user.bio || "",
    avatar: user.avatar || user.name.slice(0, 1),
    color: user.color || "#7b72df",
    image: user.image || "",
    followers: database.users.filter((candidate) => candidate.following.includes(user.id)).length
  };
}

function cleanImage(value) {
  if (!value) return "";
  const image = String(value);
  if (!/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(image) || image.length > 2_000_000) {
    throw Object.assign(new Error("PNG/JPEG/WebP/GIF画像（約1.5MB以下）を選んでください"), { status: 400 });
  }
  return image;
}

function addNotification(userId, actorId, kind, postId = "") {
  if (!userId || userId === actorId) return;
  database.notifications.unshift({
    id: crypto.randomUUID(),
    userId,
    actorId,
    kind,
    postId,
    createdAt: Date.now(),
    read: false
  });
  database.notifications = database.notifications.slice(0, 5000);
}

function conversationFor(id, userId) {
  return database.conversations.find((conversation) =>
    conversation.id === id && conversation.participants.includes(userId)
  );
}

function emitUser(userId, payload) {
  const sockets = socketsByUser.get(userId);
  if (!sockets) return;
  const message = JSON.stringify(payload);
  for (const socket of sockets) {
    if (socket.readyState === WebSocket.OPEN) socket.send(message);
  }
}

function emitPostRefresh() {
  for (const user of database.users) emitUser(user.id, { type: "feed:refresh" });
}

function bootstrap(user) {
  const viewerId = user.id;
  const users = database.users
    .filter((entry) => entry.id !== viewerId)
    .map((entry) => publicUser(entry, viewerId));
  const userIds = new Set([viewerId, ...users.map((entry) => entry.id)]);
  const posts = [...database.posts]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 100)
    .map((post) => ({
      id: post.id,
      userId: post.userId === viewerId ? "me" : post.userId,
      text: post.text,
      image: post.image,
      location: post.location,
      createdAt: post.createdAt,
      likes: post.likedBy.length,
      liked: post.likedBy.includes(viewerId),
      saved: post.savedBy.includes(viewerId),
      comments: post.comments.map((comment) => ({
        id: comment.id,
        userId: comment.userId === viewerId ? "me" : comment.userId,
        text: comment.text,
        createdAt: comment.createdAt
      }))
    }));
  const notifications = database.notifications
    .filter((notice) => notice.userId === viewerId)
    .slice(0, 50)
    .map((notice) => ({
      id: notice.id,
      userId: notice.actorId === viewerId ? "me" : notice.actorId,
      text: notice.kind === "like"
        ? "さんがあなたの投稿にいいねしました"
        : notice.kind === "follow"
          ? "さんがあなたをフォローしました"
          : notice.kind === "comment"
            ? "さんがあなたの投稿にコメントしました"
            : "さんからメッセージが届きました",
      kind: notice.kind,
      createdAt: notice.createdAt,
      read: notice.read
    }));
  return {
    profile: meProfile(user),
    users,
    posts,
    notifications,
    userIds: [...userIds]
  };
}

function conversationSummary(conversation, userId) {
  const otherId = conversation.participants.find((id) => id !== userId);
  const other = database.users.find((entry) => entry.id === otherId);
  if (!other) return null;
  const last = conversation.messages[conversation.messages.length - 1] || null;
  return {
    id: conversation.id,
    user: publicUser(other, userId),
    lastMessage: last ? { text: last.text, createdAt: last.createdAt, senderId: last.senderId } : null,
    unread: conversation.messages.filter((message) =>
      message.senderId !== userId && !message.readBy.includes(userId)
    ).length
  };
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const segments = pathname.split("/").filter(Boolean);

  if (req.method === "GET" && pathname === "/api/health") {
    json(res, 200, { ok: true });
    return;
  }

  if (req.method === "POST" && pathname === "/api/register") {
    const body = await readBody(req);
    const name = String(body.name || "").trim();
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (name.length < 1 || name.length > 30) throw Object.assign(new Error("表示名は1〜30文字で入力してください"), { status: 400 });
    if (!/^[a-z0-9._]{3,24}$/.test(username)) throw Object.assign(new Error("ユーザーIDは英数字・ピリオド・_で3〜24文字です"), { status: 400 });
    if (password.length < 8 || password.length > 128) throw Object.assign(new Error("パスワードは8文字以上で入力してください"), { status: 400 });
    if (database.users.some((entry) => entry.username === username)) throw Object.assign(new Error("そのユーザーIDはすでに使われています"), { status: 409 });
    const salt = crypto.randomBytes(16);
    const passwordHash = await scrypt(password, salt, 64);
    const user = {
      id: crypto.randomUUID(), name, username, bio: "", avatar: name.slice(0, 1),
      color: ["#7b72df", "#e6a1b6", "#70a9b5", "#e5ad68", "#75a982"][database.users.length % 5],
      image: "", salt: salt.toString("hex"), passwordHash: passwordHash.toString("hex"), following: []
    };
    database.users.push(user);
    saveDatabase();
    issueSession(req, res, user, body.rememberDevice === true);
    json(res, 201, { user: meProfile(user) });
    return;
  }

  if (req.method === "POST" && pathname === "/api/login") {
    const body = await readBody(req);
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    const user = database.users.find((entry) => entry.username === username);
    if (!user) throw Object.assign(new Error("ユーザーIDまたはパスワードが違います"), { status: 401 });
    const attempt = await scrypt(password, Buffer.from(user.salt, "hex"), 64);
    const expected = Buffer.from(user.passwordHash, "hex");
    if (attempt.length !== expected.length || !crypto.timingSafeEqual(attempt, expected)) {
      throw Object.assign(new Error("ユーザーIDまたはパスワードが違います"), { status: 401 });
    }
    issueSession(req, res, user, body.rememberDevice === true);
    json(res, 200, { user: meProfile(user) });
    return;
  }

  if (req.method === "POST" && pathname === "/api/logout") {
    const token = cookieValue(req, SESSION_COOKIE);
    const tokenHash = token ? hashSession(token) : "";
    database.sessions = database.sessions.filter((session) => session.tokenHash !== tokenHash);
    saveDatabase();
    json(res, 200, { ok: true }, { "Set-Cookie": `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
    return;
  }

  const user = sessionUser(req);
  if (!user) {
    json(res, 401, { error: "ログインしてください" });
    return;
  }
  const userId = user.id;

  if (req.method === "GET" && pathname === "/api/bootstrap") {
    json(res, 200, bootstrap(user));
    return;
  }

  if (req.method === "POST" && pathname === "/api/notifications/read") {
    for (const notice of database.notifications) {
      if (notice.userId === userId) notice.read = true;
    }
    saveDatabase();
    json(res, 200, { ok: true });
    return;
  }

  if (req.method === "PUT" && pathname === "/api/profile") {
    const body = await readBody(req);
    const name = String(body.name || "").trim();
    const username = String(body.handle || "").trim().replace(/^@/, "").toLowerCase();
    if (!name || name.length > 30) throw Object.assign(new Error("表示名は1〜30文字で入力してください"), { status: 400 });
    if (!/^[a-z0-9._]{3,24}$/.test(username)) throw Object.assign(new Error("ユーザーIDは英数字・ピリオド・_で3〜24文字です"), { status: 400 });
    if (database.users.some((entry) => entry.id !== userId && entry.username === username)) {
      throw Object.assign(new Error("そのユーザーIDはすでに使われています"), { status: 409 });
    }
    user.name = name;
    user.username = username;
    user.bio = String(body.bio || "").trim().slice(0, 160);
    user.image = cleanImage(body.image || "");
    user.avatar = name.slice(0, 1);
    saveDatabase();
    json(res, 200, { profile: meProfile(user) });
    emitUser(userId, { type: "profile:updated" });
    return;
  }

  if (req.method === "GET" && pathname === "/api/users/search") {
    const query = String(url.searchParams.get("q") || "").trim().replace(/^@/, "").toLowerCase();
    const results = query.length < 2 ? [] : database.users
      .filter((entry) => entry.id !== userId && (entry.username.includes(query) || entry.name.toLowerCase().includes(query)))
      .slice(0, 12)
      .map((entry) => publicUser(entry, userId));
    json(res, 200, { users: results });
    return;
  }

  if (req.method === "POST" && pathname === "/api/posts") {
    const body = await readBody(req);
    const text = String(body.text || "").trim();
    if (!text && !body.image) throw Object.assign(new Error("本文か画像を追加してください"), { status: 400 });
    if (text.length > 500) throw Object.assign(new Error("投稿は500文字以内で入力してください"), { status: 400 });
    const post = {
      id: crypto.randomUUID(), userId, text, image: cleanImage(body.image || ""),
      location: String(body.location || "").trim().slice(0, 60), createdAt: Date.now(),
      likedBy: [], savedBy: [], comments: []
    };
    database.posts.push(post);
    saveDatabase();
    json(res, 201, { id: post.id });
    emitPostRefresh();
    return;
  }

  if (segments[0] === "api" && segments[1] === "posts" && segments[2]) {
    const post = database.posts.find((entry) => entry.id === segments[2]);
    if (!post) throw Object.assign(new Error("投稿が見つかりません"), { status: 404 });
    if (req.method === "DELETE" && segments.length === 3) {
      if (post.userId !== userId) throw Object.assign(new Error("自分の投稿だけ削除できます"), { status: 403 });
      database.posts = database.posts.filter((entry) => entry.id !== post.id);
      database.notifications = database.notifications.filter((notice) => notice.postId !== post.id);
      saveDatabase();
      json(res, 200, { ok: true });
      emitPostRefresh();
      return;
    }
    if (req.method === "POST" && segments[3] === "like") {
      const index = post.likedBy.indexOf(userId);
      if (index >= 0) post.likedBy.splice(index, 1);
      else {
        post.likedBy.push(userId);
        addNotification(post.userId, userId, "like", post.id);
      }
      saveDatabase();
      json(res, 200, { liked: index < 0 });
      emitPostRefresh();
      return;
    }
    if (req.method === "POST" && segments[3] === "bookmark") {
      const index = post.savedBy.indexOf(userId);
      if (index >= 0) post.savedBy.splice(index, 1);
      else post.savedBy.push(userId);
      saveDatabase();
      json(res, 200, { saved: index < 0 });
      emitUser(userId, { type: "feed:refresh" });
      return;
    }
    if (req.method === "POST" && segments[3] === "comments") {
      const body = await readBody(req);
      const text = String(body.text || "").trim();
      if (!text || text.length > 240) throw Object.assign(new Error("コメントは1〜240文字で入力してください"), { status: 400 });
      post.comments.push({ id: crypto.randomUUID(), userId, text, createdAt: Date.now() });
      addNotification(post.userId, userId, "comment", post.id);
      saveDatabase();
      json(res, 201, { ok: true });
      emitPostRefresh();
      return;
    }
  }

  if (req.method === "POST" && segments[0] === "api" && segments[1] === "users" && segments[3] === "follow") {
    const target = database.users.find((entry) => entry.id === segments[2]);
    if (!target || target.id === userId) throw Object.assign(new Error("ユーザーが見つかりません"), { status: 404 });
    const index = user.following.indexOf(target.id);
    if (index >= 0) user.following.splice(index, 1);
    else {
      user.following.push(target.id);
      addNotification(target.id, userId, "follow");
    }
    saveDatabase();
    json(res, 200, { following: index < 0 });
    emitUser(target.id, { type: "feed:refresh" });
    emitUser(userId, { type: "feed:refresh" });
    return;
  }

  if (req.method === "GET" && pathname === "/api/conversations") {
    const conversations = database.conversations
      .filter((entry) => entry.participants.includes(userId))
      .map((entry) => conversationSummary(entry, userId))
      .filter(Boolean)
      .sort((a, b) => (b.lastMessage?.createdAt || 0) - (a.lastMessage?.createdAt || 0));
    json(res, 200, { conversations });
    return;
  }

  if (req.method === "POST" && segments[0] === "api" && segments[1] === "conversations" && segments[2] === "with") {
    const other = database.users.find((entry) => entry.username === String(segments[3] || "").toLowerCase() || entry.id === segments[3]);
    if (!other || other.id === userId) throw Object.assign(new Error("相手のユーザーが見つかりません"), { status: 404 });
    let conversation = database.conversations.find((entry) =>
      entry.participants.includes(userId) && entry.participants.includes(other.id)
    );
    if (!conversation) {
      conversation = { id: crypto.randomUUID(), participants: [userId, other.id], messages: [] };
      database.conversations.push(conversation);
      saveDatabase();
      emitUser(other.id, { type: "conversations:refresh" });
    }
    json(res, 200, { conversation: conversationSummary(conversation, userId) });
    return;
  }

  if (segments[0] === "api" && segments[1] === "conversations" && segments[2]) {
    const conversation = conversationFor(segments[2], userId);
    if (!conversation) throw Object.assign(new Error("会話が見つかりません"), { status: 404 });
    if (req.method === "GET" && segments.length === 3) {
      for (const message of conversation.messages) {
        if (message.senderId !== userId && !message.readBy.includes(userId)) message.readBy.push(userId);
      }
      saveDatabase();
      json(res, 200, { messages: conversation.messages });
      return;
    }
    if (req.method === "POST" && segments[3] === "messages") {
      const body = await readBody(req);
      const text = String(body.text || "").trim();
      if (!text || text.length > 2000) throw Object.assign(new Error("メッセージは1〜2000文字で入力してください"), { status: 400 });
      const message = {
        id: crypto.randomUUID(), conversationId: conversation.id, senderId: userId,
        text, createdAt: Date.now(), readBy: [userId]
      };
      conversation.messages.push(message);
      conversation.messages = conversation.messages.slice(-1000);
      saveDatabase();
      json(res, 201, { message });
      for (const participant of conversation.participants) {
        emitUser(participant, { type: "dm:message", message });
        emitUser(participant, { type: "conversations:refresh" });
      }
      return;
    }
  }

  json(res, 404, { error: "APIが見つかりません" });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/api/")) {
    try {
      await handleApi(req, res, url);
    } catch (error) {
      if (res.headersSent) return;
      const status = Number(error.status) || 500;
      if (status >= 500) console.error(error);
      json(res, status, { error: status >= 500 ? "サーバーエラーが発生しました" : error.message });
    }
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    res.end();
    return;
  }
  const requestPath = decodeURIComponent(url.pathname);
  if (requestPath !== "/" && requestPath !== "/index.html") {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin"
  });
  if (req.method === "HEAD") res.end();
  else fs.createReadStream(path.join(__dirname, "index.html")).pipe(res);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
server.on("upgrade", (req, socket, head) => {
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }
  if (new URL(req.url, `http://${req.headers.host}`).pathname !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }
  const user = sessionUser(req);
  if (!user) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => wss.emit("connection", client, user));
});

wss.on("connection", (socket, user) => {
  if (!socketsByUser.has(user.id)) socketsByUser.set(user.id, new Set());
  socketsByUser.get(user.id).add(socket);
  socket.send(JSON.stringify({ type: "ready" }));
  socket.on("close", () => {
    const sockets = socketsByUser.get(user.id);
    if (!sockets) return;
    sockets.delete(socket);
    if (!sockets.size) socketsByUser.delete(user.id);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`mellow is running at http://localhost:${PORT}`);
});
