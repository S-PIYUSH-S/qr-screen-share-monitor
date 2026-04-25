"use strict";

const SERVER_STORAGE_KEY = "qrScreenShareServerUrl";
const SIGNALING_SERVER_URL = resolveServerUrl();

(function initApp() {
  const page = document.body?.dataset.page;
  if (!page) {
    return;
  }

  if (page === "home") {
    initHomePage();
  } else if (page === "join") {
    initJoinPage();
  } else if (page === "admin") {
    initAdminPage();
  }
})();

function resolveServerUrl() {
  const searchParams = new URLSearchParams(window.location.search);
  const queryServerUrl = searchParams.get("server");

  if (queryServerUrl && isSafeHttpUrl(queryServerUrl)) {
    const normalized = normalizeServerUrl(queryServerUrl);
    try {
      localStorage.setItem(SERVER_STORAGE_KEY, normalized);
    } catch {
      // Ignore localStorage failures in private/incognito restrictions.
    }
    return normalized;
  }

  try {
    const stored = localStorage.getItem(SERVER_STORAGE_KEY);
    if (stored && isSafeHttpUrl(stored)) {
      return normalizeServerUrl(stored);
    }
  } catch {
    // Continue with same-origin fallback.
  }

  return window.location.origin;
}

function normalizeServerUrl(url) {
  return String(url).replace(/\/+$/, "");
}

function isSafeHttpUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function apiUrl(path) {
  return `${SIGNALING_SERVER_URL}${path}`;
}

function createSocketClient() {
  return io(SIGNALING_SERVER_URL, {
    transports: ["websocket", "polling"]
  });
}

function initHomePage() {
  const qrImage = document.getElementById("sessionQrImage");
  const joinUrlText = document.getElementById("joinUrlText");
  const refreshQrBtn = document.getElementById("refreshQrBtn");
  const copyJoinUrlBtn = document.getElementById("copyJoinUrlBtn");

  let joinUrl = "";

  async function loadQrCode() {
    joinUrlText.textContent = "Generating QR code...";

    try {
      const joinPageUrl = new URL("/join", window.location.origin);
      if (SIGNALING_SERVER_URL !== window.location.origin) {
        joinPageUrl.searchParams.set("server", SIGNALING_SERVER_URL);
      }

      const response = await fetch(
        apiUrl(`/api/qr?joinUrl=${encodeURIComponent(joinPageUrl.toString())}`)
      );
      if (!response.ok) {
        throw new Error(`Failed with status ${response.status}`);
      }

      const data = await response.json();
      joinUrl = data.joinUrl;
      qrImage.src = data.qrDataUrl;
      joinUrlText.textContent = joinUrl;
    } catch (error) {
      joinUrlText.textContent = `Unable to load QR: ${error.message}`;
    }
  }

  refreshQrBtn.addEventListener("click", loadQrCode);
  copyJoinUrlBtn.addEventListener("click", async () => {
    if (!joinUrl) {
      return;
    }

    try {
      await navigator.clipboard.writeText(joinUrl);
      copyJoinUrlBtn.textContent = "Copied";
      setTimeout(() => {
        copyJoinUrlBtn.textContent = "Copy Join URL";
      }, 1200);
    } catch (error) {
      joinUrlText.textContent = `Copy failed: ${error.message}`;
    }
  });

  loadQrCode();
}

