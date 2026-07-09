const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(cors());
app.use(express.json());

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: process.memoryUsage()
  });
});

const server = http.createServer(app);

// CORS origins - add your production frontend URL
const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'https://jeu-coquin.netlify.app',  // Update with your actual Netlify URL
];

const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, etc.) or allowed origins
      if (!origin || ALLOWED_ORIGINS.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
    },
    methods: ['GET', 'POST'],
    credentials: true
  },
  // Ping interval for connection health
  pingInterval: 25000,
  pingTimeout: 20000
});

// ===== UTILITY FUNCTIONS =====

// Structured logging
const log = (level, event, data = {}) => {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...data
  };
  console.log(JSON.stringify(entry));
};

// Input sanitization
const sanitize = (str, maxLen = 100) => {
  if (typeof str !== 'string') return '';
  return str
    .replace(/[<>\"'&]/g, '') // Remove potential XSS chars
    .trim()
    .slice(0, maxLen);
};

// Validation
const validateName = (name) => {
  const clean = sanitize(name, 20);
  return clean.length >= 2 && clean.length <= 20 && /^[a-zA-Z0-9_\-\sÀ-ÿ]+$/.test(clean) ? clean : null;
};

const validateInviteCode = (code) => {
  const clean = sanitize(code, 8).toUpperCase();
  return /^[A-Z0-9]{6}$/.test(clean) ? clean : null;
};

const validateGameType = (type) => {
  const allowed = ['qcm', 'qa', 'neither', 'truth', 'fantasy', 'challenge'];
  return allowed.includes(type) ? type : null;
};

const validateDifficulty = (diff) => {
  const allowed = ['easy', 'medium', 'hard'];
  return allowed.includes(diff) ? diff : null;
};

// Simple in-memory rate limiter
const rateLimits = new Map(); // key -> { count, resetTime }

const checkRateLimit = (key, maxRequests = 10, windowMs = 5000) => {
  const now = Date.now();
  const limit = rateLimits.get(key);
  
  if (!limit || now > limit.resetTime) {
    rateLimits.set(key, { count: 1, resetTime: now + windowMs });
    return { allowed: true, remaining: maxRequests - 1 };
  }
  
  if (limit.count >= maxRequests) {
    return { allowed: false, remaining: 0, resetIn: limit.resetTime - now };
  }
  
  limit.count++;
  return { allowed: true, remaining: maxRequests - limit.count };
};

// Cleanup old rate limits periodically
setInterval(() => {
  const now = Date.now();
  for (const [key, limit] of rateLimits.entries()) {
    if (now > limit.resetTime) rateLimits.delete(key);
  }
}, 60000);

// ===== STORAGE =====
const couples = new Map();    // coupleId -> { player1, player2, gameState, inviteCode }
const players = new Map();    // socketId -> { playerId, coupleId, name, isPlayer1 }
const pendingInvites = new Map(); // inviteCode -> { creatorSocketId, creatorName, creatorPlayerId }

function generateInviteCode() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

function generateCoupleId() {
  return uuidv4();
}

function getDefaultGameState() {
  return {
    currentGame: null,
    difficulty: 'easy',
    currentQuestion: 0,
    score: { player1: 0, player2: 0 },
    answers: {},
    phase: 'menu'
  };
}

// ===== SOCKET HANDLERS =====
io.on('connection', (socket) => {
  const clientIp = socket.handshake.address;
  log('info', 'client_connected', { socketId: socket.id, ip: clientIp });

  // ---- Authenticate / Reconnect ----
  socket.on('authenticate', ({ userId, name }) => {
    const rl = checkRateLimit(`auth:${socket.id}`, 5, 10000);
    if (!rl.allowed) return socket.emit('authError', { message: 'Trop de tentatives' });

    const cleanName = validateName(name) || 'Joueur';
    const playerId = userId || `player_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    
    players.set(socket.id, {
      playerId,
      name: cleanName,
      isPlayer1: false,
      coupleId: null
    });

    socket.emit('authenticated', {
      player: { id: playerId, name: cleanName },
      couple: null,
      partner: null,
      gameState: getDefaultGameState()
    });

    log('info', 'player_authenticated', { socketId: socket.id, playerId, name: cleanName });
  });

  // ---- Create Couple ----
  socket.on('createCouple', ({ name }) => {
    const rl = checkRateLimit(`create:${socket.id}`, 3, 30000);
    if (!rl.allowed) return socket.emit('joinError', { message: 'Attendez avant de créer un autre couple' });

    const cleanName = validateName(name);
    if (!cleanName) return socket.emit('joinError', { message: 'Pseudo invalide (2-20 caractères)' });

    const inviteCode = generateInviteCode();
    const playerId = uuidv4();

    pendingInvites.set(inviteCode, {
      creatorSocketId: socket.id,
      creatorName: cleanName,
      creatorPlayerId: playerId
    });

    players.set(socket.id, {
      playerId,
      name: cleanName,
      isPlayer1: true,
      inviteCode
    });

    socket.emit('coupleCreated', { inviteCode, playerId, name: cleanName });
    log('info', 'couple_created', { inviteCode, creator: cleanName, socketId: socket.id });
  });

  // ---- Join Couple ----
  socket.on('joinCouple', ({ inviteCode, name }) => {
    const rl = checkRateLimit(`join:${socket.id}`, 5, 30000);
    if (!rl.allowed) return socket.emit('joinError', { message: 'Trop de tentatives' });

    const cleanCode = validateInviteCode(inviteCode);
    const cleanName = validateName(name);
    
    if (!cleanCode) return socket.emit('joinError', { message: 'Code invalide (6 caractères)' });
    if (!cleanName) return socket.emit('joinError', { message: 'Pseudo invalide (2-20 caractères)' });

    const invite = pendingInvites.get(cleanCode);
    if (!invite) return socket.emit('joinError', { message: 'Code d\'invitation invalide ou expiré' });
    if (invite.creatorSocketId === socket.id) return socket.emit('joinError', { message: 'Vous ne pouvez pas rejoindre votre propre couple' });

    const coupleId = generateCoupleId();
    const player2Id = uuidv4();

    const couple = {
      id: coupleId,
      inviteCode: cleanCode,
      player1: {
        id: invite.creatorPlayerId,
        name: invite.creatorName,
        socketId: invite.creatorSocketId,
        connected: true
      },
      player2: {
        id: player2Id,
        name: cleanName,
        socketId: socket.id,
        connected: true
      },
      gameState: getDefaultGameState()
    };

    couples.set(coupleId, couple);

    players.set(invite.creatorSocketId, {
      ...players.get(invite.creatorSocketId),
      coupleId,
      playerId: invite.creatorPlayerId,
      isPlayer1: true
    });

    players.set(socket.id, {
      playerId: player2Id,
      coupleId,
      name: cleanName,
      isPlayer1: false
    });

    const gameState = couple.gameState;

    // Notify creator
    io.to(invite.creatorSocketId).emit('coupleJoined', {
      coupleId: couple.id,
      couple: {
        id: couple.id,
        inviteCode: couple.inviteCode,
        player1: { id: couple.player1.id, name: couple.player1.name, connected: true },
        player2: { id: couple.player2.id, name: couple.player2.name, connected: true }
      },
      partner: { id: couple.player2.id, name: couple.player2.name, connected: true },
      youArePlayer1: true,
      gameState
    });

    // Notify joiner
    socket.emit('coupleJoined', {
      coupleId: couple.id,
      couple: {
        id: couple.id,
        inviteCode: couple.inviteCode,
        player1: { id: couple.player1.id, name: couple.player1.name, connected: true },
        player2: { id: couple.player2.id, name: couple.player2.name, connected: true }
      },
      partner: { id: couple.player1.id, name: couple.player1.name, connected: true },
      youArePlayer1: false,
      gameState
    });

    pendingInvites.delete(cleanCode);
    log('info', 'couple_joined', { coupleId, player1: invite.creatorName, player2: cleanName });
  });

  // ---- Get Couple State ----
  socket.on('getCoupleState', () => {
    const player = players.get(socket.id);
    if (!player || !player.coupleId) return;

    const couple = couples.get(player.coupleId);
    if (!couple) return;

    const isPlayer1 = player.isPlayer1;
    const partner = isPlayer1 ? couple.player2 : couple.player1;

    socket.emit('coupleState', {
      coupleId: couple.id,
      youArePlayer1: isPlayer1,
      yourName: player.name,
      partnerName: partner.name,
      partnerConnected: partner.connected,
      gameState: couple.gameState
    });
  });

  // ---- Start Game ----
  socket.on('startGame', ({ gameType, difficulty }) => {
    const rl = checkRateLimit(`startGame:${socket.id}`, 10, 10000);
    if (!rl.allowed) return;

    const validatedGameType = validateGameType(gameType);
    const validatedDifficulty = validateDifficulty(difficulty);
    
    if (!validatedGameType) return socket.emit('error', { message: 'Type de jeu invalide' });
    if (!validatedDifficulty) return socket.emit('error', { message: 'Difficulté invalide' });

    const player = players.get(socket.id);
    if (!player || !player.coupleId) return;

    const couple = couples.get(player.coupleId);
    if (!couple) return;

    couple.gameState = {
      currentGame: validatedGameType,
      difficulty: validatedDifficulty,
      currentQuestion: 0,
      score: { player1: 0, player2: 0 },
      answers: {},
      phase: 'question'
    };

    io.to(couple.player1.socketId).emit('gameStarted', {
      gameType: validatedGameType,
      difficulty: validatedDifficulty,
      youArePlayer1: true,
      player1Name: couple.player1.name,
      player2Name: couple.player2.name
    });

    io.to(couple.player2.socketId).emit('gameStarted', {
      gameType: validatedGameType,
      difficulty: validatedDifficulty,
      youArePlayer1: false,
      player1Name: couple.player1.name,
      player2Name: couple.player2.name
    });

    log('info', 'game_started', { coupleId: player.coupleId, gameType: validatedGameType, difficulty: validatedDifficulty });
  });

  // ---- Submit Answer ----
  socket.on('submitAnswer', ({ answer, questionIndex }) => {
    const rl = checkRateLimit(`answer:${socket.id}`, 30, 10000);
    if (!rl.allowed) return;

    const player = players.get(socket.id);
    if (!player || !player.coupleId) return;

    const couple = couples.get(player.coupleId);
    if (!couple) return;

    const playerKey = player.isPlayer1 ? 'player1' : 'player2';
    couple.gameState.answers[questionIndex] = couple.gameState.answers[questionIndex] || {};
    couple.gameState.answers[questionIndex][playerKey] = answer;

    const answers = couple.gameState.answers[questionIndex];
    if (answers.player1 !== undefined && answers.player2 !== undefined) {
      couple.gameState.phase = 'result';

      // Award participation points (QCM correctness checked client-side)
      if (couple.gameState.currentGame === 'neither') {
        couple.gameState.score.player1 += 5;
        couple.gameState.score.player2 += 5;
      } else if (couple.gameState.currentGame !== 'qcm') {
        couple.gameState.score.player1 += 5;
        couple.gameState.score.player2 += 5;
      }

      io.to(couple.player1.socketId).emit('questionResult', {
        questionIndex,
        answers,
        scores: couple.gameState.score
      });

      io.to(couple.player2.socketId).emit('questionResult', {
        questionIndex,
        answers,
        scores: couple.gameState.score
      });
    } else {
      const otherSocketId = player.isPlayer1 ? couple.player2.socketId : couple.player1.socketId;
      io.to(otherSocketId).emit('partnerAnswered', { questionIndex });
    }
  });

  // ---- Next Question ----
  socket.on('nextQuestion', () => {
    const rl = checkRateLimit(`nextQ:${socket.id}`, 10, 5000);
    if (!rl.allowed) return;

    const player = players.get(socket.id);
    if (!player || !player.coupleId) return;

    const couple = couples.get(player.coupleId);
    if (!couple) return;

    // Questions handled client-side, just update state
    couple.gameState.currentQuestion++;
    couple.gameState.phase = 'question';

    // Client will handle game end based on total questions
    io.to(couple.player1.socketId).emit('newQuestion', { questionIndex: couple.gameState.currentQuestion });
    io.to(couple.player2.socketId).emit('newQuestion', { questionIndex: couple.gameState.currentQuestion });
  });

  // ---- Return to Menu ----
  socket.on('returnToMenu', () => {
    const player = players.get(socket.id);
    if (!player || !player.coupleId) return;

    const couple = couples.get(player.coupleId);
    if (!couple) return;

    couple.gameState = getDefaultGameState();

    io.to(couple.player1.socketId).emit('backToMenu');
    io.to(couple.player2.socketId).emit('backToMenu');
  });

  // ---- Chat Message ----
  socket.on('sendMessage', ({ message }) => {
    const rl = checkRateLimit(`msg:${socket.id}`, 20, 10000);
    if (!rl.allowed) return;

    const player = players.get(socket.id);
    if (!player || !player.coupleId) return;

    const cleanMsg = sanitize(message, 500);
    if (!cleanMsg) return;

    const couple = couples.get(player.coupleId);
    if (!couple) return;

    const otherSocketId = player.isPlayer1 ? couple.player2.socketId : couple.player1.socketId;
    io.to(otherSocketId).emit('receiveMessage', {
      from: player.name,
      message: cleanMsg,
      timestamp: Date.now()
    });
  });

  // ---- Score Update (client-side QCM calculation) ----
  socket.on('updateScore', ({ playerKey, points }) => {
    const rl = checkRateLimit(`score:${socket.id}`, 20, 5000);
    if (!rl.allowed) return;

    const player = players.get(socket.id);
    if (!player || !player.coupleId) return;

    const couple = couples.get(player.coupleId);
    if (!couple) return;

    const key = playerKey || (player.isPlayer1 ? 'player1' : 'player2');
    if (couple.gameState.score[key] !== undefined && points >= 0 && points <= 50) {
      couple.gameState.score[key] += points;
    }
  });

  // ---- Heartbeat / Ping ----
  socket.on('ping', () => {
    socket.emit('pong', { timestamp: Date.now() });
  });

  // ---- Disconnect ----
  socket.on('disconnect', (reason) => {
    const player = players.get(socket.id);
    if (player && player.coupleId) {
      const couple = couples.get(player.coupleId);
      if (couple) {
        if (player.isPlayer1) {
          couple.player1.connected = false;
          io.to(couple.player2.socketId).emit('partnerDisconnected');
        } else {
          couple.player2.connected = false;
          io.to(couple.player1.socketId).emit('partnerDisconnected');
        }
      }
    }
    players.delete(socket.id);
    log('info', 'client_disconnected', { socketId: socket.id, reason });
  });
});

// ===== SERVER START =====
const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  log('info', 'server_started', { port: PORT, env: process.env.NODE_ENV || 'development' });
});

// Graceful shutdown
process.on('SIGTERM', () => {
  log('info', 'server_shutdown', { signal: 'SIGTERM' });
  server.close(() => process.exit(0));
});

process.on('SIGINT', () => {
  log('info', 'server_shutdown', { signal: 'SIGINT' });
  server.close(() => process.exit(0));
});