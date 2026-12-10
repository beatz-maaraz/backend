const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const { WebSocketServer } = require('ws');
const net = require('net');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;
let serverStartTime = Date.now();
let isRestarting = false;

// ---------------------------------------------------------------------------
// Express middleware & static files
// ---------------------------------------------------------------------------
app.use(cors({ origin: '*', methods: ['GET', 'POST'] }));
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function getLocalIp() {
  try {
    const interfaces = os.networkInterfaces();
    for (const devName of Object.keys(interfaces)) {
      for (const iface of interfaces[devName]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          return iface.address;
        }
      }
    }
  } catch (_) {}
  return '127.0.0.1';
}

function formatFullIp(ip) {
  if (!ip) return '127.0.0.1';
  let clean = String(ip).trim();
  if (clean.startsWith('::ffff:')) {
    clean = clean.replace('::ffff:', '');
  }
  if (clean === '::1' || clean === '127.0.0.1') {
    return '127.0.0.1 (Localhost)';
  }
  return clean;
}

// HTTP REST command endpoint for mobile (fallback when WebSockets are blocked)
app.post('/api/command', (req, res) => {
  const { pcId, roomId, event, data, action } = req.body || {};
  let targetId = pcId || roomId;
  const activePcIds = Object.keys(registeredPcs);
  if (!targetId && activePcIds.length === 1) {
    targetId = activePcIds[0];
  }
  if (!targetId || !registeredPcs[targetId]) {
    return res.status(404).json({
      status: 'error',
      message: `Target PC/Room not found: ${targetId || 'none'}`,
      availableRooms: activePcIds
    });
  }

  const eventName = event || 'control-event';
  const payload = data || { action };
  try {
    registeredPcs[targetId].socket.emit(eventName, payload);
    res.json({ status: 'ok', deliveredTo: targetId });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/health', (req, res) => {
  const pcList = Object.keys(registeredPcs).map(id => ({
    id,
    roomId: id,
    name: registeredPcs[id].pcName || id,
    type: registeredPcs[id].deviceType || 'laptop',
    role: 'pc',
    ip: registeredPcs[id].ip,
    connectedAt: registeredPcs[id].connectedAt,
    pairedMobilesCount: Object.values(mobilePcMap).filter(pid => pid === id).length,
  }));

  const mobileList = Object.keys(connectedMobiles).map(id => {
    const pairedId = connectedMobiles[id].pairedPcId || mobilePcMap[id] || null;
    const pairedPc = pairedId && registeredPcs[pairedId];
    const devName = connectedMobiles[id].deviceName || 'Mobile Device';
    return {
      id,
      name: devName,
      mobileName: devName,
      type: connectedMobiles[id].deviceType || 'mobile',
      role: 'mobile',
      roomId: pairedId,
      pairedWith: pairedId,
      pairedPcName: pairedPc ? (pairedPc.pcName || pairedId) : (pairedId ? `Room #${pairedId}` : null),
      ip: connectedMobiles[id].ip,
      connectedAt: connectedMobiles[id].connectedAt,
    };
  });

  res.json({
    status: 'ok',
    uptimeSeconds: Math.floor((Date.now() - serverStartTime) / 1000),
    timestamp: new Date().toISOString(),
    registeredPcs: pcList.length,
    connectedMobiles: mobileList.length,
    totalDevices: pcList.length + mobileList.length,
    port: PORT,
    serverIp: getLocalIp(),
    devices: [...pcList, ...mobileList],
    logs: connectionLogs.slice(-25),
  });
});

app.get('/api/devices', (req, res) => {
  const pcList = Object.keys(registeredPcs).map(id => ({
    id,
    roomId: id,
    name: registeredPcs[id].pcName || id,
    type: registeredPcs[id].deviceType || 'laptop',
    role: 'pc',
    ip: registeredPcs[id].ip,
    connectedAt: registeredPcs[id].connectedAt,
    pairedMobilesCount: Object.values(mobilePcMap).filter(pid => pid === id).length,
  }));

  const mobileList = Object.keys(connectedMobiles).map(id => {
    const pairedId = connectedMobiles[id].pairedPcId || mobilePcMap[id] || null;
    const pairedPc = pairedId && registeredPcs[pairedId];
    const devName = connectedMobiles[id].deviceName || 'Mobile Device';
    return {
      id,
      name: devName,
      mobileName: devName,
      type: connectedMobiles[id].deviceType || 'mobile',
      role: 'mobile',
      roomId: pairedId,
      pairedWith: pairedId,
      pairedPcName: pairedPc ? (pairedPc.pcName || pairedId) : (pairedId ? `Room #${pairedId}` : null),
      ip: connectedMobiles[id].ip,
      connectedAt: connectedMobiles[id].connectedAt,
    };
  });

  res.json({
    status: 'ok',
    serverIp: getLocalIp(),
    port: PORT,
    total: pcList.length + mobileList.length,
    devices: [...pcList, ...mobileList],
    logs: connectionLogs.slice(-25),
  });
});

// Endpoint to list online PCs for mobile auto-discovery
app.get('/pcs', (req, res) => {
  const pcs = Object.keys(registeredPcs).map(id => ({
    id,
    roomId: id,
    pcName: registeredPcs[id].pcName || id,
    version: registeredPcs[id].version || '2.0',
    connectedAt: registeredPcs[id].connectedAt || new Date().toISOString(),
    hasWallpaper: Boolean(roomWallpaperCache[id] && roomWallpaperCache[id].wallpaper),
    hasState: Boolean(roomStateCache[id]),
  }));
  res.json({ status: 'ok', pcs, count: pcs.length });
});

app.get('/pcs/:id/wallpaper', (req, res) => {
  const pcId = req.params.id;
  const cached = roomWallpaperCache[pcId];
  if (!cached || !cached.wallpaper) {
    return res.status(404).json({
      status: 'error',
      message: `No cached wallpaper found for PC: ${pcId}`,
    });
  }
  res.json({
    status: 'ok',
    pcId,
    roomId: pcId,
    wallpaper: cached.wallpaper,
    updatedAt: cached.updatedAt,
  });
});

app.get('/api/pcs', (req, res) => {
  res.redirect('/pcs');
});

// PC release manifest consumed by Electron companion auto-update checker
app.get('/api/release-manifest.json', (req, res) => {
  const version = process.env.PC_RELEASE_VERSION || '3.3.1';
  const notes = process.env.PC_RELEASE_NOTES || 'BeatzConnect v3.3.1: Task Manager 32x32 icons, delta icon sync, wallpaper sync, laptop battery telemetry, and DND/power control.';
  res.json({
    status: 'ok',
    version,
    tag_name: `v${version}`,
    productName: 'BeatzConnect',
    releaseNotes: notes,
    downloadUrl:
      process.env.PC_RELEASE_URL ||
      `https://github.com/beatz-maaraz/beatzconnection-p/releases/download/v${version}/BeatzConnect%20Setup%20${version}.exe`,
    publishedAt: process.env.PC_RELEASE_PUBLISHED_AT || '2026-12-08T00:00:00.000Z',
  });
});

// Reset server state without killing the process
app.post('/api/reset', (req, res) => {
  console.log('[!] Server state reset requested');
  try {
    io.disconnectSockets(true);
  } catch (_) {}

  for (const key of Object.keys(registeredPcs)) delete registeredPcs[key];
  for (const key of Object.keys(mobilePcMap)) delete mobilePcMap[key];
  for (const key of Object.keys(connectedMobiles)) delete connectedMobiles[key];
  for (const key of Object.keys(roomWallpaperCache)) delete roomWallpaperCache[key];
  for (const key of Object.keys(roomStateCache)) delete roomStateCache[key];
  for (const key of Object.keys(roomSubscribers)) delete roomSubscribers[key];

  serverStartTime = Date.now();

  res.json({
    status: 'ok',
    message: 'Server state and connected devices reset successfully',
    timestamp: new Date().toISOString()
  });
});

// Full server process restart
app.post('/api/restart', (req, res) => {
  if (isRestarting) {
    return res.status(429).json({ status: 'error', message: 'Server is already restarting' });
  }
  isRestarting = true;
  console.log('[!] Server process restart requested');

  res.json({
    status: 'ok',
    message: 'Server is restarting now. Reconnecting shortly...'
  });

  // Disconnect sockets and gracefully trigger restart
  setTimeout(() => {
    try {
      io.disconnectSockets(true);
    } catch (_) {}

    server.close(() => {
      console.log('[*] Closed HTTP server. Spawning new process...');
      const child = spawn(process.execPath, process.argv.slice(1), {
        cwd: process.cwd(),
        detached: true,
        stdio: 'ignore',
        env: process.env,
      });
      child.unref();
      process.exit(0);
    });

    // Fallback exit after 1.5s if keepalive sockets delay server.close()
    setTimeout(() => {
      const child = spawn(process.execPath, process.argv.slice(1), {
        cwd: process.cwd(),
        detached: true,
        stdio: 'ignore',
        env: process.env,
      });
      child.unref();
      process.exit(0);
    }, 1500);
  }, 300);
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---------------------------------------------------------------------------
// PC registration map:  pcId -> { socket, tcpHost, tcpPort }
//
// PRIMARY PATH:  Flutter mobile <--WebSocket--> C++ PC server (port 8080 direct)
//
// This Node.js server acts as an OPTIONAL RELAY for remote / internet
// connections where the mobile device and PC are NOT on the same LAN.
//
// How it works:
//   1. The C++ PC app (or a small companion script) connects to this server
//      and emits  `pc-register`  with  { pcId, tcpHost, tcpPort }
//   2. The Flutter mobile app connects and emits  `mobile-connect`  with
//      { pcId }  to be paired with that PC.
//   3. Commands from mobile are forwarded to the PC socket, and responses
//      are forwarded back.
//
// For LAN use:  Just connect Flutter directly to  ws://<PC_IP>:8080
// ---------------------------------------------------------------------------

/** @type {{ [pcId: string]: { socket: import('socket.io').Socket, pcName: string, deviceType: string, version: string, ip: string, connectedAt: string, secretKey?: string } }} */
const registeredPcs = {};

/** @type {{ [mobileSocketId: string]: string }} */  // mobileId -> pcId
const mobilePcMap = {};

/** @type {{ [mobileSocketId: string]: { socket: import('socket.io').Socket, deviceName: string, deviceType: string, pairedPcId: string, ip: string, connectedAt: string, secretKey?: string } }} */
const connectedMobiles = {};

/** @type {{ [pcId: string]: { wallpaper: string, updatedAt: string } }} */
const roomWallpaperCache = {};

/** @type {{ [pcId: string]: { pcState?: any, volume?: number, muted?: boolean, mediaTitle?: string, isPlaying?: boolean, updatedAt: string, [key: string]: any } }} */
const roomStateCache = {};

/** @type {{ [pcId: string]: { [topic: string]: Set<string> } }} */
const roomSubscribers = {};

function parsePayload(rawData) {
  if (typeof rawData === 'string') {
    try { return JSON.parse(rawData); } catch (_) { return rawData; }
  }
  return rawData;
}

function getRoomSecret(pcId) {
  return (registeredPcs[pcId] && registeredPcs[pcId].secretKey) || process.env.RELAY_SECRET_KEY || null;
}

function addSubscriber(pcId, topic, mobileId) {
  if (!pcId || !topic || !mobileId) return;
  if (!roomSubscribers[pcId]) roomSubscribers[pcId] = {};
  if (!roomSubscribers[pcId][topic]) roomSubscribers[pcId][topic] = new Set();
  const prevSize = roomSubscribers[pcId][topic].size;
  roomSubscribers[pcId][topic].add(mobileId);
  if (prevSize === 0 && registeredPcs[pcId]) {
    try {
      registeredPcs[pcId].socket.emit('subscription-update', {
        roomId: pcId,
        topic,
        active: true,
        subscriberCount: roomSubscribers[pcId][topic].size,
      });
    } catch (_) {}
  }
}

function removeSubscriber(pcId, topic, mobileId) {
  if (!pcId || !roomSubscribers[pcId] || !roomSubscribers[pcId][topic]) return;
  const set = roomSubscribers[pcId][topic];
  if (!set.has(mobileId)) return;
  set.delete(mobileId);
  if (set.size === 0 && registeredPcs[pcId]) {
    try {
      registeredPcs[pcId].socket.emit('subscription-update', {
        roomId: pcId,
        topic,
        active: false,
        subscriberCount: 0,
      });
    } catch (_) {}
  }
}

function removeAllSubscriptionsForMobile(mobileId) {
  for (const [pcId, topics] of Object.entries(roomSubscribers)) {
    for (const topic of Object.keys(topics)) {
      removeSubscriber(pcId, topic, mobileId);
    }
  }
}

const connectionLogs = [];

function logEvent(type, message, details = {}) {
  const entry = {
    time: new Date().toLocaleTimeString(),
    type, // 'connect' | 'disconnect' | 'relay' | 'error' | 'pair'
    message,
    details,
    timestamp: Date.now(),
  };
  connectionLogs.push(entry);
  if (connectionLogs.length > 50) connectionLogs.shift();
  console.log(`[${type.toUpperCase().padEnd(5)}] ${message}`);
}

// ---------------------------------------------------------------------------
// Socket.io
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  transports: ['websocket', 'polling'],
  pingTimeout: 60000,
  pingInterval: 25000,
  connectTimeout: 45000,
  allowEIO3: true,
  maxHttpBufferSize: 1e7,
});

io.on('connection', (socket) => {
  const clientIp = formatFullIp(socket.handshake.address);
  logEvent('connect', `Socket connected: ${socket.id} (IP: ${clientIp})`, { id: socket.id, ip: clientIp });

  // Detect pre-configured mobile or PC clients via query string / handshake auth
  const query = socket.handshake.query || {};
  const auth = socket.handshake.auth || {};
  const handshakeSecret = auth.secretKey || query.secretKey || null;
  socket.data.secretKey = handshakeSecret;

  if (query.role === 'mobile' || query.mobileName || query.deviceName) {
    const devName = String(query.mobileName || query.deviceName || query.name || query.model || `Mobile (${socket.id.slice(0, 5)})`);
    const devType = String(query.deviceType || 'mobile').toLowerCase();
    const roomId = query.roomId || query.pcId || null;
    const qBattery = query.batteryPercentage ?? query.battery;
    const parsedBattery = qBattery !== undefined ? Number(qBattery) : undefined;
    const parsedCharging = query.isCharging !== undefined ? (query.isCharging === true || query.isCharging === 'true') : undefined;
    connectedMobiles[socket.id] = {
      socket,
      deviceName: devName,
      deviceType: devType,
      pairedPcId: roomId,
      ip: clientIp,
      connectedAt: new Date().toISOString(),
      secretKey: handshakeSecret,
      ...(Number.isFinite(parsedBattery) ? { batteryPercentage: parsedBattery } : {}),
      ...(parsedCharging !== undefined ? { isCharging: parsedCharging } : {}),
    };
    socket.data.role = 'mobile';
    socket.data.deviceName = devName;
    if (roomId) mobilePcMap[socket.id] = roomId;
  } else if (query.role === 'pc' || query.pcId) {
    setTimeout(() => {
      handlePcRegister({
        pcId: query.pcId,
        pcName: query.pcName || query.name,
        deviceType: query.deviceType || query.type || 'laptop',
        version: query.version || '2.0',
        secretKey: handshakeSecret,
      });
    }, 50);
  }

  // ---- PC registers itself as available for relay ----
  const handlePcRegister = (rawData) => {
    const data = parsePayload(rawData);
    const pcId = (data && (data.pcId || data.roomId)) ? String(data.pcId || data.roomId) : socket.id;
    const pcName = (data && (data.pcName || data.name || data.deviceName)) 
      ? String(data.pcName || data.name || data.deviceName) 
      : (pcId.startsWith('pc-') ? pcId : `PC (${pcId.slice(0, 6)})`);
    const deviceType = (data && (data.deviceType || data.type)) 
      ? String(data.deviceType || data.type).toLowerCase() 
      : 'laptop';
    const version = (data && data.version) ? String(data.version) : '2.0';
    const secretKey = (data && data.secretKey) ? String(data.secretKey) : (socket.data.secretKey || null);
    
    registeredPcs[pcId] = {
      socket,
      pcName,
      deviceType,
      version,
      ip: clientIp,
      connectedAt: new Date().toISOString(),
      secretKey,
    };
    socket.data.role = 'pc';
    socket.data.pcId = pcId;

    socket.emit('pc-registered', { pcId, roomId: pcId });
    logEvent('pair', `PC registered: ID=${pcId} Name="${pcName}" Type="${deviceType}"`, { pcId, pcName });
    broadcastWsStatus('pc_online', { pcId, pcName, deviceType, registeredPcs: Object.keys(registeredPcs) });

    // Auto-pair / re-acknowledge any mobile already waiting in this roomId
    for (const [mobileSocketId, mobInfo] of Object.entries(connectedMobiles)) {
      const mobTarget = mobInfo.pairedPcId;
      const isMatch = !mobTarget || 
                      mobTarget.toLowerCase().replace(/[-_ ]/g, '') === pcId.toLowerCase().replace(/[-_ ]/g, '') ||
                      Object.keys(registeredPcs).length === 1;

      if (isMatch) {
        const roomSecret = getRoomSecret(pcId);
        if (roomSecret && mobInfo.secretKey !== roomSecret) {
          mobInfo.socket.emit('error', { message: 'Invalid secretKey for room', code: 'AUTH_FAILED' });
          continue;
        }
        mobInfo.pairedPcId = pcId;
        mobilePcMap[mobileSocketId] = pcId;
        mobInfo.socket.emit('pc-reconnected', { pcId, roomId: pcId });
        mobInfo.socket.emit('mobile-connected', { pcId, roomId: pcId });
        socket.emit('mobile_joined', {
          mobileId: mobileSocketId,
          mobileName: mobInfo.deviceName,
          deviceName: mobInfo.deviceName,
          deviceType: mobInfo.deviceType,
          roomId: pcId,
          ...(mobInfo.batteryPercentage !== undefined ? { batteryPercentage: mobInfo.batteryPercentage } : {}),
          ...(mobInfo.isCharging !== undefined ? { isCharging: mobInfo.isCharging } : {}),
          ...(mobInfo.phoneWallpaper ? { phoneWallpaper: mobInfo.phoneWallpaper } : {}),
        });
        if (roomStateCache[pcId]) {
          mobInfo.socket.emit('pc-state', roomStateCache[pcId]);
        }
        if (roomWallpaperCache[pcId] && roomWallpaperCache[pcId].wallpaper) {
          mobInfo.socket.emit('command_result', {
            type: 'WALLPAPER',
            pcId,
            roomId: pcId,
            wallpaper: roomWallpaperCache[pcId].wallpaper,
            cached: true,
          });
        }
        logEvent('pair', `Auto-paired/reconnected mobile "${mobInfo.deviceName}" with PC "${pcId}"`, { pcId, mobileId: mobileSocketId });
      }
    }
  };

  socket.on('pc-register', handlePcRegister);

  // ---- Mobile connects and selects a PC / Room to relay through ----
  const handleMobileConnect = (rawData) => {
    const data = parsePayload(rawData);

    const activePcIds = Object.keys(registeredPcs);
    let requestedId = (data && (data.pcId || data.roomId)) ? String(data.pcId || data.roomId) : null;
    
    // Auto-detect PC if there is at least 1 PC registered and mobile didn't provide pcId or asked for auto/default
    if ((!requestedId || requestedId.toLowerCase() === 'default' || requestedId.toLowerCase() === 'auto' || requestedId === '') && activePcIds.length >= 1) {
      requestedId = activePcIds[0];
    }

    let targetPcId = requestedId;

    // If requestedId not exact match, try normalized match (ignore case, hyphens, underscores, spaces)
    if (targetPcId && !registeredPcs[targetPcId]) {
      const normTarget = targetPcId.toLowerCase().replace(/[-_ ]/g, '');
      const match = activePcIds.find(k => k.toLowerCase().replace(/[-_ ]/g, '') === normTarget);
      if (match) targetPcId = match;
    }

    // Fallback: If still not matched but exactly 1 PC is online, route to it
    if ((!targetPcId || !registeredPcs[targetPcId]) && activePcIds.length === 1) {
      targetPcId = activePcIds[0];
    }

    if (!targetPcId || !registeredPcs[targetPcId]) {
      socket.emit('error', {
        message: `PC / Room not found: ${requestedId || 'none'}`,
        availableRooms: activePcIds
      });
      return;
    }

    // Validate lightweight secretKey / pairing token if configured for the room
    const providedSecret = (data && data.secretKey) ? String(data.secretKey) : (socket.data.secretKey || null);
    const roomSecret = getRoomSecret(targetPcId);
    if (roomSecret && providedSecret !== roomSecret) {
      socket.emit('error', {
        message: 'Invalid secretKey for room',
        code: 'AUTH_FAILED',
        roomId: targetPcId,
      });
      logEvent('error', `Auth failed for mobile ${socket.id} on room ${targetPcId}`, { mobileId: socket.id, roomId: targetPcId });
      return;
    }

    const deviceName = (data && (data.mobileName || data.deviceName || data.name || data.model))
      ? String(data.mobileName || data.deviceName || data.name || data.model)
      : (socket.data.deviceName || `Mobile (${socket.id.slice(0, 5)})`);
    const deviceType = (data && (data.deviceType || data.type))
      ? String(data.deviceType || data.type).toLowerCase()
      : 'mobile';

    const existingMob = connectedMobiles[socket.id] || {};
    const rawBat = data && (data.batteryPercentage ?? data.battery);
    const batteryPercentage = rawBat !== undefined && rawBat !== null && Number.isFinite(Number(rawBat))
      ? Number(rawBat)
      : existingMob.batteryPercentage;
    const isCharging = (data && typeof data.isCharging === 'boolean')
      ? data.isCharging
      : existingMob.isCharging;
    const rawWallpaper = data && (data.phoneWallpaper || data.wallpaper);
    const phoneWallpaper = (typeof rawWallpaper === 'string' && rawWallpaper.length > 0)
      ? rawWallpaper
      : existingMob.phoneWallpaper;

    mobilePcMap[socket.id] = targetPcId;
    connectedMobiles[socket.id] = {
      socket,
      deviceName,
      deviceType,
      pairedPcId: targetPcId,
      ip: clientIp,
      connectedAt: existingMob.connectedAt || new Date().toISOString(),
      secretKey: providedSecret,
      ...(batteryPercentage !== undefined ? { batteryPercentage } : {}),
      ...(isCharging !== undefined ? { isCharging } : {}),
      ...(phoneWallpaper ? { phoneWallpaper } : {}),
    };

    socket.data.role = 'mobile';
    socket.data.pairedPcId = targetPcId;
    socket.data.deviceName = deviceName;

    socket.emit('mobile-connected', { pcId: targetPcId, roomId: targetPcId });
    
    // Notify PC that a mobile client joined
    try {
      registeredPcs[targetPcId].socket.emit('mobile_joined', { 
        mobileId: socket.id,
        mobileName: deviceName,
        deviceName,
        deviceType,
        roomId: targetPcId,
        ...(batteryPercentage !== undefined ? { batteryPercentage } : {}),
        ...(isCharging !== undefined ? { isCharging } : {}),
        ...(phoneWallpaper ? { phoneWallpaper } : {}),
      });
    } catch (_) {}

    // Immediately push cached system/media state and wallpaper to the joining mobile
    if (roomStateCache[targetPcId]) {
      socket.emit('pc-state', roomStateCache[targetPcId]);
    }
    if (roomWallpaperCache[targetPcId] && roomWallpaperCache[targetPcId].wallpaper) {
      socket.emit('command_result', {
        type: 'WALLPAPER',
        pcId: targetPcId,
        roomId: targetPcId,
        wallpaper: roomWallpaperCache[targetPcId].wallpaper,
        cached: true,
      });
    }

    logEvent('pair', `Mobile "${deviceName}" (${socket.id}) paired with Room "${targetPcId}"`, { mobileId: socket.id, roomId: targetPcId });
    broadcastWsStatus('mobile_online', { mobileId: socket.id, deviceName, roomId: targetPcId });
  };

  socket.on('mobile-connect', handleMobileConnect);

  // Allow setting or updating device name dynamically
  socket.on('set_device_name', (data) => {
    if (data && (data.name || data.deviceName || data.mobileName)) {
      const newName = String(data.name || data.deviceName || data.mobileName);
      if (socket.data.role === 'pc' && socket.data.pcId && registeredPcs[socket.data.pcId]) {
        registeredPcs[socket.data.pcId].pcName = newName;
      } else if (connectedMobiles[socket.id]) {
        connectedMobiles[socket.id].deviceName = newName;
      }
    }
  });

  // ---- Subscription-Aware Routing (e.g. Task Manager APP_LIST) ----
  socket.on('mobile-subscribe', (rawData) => {
    const data = parsePayload(rawData);
    const topic = (data && (data.topic || data.type)) ? String(data.topic || data.type) : 'APP_LIST';
    const pcId = (data && (data.roomId || data.pcId)) ? String(data.roomId || data.pcId) : mobilePcMap[socket.id];
    if (pcId) addSubscriber(pcId, topic, socket.id);
  });

  socket.on('mobile-unsubscribe', (rawData) => {
    const data = parsePayload(rawData);
    const topic = (data && (data.topic || data.type)) ? String(data.topic || data.type) : 'APP_LIST';
    const pcId = (data && (data.roomId || data.pcId)) ? String(data.roomId || data.pcId) : mobilePcMap[socket.id];
    if (pcId) removeSubscriber(pcId, topic, socket.id);
  });

  // ---- Canonical Relay: mobile -> PC (`command`, `control-event`, telemetry, wallpaper) ----
  const updateMobileCacheFromPayload = (mobileId, payload) => {
    if (!payload || typeof payload !== 'object' || !connectedMobiles[mobileId]) return;
    const mob = connectedMobiles[mobileId];
    if (payload.deviceName || payload.mobileName || payload.model) {
      mob.deviceName = String(payload.deviceName || payload.mobileName || payload.model);
    }
    const rawBat = payload.batteryPercentage ?? payload.battery ?? payload.batteryLevel;
    if (rawBat !== undefined && rawBat !== null && Number.isFinite(Number(rawBat))) {
      mob.batteryPercentage = Number(rawBat);
    }
    if (typeof payload.isCharging === 'boolean') {
      mob.isCharging = payload.isCharging;
    }
    const wp = payload.phoneWallpaper || payload.wallpaper;
    if (typeof wp === 'string' && wp.length > 0) {
      mob.phoneWallpaper = wp;
    }
  };

  const relayToPc = (eventName, rawData) => {
    const data = parsePayload(rawData);
    updateMobileCacheFromPayload(socket.id, data);
    const pcId = (data && typeof data === 'object' && (data.roomId || data.pcId))
      ? String(data.roomId || data.pcId)
      : mobilePcMap[socket.id];
    if (!pcId || !registeredPcs[pcId]) return;
    try {
      registeredPcs[pcId].socket.emit(eventName, data);
    } catch (err) {
      console.error(`[ERR] Relay error for ${eventName}:`, err.message);
    }
  };

  socket.on('command',         (d) => relayToPc('command',         d));
  socket.on('control-event',   (d) => relayToPc('control-event',   d));
  socket.on('device_info',     (d) => relayToPc('device_info',     d));
  socket.on('device-info',     (d) => relayToPc('device-info',     d));
  socket.on('telemetry',       (d) => relayToPc('telemetry',       d));
  socket.on('battery',         (d) => relayToPc('battery',         d));
  socket.on('phone_wallpaper', (d) => relayToPc('phone_wallpaper', d));
  socket.on('phone-wallpaper', (d) => relayToPc('phone-wallpaper', d));
  socket.on('wallpaper',       (d) => relayToPc('wallpaper',       d));
  socket.on('trackpad-move',   (d) => relayToPc('trackpad-move',   d));
  socket.on('mouse-click',     (d) => relayToPc('mouse-click',     d));
  socket.on('mouse-scroll',    (d) => relayToPc('mouse-scroll',    d));
  socket.on('volume-change',   (d) => relayToPc('volume-change',   d));
  socket.on('MOUSE_MOVE',      (d) => relayToPc('trackpad-move',   d));
  socket.on('MOUSE_CLICK',     (d) => relayToPc('mouse-click',     d));
  socket.on('MOUSE_SCROLL',    (d) => relayToPc('mouse-scroll',    d));

  // ---- Canonical Relay: PC -> mobile (`pc-state`, `command_result`) ----
  socket.on('pc-state', (rawData) => {
    const data = parsePayload(rawData);
    const pcId = socket.data.pcId;
    if (!pcId) return;

    if (data && typeof data === 'object') {
      // Cache latest system & media state snapshot
      roomStateCache[pcId] = {
        ...(roomStateCache[pcId] || {}),
        ...data,
        pcId,
        roomId: pcId,
        updatedAt: new Date().toISOString(),
      };
      // Cache wallpaper if included in pc-state
      const wp = data.wallpaper || data.wallpaperBase64;
      if (typeof wp === 'string' && wp.length > 0) {
        roomWallpaperCache[pcId] = { wallpaper: wp, updatedAt: new Date().toISOString() };
      }
    }

    for (const [mobileId, pid] of Object.entries(mobilePcMap)) {
      if (pid === pcId) {
        io.to(mobileId).emit('pc-state', data);
      }
    }
  });

  socket.on('command_result', (rawData) => {
    const data = parsePayload(rawData);
    const pcId = socket.data.pcId;
    if (!pcId) return;

    // Cache wallpaper if received via command_result
    if (data && typeof data === 'object' && data.type === 'WALLPAPER') {
      const wp = data.wallpaper || data.data || data.image || data.base64;
      if (typeof wp === 'string' && wp.length > 0) {
        roomWallpaperCache[pcId] = { wallpaper: wp, updatedAt: new Date().toISOString() };
      }
    }

    // Subscription-aware routing for APP_LIST frames:
    // If any mobile in this room is explicitly subscribed, route only to subscribers;
    // otherwise fall back to all paired mobiles so one-off APP_LIST requests still work.
    if (data && typeof data === 'object' && data.type === 'APP_LIST') {
      const subs = roomSubscribers[pcId] && roomSubscribers[pcId].APP_LIST;
      if (subs && subs.size > 0) {
        for (const mobileId of subs) {
          if (mobilePcMap[mobileId] === pcId) {
            io.to(mobileId).emit('command_result', data);
          }
        }
        return;
      }
    }

    for (const [mobileId, pid] of Object.entries(mobilePcMap)) {
      if (pid === pcId) {
        io.to(mobileId).emit('command_result', data);
      }
    }
  });

  // Keepalive ping / pong
  socket.on('ping', (data) => {
    socket.emit('pong', { time: Date.now() });
  });

  // ---- Disconnection ----
  socket.on('disconnect', (reason) => {
    const role = socket.data.role || 'unknown';
    console.log(`[-] Disconnected: ID=${socket.id} role=${role} (${reason})`);

    if (role === 'pc') {
      const pcId = socket.data.pcId;
      if (pcId) {
        // Notify any paired mobiles that the PC disconnected
        for (const [mobileId, pid] of Object.entries(mobilePcMap)) {
          if (pid === pcId) {
            io.to(mobileId).emit('pc_disconnected', { pcId });
          }
        }
        delete registeredPcs[pcId];
        console.log(`[PC ] Unregistered: ${pcId}`);
        broadcastWsStatus('pc_offline', { pcId, registeredPcs: Object.keys(registeredPcs) });
      }
    } else if (role === 'mobile') {
      removeAllSubscriptionsForMobile(socket.id);
      const pcId = mobilePcMap[socket.id];
      if (pcId && registeredPcs[pcId]) {
        try {
          registeredPcs[pcId].socket.emit('mobile_left', { mobileId: socket.id });
        } catch (_) {}
      }
      delete mobilePcMap[socket.id];
      delete connectedMobiles[socket.id];
      broadcastWsStatus('mobile_offline', { mobileId: socket.id, roomId: pcId || null });
    }
  });
});

// ---------------------------------------------------------------------------
// Raw WebSocket Server (/ws) using `ws`
// Maintains persistent connections, routes messages to specific client IDs,
// and broadcasts status updates.
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true });
/** @type {Map<string, import('ws').WebSocket>} */
const wsClients = new Map();

