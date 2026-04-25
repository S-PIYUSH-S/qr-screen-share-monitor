const path = require("path");
const http = require("http");
const express = require("express");
const QRCode = require("qrcode");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const clientOrigin = process.env.CLIENT_ORIGIN || "*";
const io = new Server(server, {
  cors: {
    origin: clientOrigin,
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 3000;
const clientDir = path.join(__dirname, "..", "client");

// In-memory state for the current runtime session.
const users = new Map();
const admins = new Set();

function generateUserId() {
  const randomPart = Math.random().toString(36).slice(2, 6).toUpperCase();
  const timePart = Date.now().toString(36).slice(-4).toUpperCase();
  return `USR-${timePart}-${randomPart}`;
}

function normalizeIp(socket) {
  const forwarded = socket.handshake.headers["x-forwarded-for"];
  let ip = (forwarded ? forwarded.split(",")[0].trim() : socket.handshake.address) || "Unknown";

  if (ip.startsWith("::ffff:")) {
    ip = ip.replace("::ffff:", "");
  }
  if (ip === "::1") {
    ip = "127.0.0.1";
  }

  return ip;
}

function sanitizeDeviceInfo(deviceInfo = {}) {
  return {
    deviceType: typeof deviceInfo.deviceType === "string" ? deviceInfo.deviceType : "Unknown",
    browser: typeof deviceInfo.browser === "string" ? deviceInfo.browser : "Unknown",
    platform: typeof deviceInfo.platform === "string" ? deviceInfo.platform : "Unknown",
    userAgent: typeof deviceInfo.userAgent === "string" ? deviceInfo.userAgent : "Unknown"
  };
}

function isSafeJoinUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function serializeUser(userRecord) {
  return {
    socketId: userRecord.socketId,
    userId: userRecord.userId,
    deviceType: userRecord.deviceInfo.deviceType,
    browser: userRecord.deviceInfo.browser,
    platform: userRecord.deviceInfo.platform,
    ip: userRecord.ip,
    isSharing: userRecord.isSharing,
    connectionStatus: userRecord.isOnline ? "Online" : "Offline",
    connectedAt: userRecord.connectedAt
  };
}

function broadcastUserList() {
  const list = Array.from(users.values(), serializeUser);
  io.to("admins").emit("user-list", list);
}

// Enables API calls from a separately hosted frontend (Netlify, etc.).
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", clientOrigin);
  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  return next();
});

app.use(express.static(clientDir));

app.get("/", (req, res) => {
  res.sendFile(path.join(clientDir, "index.html"));
});

app.get("/join", (req, res) => {
  res.sendFile(path.join(clientDir, "join.html"));
});

app.get("/admin", (req, res) => {
  res.sendFile(path.join(clientDir, "admin.html"));
});

app.get("/health", (req, res) => {
  res.json({ status: "ok", uptime: process.uptime() });
});

app.get("/api/qr", async (req, res) => {
  try {
    const baseUrl = `${req.protocol}://${req.get("host")}`;
    const requestedJoinUrl =
      typeof req.query.joinUrl === "string" ? req.query.joinUrl.trim() : "";
    const joinUrl = isSafeJoinUrl(requestedJoinUrl)
      ? requestedJoinUrl
      : `${baseUrl}/join`;
    const qrDataUrl = await QRCode.toDataURL(joinUrl, {
      width: 320,
      margin: 1
    });

    res.json({ joinUrl, qrDataUrl });
  } catch (error) {
    res.status(500).json({
      message: "Failed to generate QR code.",
      error: error.message
    });
  }
});

io.on("connection", (socket) => {
  socket.on("register-admin", () => {
    socket.data.role = "admin";
    admins.add(socket.id);
    socket.join("admins");

    socket.emit("user-list", Array.from(users.values(), serializeUser));

    // If users are already sharing, ask them to initiate WebRTC offers to this admin.
    for (const [userSocketId, userRecord] of users.entries()) {
      if (userRecord.isSharing) {
        io.to(userSocketId).emit("admin-ready", { adminSocketId: socket.id });
      }
    }
  });

  socket.on("register-user", (payload = {}, ack) => {
    const userRecord = {
      socketId: socket.id,
      userId: generateUserId(),
      deviceInfo: sanitizeDeviceInfo(payload.deviceInfo),
      ip: normalizeIp(socket),
      isOnline: true,
      isSharing: false,
      connectedAt: new Date().toISOString()
    };

    socket.data.role = "user";
    socket.data.userId = userRecord.userId;
    socket.join("users");

    users.set(socket.id, userRecord);
    io.to("admins").emit("user-joined", serializeUser(userRecord));
    broadcastUserList();

    if (typeof ack === "function") {
      ack({
        ok: true,
        userId: userRecord.userId,
        ip: userRecord.ip
      });
    }
  });

  socket.on("announce-sharing-started", () => {
    const userRecord = users.get(socket.id);
    if (!userRecord) {
      return;
    }

    userRecord.isSharing = true;
    io.to("admins").emit("user-sharing-state", {
      socketId: userRecord.socketId,
      userId: userRecord.userId,
      isSharing: true
    });
    broadcastUserList();

    socket.emit("admin-list", {
      adminSocketIds: Array.from(admins)
    });
  });

  socket.on("announce-sharing-stopped", () => {
    const userRecord = users.get(socket.id);
    if (!userRecord) {
      return;
    }

    userRecord.isSharing = false;
    io.to("admins").emit("user-sharing-state", {
      socketId: userRecord.socketId,
      userId: userRecord.userId,
      isSharing: false
    });
    broadcastUserList();
  });

  socket.on("webrtc-offer", (payload = {}) => {
    if (typeof payload.to !== "string" || !payload.sdp) {
      return;
    }

    io.to(payload.to).emit("webrtc-offer", {
      from: socket.id,
      userId: payload.userId || socket.data.userId || "Unknown",
      sdp: payload.sdp
    });
  });

  socket.on("webrtc-answer", (payload = {}) => {
    if (typeof payload.to !== "string" || !payload.sdp) {
      return;
    }

    io.to(payload.to).emit("webrtc-answer", {
      from: socket.id,
      sdp: payload.sdp
    });
  });

  socket.on("webrtc-ice-candidate", (payload = {}) => {
    if (typeof payload.to !== "string" || !payload.candidate) {
      return;
    }

    io.to(payload.to).emit("webrtc-ice-candidate", {
      from: socket.id,
      candidate: payload.candidate
    });
  });

  socket.on("disconnect", () => {
    if (admins.delete(socket.id)) {
      io.to("users").emit("admin-disconnected", { adminSocketId: socket.id });
      return;
    }

    const userRecord = users.get(socket.id);
    if (!userRecord) {
      return;
    }

    userRecord.isOnline = false;
    userRecord.isSharing = false;
    users.delete(socket.id);

    io.to("admins").emit("user-left", serializeUser(userRecord));
    broadcastUserList();
  });
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`Server is running on http://localhost:${PORT}`);
});
