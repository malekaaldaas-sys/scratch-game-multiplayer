const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingTimeout: 60000,
});

app.use(express.static(path.join(__dirname, 'public')));

// ══════════════════════════
//  GAME STATE
// ══════════════════════════
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'teacher123';

// All connected students: socketId → { id, name, color, emoji, socketId, status }
// status: 'lobby' | 'playing' | 'watching'
const students = new Map();

// Active game session
let gameSession = {
  active: false,
  players: {}, // { giraffe: studentId, bear: studentId }
  programState: {
    giraffe: { src: [], prog: [] },
    bear:    { src: [], prog: [] }
  },
  phase: 'idle' // 'idle' | 'programming' | 'running'
};

// Admin sockets
const adminSockets = new Set();

const AVATARS = ['🦁','🐯','🦊','🐺','🐸','🐧','🦋','🐬','🦄','🐲','🐼','🐨'];

// ══════════════════════════
//  HELPERS
// ══════════════════════════
function broadcastLobby() {
  const list = Array.from(students.values()).map(s => ({
    id: s.id,
    name: s.name,
    color: s.color,
    emoji: s.emoji,
    status: s.status
  }));
  io.emit('lobby_update', list);
}

function broadcastAdminState() {
  const state = {
    students: Array.from(students.values()),
    session: gameSession
  };
  adminSockets.forEach(sid => {
    io.to(sid).emit('admin_state', state);
  });
}

function getStudentSocket(studentId) {
  for (const [sockId, s] of students.entries()) {
    if (s.id === studentId) return sockId;
  }
  return null;
}

// ══════════════════════════
//  SOCKET EVENTS
// ══════════════════════════
io.on('connection', (socket) => {
  console.log(`[connect] ${socket.id}`);

  // ── ADMIN LOGIN ──
  socket.on('admin_login', ({ password }) => {
    if (password === ADMIN_PASSWORD) {
      adminSockets.add(socket.id);
      socket.emit('admin_login_ok');
      broadcastAdminState();
      console.log(`[admin] logged in: ${socket.id}`);
    } else {
      socket.emit('admin_login_fail', 'كلمة المرور غير صحيحة');
    }
  });

  // ── STUDENT JOIN ──
  socket.on('student_join', ({ name, color, emoji }) => {
    const student = {
      id: socket.id,
      socketId: socket.id,
      name: name.trim().slice(0, 20),
      color: color || '#F5A623',
      emoji: emoji || '🦁',
      status: 'lobby'
    };
    students.set(socket.id, student);
    socket.emit('join_ok', { student });
    broadcastLobby();
    broadcastAdminState();
    console.log(`[student] joined: ${student.name}`);

    // If a game is already active, put them in watching mode
    if (gameSession.active) {
      student.status = 'watching';
      socket.emit('game_state', gameSession);
    }
  });

  // ── ADMIN: SELECT PLAYERS & START GAME ──
  socket.on('admin_start_game', ({ giraffeId, bearId }) => {
    if (!adminSockets.has(socket.id)) return;

    const giraffeStudent = students.get(giraffeId);
    const bearStudent = students.get(bearId);

    if (!giraffeStudent || !bearStudent) {
      socket.emit('admin_error', 'الطلاب المختارون غير متصلين');
      return;
    }
    if (giraffeId === bearId) {
      socket.emit('admin_error', 'يجب اختيار طالبَين مختلفَين');
      return;
    }

    // Reset and start session
    gameSession = {
      active: true,
      players: { giraffe: giraffeId, bear: bearId },
      programState: {
        giraffe: { src: [], prog: [] },
        bear:    { src: [], prog: [] }
      },
      phase: 'programming'
    };

    // Update student statuses
    students.forEach((s, sid) => {
      if (sid === giraffeId) s.status = 'playing';
      else if (sid === bearId) s.status = 'playing';
      else s.status = 'watching';
    });

    // Notify players of their roles
    io.to(giraffeId).emit('you_are_player', { animal: 'giraffe', partner: bearStudent.name });
    io.to(bearId).emit('you_are_player', { animal: 'bear', partner: giraffeStudent.name });

    // Notify watchers
    students.forEach((s, sid) => {
      if (s.status === 'watching') {
        io.to(sid).emit('you_are_watcher', {
          giraffePlayer: giraffeStudent.name,
          bearPlayer: bearStudent.name
        });
      }
    });

    // Notify admins
    io.emit('game_started', {
      giraffePlayer: giraffeStudent,
      bearPlayer: bearStudent
    });

    broadcastLobby();
    broadcastAdminState();
    console.log(`[game] started: ${giraffeStudent.name} (🦒) vs ${bearStudent.name} (🐻)`);
  });

  // ── PLAYER: PROGRAM STATE SYNC ──
  socket.on('program_update', ({ animal, progState }) => {
    const student = students.get(socket.id);
    if (!student) return;
    if (gameSession.players[animal] !== socket.id) return;

    gameSession.programState[animal] = progState;

    // Broadcast to all watchers and admins
    io.emit('program_state_sync', { animal, progState });
    broadcastAdminState();
  });

  // ── ADMIN: TRIGGER RUN ──
  socket.on('admin_run_game', () => {
    if (!adminSockets.has(socket.id)) return;
    if (!gameSession.active) return;

    gameSession.phase = 'running';
    io.emit('run_programs', { programState: gameSession.programState });
    broadcastAdminState();
    console.log(`[game] run triggered by admin`);
  });

  // ── ADMIN: RESET GAME ──
  socket.on('admin_reset_game', () => {
    if (!adminSockets.has(socket.id)) return;

    gameSession = {
      active: false,
      players: {},
      programState: { giraffe: { src: [], prog: [] }, bear: { src: [], prog: [] } },
      phase: 'idle'
    };

    students.forEach(s => { s.status = 'lobby'; });
    io.emit('game_reset');
    broadcastLobby();
    broadcastAdminState();
    console.log(`[game] reset by admin`);
  });

  // ── PLAYER: RUN COMPLETE ──
  socket.on('run_complete', () => {
    // Could track completion per player, currently just logs
    console.log(`[game] run complete reported by ${socket.id}`);
  });

  // ── DISCONNECT ──
  socket.on('disconnect', () => {
    console.log(`[disconnect] ${socket.id}`);

    if (adminSockets.has(socket.id)) {
      adminSockets.delete(socket.id);
      return;
    }

    const student = students.get(socket.id);
    if (!student) return;

    // If an active player disconnected, notify
    if (gameSession.active) {
      const role = gameSession.players.giraffe === socket.id ? 'giraffe'
                 : gameSession.players.bear === socket.id ? 'bear' : null;
      if (role) {
        io.emit('player_disconnected', { role, name: student.name });
        broadcastAdminState();
      }
    }

    students.delete(socket.id);
    broadcastLobby();
    broadcastAdminState();
    console.log(`[student] left: ${student.name}`);
  });
});

// ══════════════════════════
//  START
// ══════════════════════════
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🌿 Scratch Game Server running on port ${PORT}`);
  console.log(`   Admin password: ${ADMIN_PASSWORD}`);
  console.log(`   Student link:   http://localhost:${PORT}/`);
  console.log(`   Admin link:     http://localhost:${PORT}/admin.html\n`);
});