function initJoinPage() {
  // User-side page: requests display capture only after explicit click.
  const socket = createSocketClient();

  const userIdText = document.getElementById("userIdText");
  const deviceText = document.getElementById("deviceText");
  const shareStatusText = document.getElementById("shareStatusText");
  const startShareBtn = document.getElementById("startShareBtn");
  const stopShareBtn = document.getElementById("stopShareBtn");
  const localPreviewVideo = document.getElementById("localPreviewVideo");

  const deviceInfo = detectDeviceInfo();
  const peersByAdminSocketId = new Map();

  let userId = "";
  let isSharing = false;
  let localStream = null;

  deviceText.textContent = `${deviceInfo.deviceType} | ${deviceInfo.browser}`;

  function setShareStatus(statusText) {
    shareStatusText.textContent = statusText;
  }

  function updateButtonStates() {
    startShareBtn.disabled = isSharing;
    stopShareBtn.disabled = !isSharing;
  }

  function closeAdminPeer(adminSocketId) {
    const peer = peersByAdminSocketId.get(adminSocketId);
    if (!peer) {
      return;
    }

    peer.close();
    peersByAdminSocketId.delete(adminSocketId);
  }

  function closeAllAdminPeers() {
    for (const adminSocketId of peersByAdminSocketId.keys()) {
      closeAdminPeer(adminSocketId);
    }
  }

  function createPeerForAdmin(adminSocketId) {
    if (peersByAdminSocketId.has(adminSocketId)) {
      return peersByAdminSocketId.get(adminSocketId);
    }

    const peer = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
    });

    if (localStream) {
      for (const track of localStream.getTracks()) {
        peer.addTrack(track, localStream);
      }
    }

    peer.onicecandidate = (event) => {
      if (!event.candidate) {
        return;
      }

      socket.emit("webrtc-ice-candidate", {
        to: adminSocketId,
        candidate: event.candidate
      });
    };

    peer.onconnectionstatechange = () => {
      if (["failed", "closed", "disconnected"].includes(peer.connectionState)) {
        closeAdminPeer(adminSocketId);
      }
    };

    peersByAdminSocketId.set(adminSocketId, peer);
    return peer;
  }

  async function createOfferForAdmin(adminSocketId) {
    if (!isSharing || !localStream) {
      return;
    }

    try {
      const peer = createPeerForAdmin(adminSocketId);

      if (peer.signalingState !== "stable") {
        return;
      }

      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);

      socket.emit("webrtc-offer", {
        to: adminSocketId,
        userId,
        sdp: offer
      });
    } catch (error) {
      setShareStatus(`Offer error: ${error.message}`);
    }
  }

  async function stopSharing() {
    if (!isSharing && !localStream) {
      return;
    }

    if (localStream) {
      for (const track of localStream.getTracks()) {
        track.stop();
      }
      localStream = null;
    }

    localPreviewVideo.srcObject = null;
    isSharing = false;
    updateButtonStates();
    setShareStatus("Not sharing");
    closeAllAdminPeers();
    socket.emit("announce-sharing-stopped");
  }

  startShareBtn.addEventListener("click", async () => {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setShareStatus("Screen sharing is not supported in this browser.");
      return;
    }

    try {
      // Explicit user action + browser prompt required by design.
      localStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 15, max: 30 }
        },
        audio: false
      });

      const [videoTrack] = localStream.getVideoTracks();
      if (videoTrack) {
        videoTrack.addEventListener("ended", () => {
          stopSharing();
        });
      }

      localPreviewVideo.srcObject = localStream;
      isSharing = true;
      updateButtonStates();
      setShareStatus("Sharing started");
      socket.emit("announce-sharing-started");
    } catch (error) {
      setShareStatus(`Permission not granted or failed: ${error.message}`);
    }
  });

  stopShareBtn.addEventListener("click", () => {
    stopSharing();
  });

  socket.on("connect", () => {
    setShareStatus("Connected. Preparing your session...");

    socket.emit("register-user", { deviceInfo }, (response) => {
      if (!response?.ok) {
        setShareStatus("Unable to register user.");
        return;
      }

      userId = response.userId;
      userIdText.textContent = userId;
      setShareStatus("Ready. Click Start Screen Sharing.");
    });
  });

  socket.on("disconnect", () => {
    setShareStatus("Disconnected from server.");
  });

  socket.on("admin-list", ({ adminSocketIds = [] }) => {
    for (const adminSocketId of adminSocketIds) {
      createOfferForAdmin(adminSocketId);
    }
  });

  socket.on("admin-ready", ({ adminSocketId }) => {
    createOfferForAdmin(adminSocketId);
  });

  socket.on("admin-disconnected", ({ adminSocketId }) => {
    closeAdminPeer(adminSocketId);
  });

  socket.on("webrtc-answer", async ({ from, sdp }) => {
    const peer = peersByAdminSocketId.get(from);
    if (!peer) {
      return;
    }

    try {
      await peer.setRemoteDescription(new RTCSessionDescription(sdp));
    } catch (error) {
      setShareStatus(`Answer error: ${error.message}`);
    }
  });

  socket.on("webrtc-ice-candidate", async ({ from, candidate }) => {
    try {
      const peer = peersByAdminSocketId.get(from) || createPeerForAdmin(from);
      await peer.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (error) {
      setShareStatus(`Network candidate error: ${error.message}`);
    }
  });

  window.addEventListener("beforeunload", () => {
    stopSharing();
  });

  updateButtonStates();
}