server.on('upgrade', (req, socket, head) => {
  try {
    const pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    }
  } catch (_) {}
});

function broadcastWsStatus(event, extra = {}) {
  const payload = JSON.stringify({
    type: 'status_update',
    event,
    onlineClients: Array.from(wsClients.keys()),
    count: wsClients.size,
    timestamp: new Date().toISOString(),
    ...extra,
  });
  for (const client of wsClients.values()) {
    if (client.readyState === 1) {
      try { client.send(payload); } catch (_) {}
    }
  }
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const clientId = url.searchParams.get('clientId') || `ws-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  ws.clientId = clientId;
  ws.isAlive = true;
  wsClients.set(clientId, ws);

  logEvent('connect', `WS client connected: ${clientId}`, { clientId });
  ws.send(JSON.stringify({ type: 'connected', clientId, onlineClients: Array.from(wsClients.keys()) }));
  broadcastWsStatus('client_joined', { clientId });

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    const msg = parsePayload(raw.toString());
    if (!msg || typeof msg !== 'object') return;

    const targetId = msg.targetId || msg.to;
    if (targetId) {
      const target = wsClients.get(String(targetId));
      if (target && target.readyState === 1) {
        target.send(JSON.stringify({
          type: msg.type || 'message',
          from: clientId,
          targetId,
          payload: msg.payload ?? msg.data ?? msg,
        }));
      } else {
        ws.send(JSON.stringify({ type: 'error', message: `Client not found: ${targetId}` }));
      }
      return;
    }

    if (msg.type === 'broadcast') {
      broadcastWsStatus('broadcast', { from: clientId, payload: msg.payload ?? msg.data });
    }
  });

  ws.on('close', () => {
    wsClients.delete(clientId);
    logEvent('disconnect', `WS client disconnected: ${clientId}`, { clientId });
    broadcastWsStatus('client_left', { clientId });
  });
});

// Heartbeat interval to keep persistent WS connections alive
const wsHeartbeat = setInterval(() => {
  for (const [id, ws] of wsClients.entries()) {
    if (!ws.isAlive) {
      ws.terminate();
      wsClients.delete(id);
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, 30000);
wss.on('close', () => clearInterval(wsHeartbeat));

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------
server.listen(PORT, '0.0.0.0', () => {
  console.log('===============================================');
  console.log(`  ZPC Relay Server running on port ${PORT}`);
  console.log(`  Local:  http://localhost:${PORT}`);
  console.log(`  Health: http://localhost:${PORT}/health`);
  console.log('');
  console.log('  PRIMARY:  Flutter connects directly to C++ PC server');
  console.log('            ws://<PC_LAN_IP>:8080  (same network)');
  console.log('');
  console.log('  RELAY:    For remote/internet use, PC registers via');
  console.log('            pc-register event, mobile pairs via mobile-connect');
  console.log('===============================================');
});