function initAdminPage() {
  // Admin-side page: receives offers and renders one stream card per user.
  const socket = createSocketClient();

  const adminConnectionText = document.getElementById("adminConnectionText");
  const adminSummaryText = document.getElementById("adminSummaryText");
  const streamsGrid = document.getElementById("streamsGrid");

  const userStateBySocketId = new Map();
  const cardBySocketId = new Map();
  const peerByUserSocketId = new Map();

  function updateSummary() {
    const allUsers = Array.from(userStateBySocketId.values());
    const onlineUsers = allUsers.filter((user) => user.connectionStatus === "Online");
    const sharingUsers = onlineUsers.filter((user) => user.isSharing);
    adminSummaryText.textContent = `Online: ${onlineUsers.length} | Sharing: ${sharingUsers.length} | Total Seen: ${allUsers.length}`;
  }

  function getDisplayStatus(user) {
    if (user.connectionStatus === "Offline") {
      return { label: "Offline", className: "status-offline" };
    }
    if (user.isSharing) {
      return { label: "Sharing", className: "status-online" };
    }
    return { label: "Online (Idle)", className: "status-idle" };
  }

  function ensureCard(userSocketId) {
    if (cardBySocketId.has(userSocketId)) {
      return cardBySocketId.get(userSocketId);
    }

    const card = document.createElement("article");
    card.className = "stream-card";

    const meta = document.createElement("div");
    meta.className = "stream-meta";

    const title = document.createElement("p");
    title.className = "stream-title";

    const details = document.createElement("p");
    details.className = "stream-details";

    const status = document.createElement("p");
    status.className = "stream-status";

    meta.append(title, details, status);

    const videoWrap = document.createElement("div");
    videoWrap.className = "stream-video-wrap";

    const video = document.createElement("video");
    video.className = "stream-video";
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
    video.hidden = true;

    const empty = document.createElement("div");
    empty.className = "stream-empty";
    empty.textContent = "Waiting for screen stream...";

    videoWrap.append(video, empty);
    card.append(meta, videoWrap);

    streamsGrid.append(card);

    const cardParts = { card, title, details, status, video, empty };
    cardBySocketId.set(userSocketId, cardParts);
    return cardParts;
  }

  function renderCard(userSocketId) {
    const user = userStateBySocketId.get(userSocketId);
    if (!user) {
      return;
    }

    const card = ensureCard(userSocketId);
    const status = getDisplayStatus(user);

    card.title.textContent = `${user.userId || "Unknown User"} | ${user.deviceType || "Unknown Device"}`;
    card.details.textContent = `${user.browser || "Unknown Browser"} | ${user.platform || "Unknown Platform"} | IP: ${user.ip || "Unknown"}`;
    card.status.textContent = status.label;
    card.status.className = `stream-status ${status.className}`;

    if (!user.isSharing || user.connectionStatus === "Offline") {
      card.video.hidden = true;
      card.empty.hidden = false;
      if (user.connectionStatus === "Offline") {
        card.empty.textContent = "User disconnected.";
      } else {
        card.empty.textContent = "Waiting for screen stream...";
      }
    }
  }

  function upsertUser(nextUser) {
    const current = userStateBySocketId.get(nextUser.socketId) || {};
    const merged = {
      socketId: nextUser.socketId,
      userId: nextUser.userId || current.userId || "Unknown User",
      deviceType: nextUser.deviceType || current.deviceType || "Unknown Device",
      browser: nextUser.browser || current.browser || "Unknown Browser",
      platform: nextUser.platform || current.platform || "Unknown Platform",
      ip: nextUser.ip || current.ip || "Unknown",
      isSharing: Boolean(nextUser.isSharing),
      connectionStatus: nextUser.connectionStatus || current.connectionStatus || "Online"
    };

    userStateBySocketId.set(merged.socketId, merged);
    renderCard(merged.socketId);
    updateSummary();
  }

  function markUserOffline(userSocketId) {
    const current = userStateBySocketId.get(userSocketId);
    if (!current) {
      return;
    }

    current.connectionStatus = "Offline";
    current.isSharing = false;
    userStateBySocketId.set(userSocketId, current);
    closeUserPeer(userSocketId);
    renderCard(userSocketId);
    updateSummary();
  }

  function closeUserPeer(userSocketId) {
    const peer = peerByUserSocketId.get(userSocketId);
    if (!peer) {
      return;
    }

    peer.close();
    peerByUserSocketId.delete(userSocketId);
  }

  function createPeerForUser(userSocketId, fallbackUserId) {
    if (peerByUserSocketId.has(userSocketId)) {
      return peerByUserSocketId.get(userSocketId);
    }

    if (!userStateBySocketId.has(userSocketId)) {
      upsertUser({
        socketId: userSocketId,
        userId: fallbackUserId || "Unknown User",
        connectionStatus: "Online",
        isSharing: true
      });
    }

    const peer = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
    });

    peer.ontrack = (event) => {
      const stream = event.streams[0];
      const card = ensureCard(userSocketId);
      card.video.srcObject = stream;
      card.video.hidden = false;
      card.empty.hidden = true;

      const user = userStateBySocketId.get(userSocketId);
      if (user) {
        user.isSharing = true;
        user.connectionStatus = "Online";
        userStateBySocketId.set(userSocketId, user);
        renderCard(userSocketId);
        updateSummary();
      }
    };

    peer.onicecandidate = (event) => {
      if (!event.candidate) {
        return;
      }
      socket.emit("webrtc-ice-candidate", {
        to: userSocketId,
        candidate: event.candidate
      });
    };

    peer.onconnectionstatechange = () => {
      if (["disconnected", "failed", "closed"].includes(peer.connectionState)) {
        const user = userStateBySocketId.get(userSocketId);
        if (user && user.connectionStatus !== "Offline") {
          user.isSharing = false;
          userStateBySocketId.set(userSocketId, user);
          renderCard(userSocketId);
          updateSummary();
        }
        closeUserPeer(userSocketId);
      }
    };

    peerByUserSocketId.set(userSocketId, peer);
    return peer;
  }

  socket.on("connect", () => {
    adminConnectionText.textContent = "Connected";
    socket.emit("register-admin");
  });

  socket.on("disconnect", () => {
    adminConnectionText.textContent = "Disconnected";
  });

  socket.on("user-list", (list = []) => {
    const liveSocketIds = new Set();

    for (const user of list) {
      liveSocketIds.add(user.socketId);
      upsertUser({
        ...user,
        connectionStatus: "Online"
      });
    }

    for (const existingSocketId of userStateBySocketId.keys()) {
      if (!liveSocketIds.has(existingSocketId)) {
        markUserOffline(existingSocketId);
      }
    }
  });

  socket.on("user-joined", (user) => {
    upsertUser(user);
  });

  socket.on("user-left", (user) => {
    markUserOffline(user.socketId);
  });

  socket.on("user-sharing-state", ({ socketId, isSharing }) => {
    const user = userStateBySocketId.get(socketId);
    if (!user) {
      return;
    }

    user.isSharing = Boolean(isSharing);
    if (!isSharing) {
      closeUserPeer(socketId);
    }
    userStateBySocketId.set(socketId, user);
    renderCard(socketId);
    updateSummary();
  });

  socket.on("webrtc-offer", async ({ from, userId, sdp }) => {
    try {
      const peer = createPeerForUser(from, userId);
      await peer.setRemoteDescription(new RTCSessionDescription(sdp));
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);

      socket.emit("webrtc-answer", {
        to: from,
        sdp: answer
      });
    } catch (error) {
      adminSummaryText.textContent = `Offer handling error: ${error.message}`;
    }
  });

  socket.on("webrtc-ice-candidate", async ({ from, candidate }) => {
    try {
      const peer = peerByUserSocketId.get(from) || createPeerForUser(from);
      await peer.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (error) {
      adminSummaryText.textContent = `Candidate error: ${error.message}`;
    }
  });
}

function detectDeviceInfo() {
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "Unknown";
  const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua);

  let browser = "Unknown";
  if (/Edg/i.test(ua)) {
    browser = "Edge";
  } else if (/Chrome/i.test(ua) && !/Edg|OPR/i.test(ua)) {
    browser = "Chrome";
  } else if (/Firefox/i.test(ua)) {
    browser = "Firefox";
  } else if (/Safari/i.test(ua) && !/Chrome|Edg|OPR/i.test(ua)) {
    browser = "Safari";
  } else if (/OPR|Opera/i.test(ua)) {
    browser = "Opera";
  }

  return {
    deviceType: isMobile ? "Mobile" : "Desktop",
    browser,
    platform,
    userAgent: ua
  };
}
