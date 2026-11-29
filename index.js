const net = require('net');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

let users = {};
let clients = [];
const rooms = new Map();
let nextRoomId = 1;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadUsers() {
  try {
    ensureDataDir();
    if (fs.existsSync(USERS_FILE)) {
      const raw = fs.readFileSync(USERS_FILE, 'utf8');
      const parsed = JSON.parse(raw || '{}');
      if (parsed && typeof parsed === 'object') {
        users = parsed;
      }
    } else {
      saveUsers();
    }
  } catch (err) {
    console.log('[-] Ошибка загрузки users.json:', err.message);
    users = {};
  }
}

function saveUsers() {
  try {
    ensureDataDir();
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
  } catch (err) {
    console.log('[-] Ошибка сохранения users.json:', err.message);
  }
}

function sendLine(socket, text) {
  if (socket && !socket.destroyed && socket.writable) {
    socket.write(String(text) + '\n');
  }
}

function getSocketByNick(nick) {
  const target = String(nick || '').trim();
  if (!target) return null;
  for (const c of clients) {
    if (!c.destroyed && c.userNick && c.userNick.toLowerCase() === target.toLowerCase()) {
      return c;
    }
  }
  return null;
}

function sendLobbyState(room) {
  if (!room) return;
  const r1 = room.p1Ready ? '1' : '0';
  const r2 = room.p2Ready ? '1' : '0';
  const packet = 'LOBBY:' + room.p1Nick + ':' + r1 + ':' + room.p2Nick + ':' + r2;
  sendLine(room.p1Socket, packet);
  sendLine(room.p2Socket, packet);
}

function closeRoom(socket, notifyOther = true) {
  if (!socket || !socket.roomId) return;
  const room = rooms.get(socket.roomId);
  rooms.delete(socket.roomId);

  if (room) {
    const other = room.p1Socket === socket ? room.p2Socket : room.p1Socket;
    if (room.p1Socket) {
      room.p1Socket.roomId = null;
      room.p1Socket.inGame = false;
    }
    if (room.p2Socket) {
      room.p2Socket.roomId = null;
      room.p2Socket.inGame = false;
    }
    if (notifyOther && other && !other.destroyed) {
      sendLine(other, 'LOBBY_CLOSED:Второй игрок вышел из лобби');
    }
  }
  socket.roomId = null;
  socket.inGame = false;
}

function cleanupClient(socket) {
  if (!socket || socket._cleaned) return;
  socket._cleaned = true;
  closeRoom(socket, true);
  clients = clients.filter((c) => c !== socket);
  console.log('[-] Отключился. Осталось:', clients.length);
}

function handleLine(socket, rawLine) {
  const line = String(rawLine || '').trim();
  if (!line) return;

  const parts = line.split(':');
  const cmd = parts[0];

  if (cmd === 'REG') {
    const nick = (parts[1] || '').trim();
    const pass = parts.slice(2).join(':').trim();

    if (nick.length < 3 || /\s/.test(nick)) {
      sendLine(socket, 'REG_ERR:Ник от 3 симв. без пробелов');
      return;
    }
    if (pass.length < 4) {
      sendLine(socket, 'REG_ERR:Пароль минимум 4 символа');
      return;
    }

    const existsKey = Object.keys(users).find(
      (k) => k.toLowerCase() === nick.toLowerCase()
    );
    if (existsKey) {
      sendLine(socket, 'REG_ERR:Такой ник нейм уже существует!');
      return;
    }

    users[nick] = { password: pass };
    saveUsers();
    socket.userNick = nick;
    console.log('[+] Регистрация:', nick);
    sendLine(socket, 'REG_OK');
    return;
  }

  if (cmd === 'LOGIN') {
    const nick = (parts[1] || '').trim();
    const pass = parts.slice(2).join(':').trim();

    const foundKey = Object.keys(users).find(
      (k) => k.toLowerCase() === nick.toLowerCase()
    );
    if (!foundKey || users[foundKey].password !== pass) {
      sendLine(socket, 'LOGIN_ERR:Неверный ник или пароль');
      return;
    }

    socket.userNick = foundKey;
    console.log('[+] Вход:', foundKey);
    sendLine(socket, 'LOGIN_OK');
    return;
  }

  if (!socket.userNick) {
    sendLine(socket, 'FIND_ERR:Сначала войдите в аккаунт');
    return;
  }

  if (cmd === 'FIND') {
    const targetNick = (parts[1] || '').trim();

    if (socket.roomId || socket.inGame) {
      sendLine(socket, 'FIND_ERR:Вы уже заняты');
      return;
    }
    if (!targetNick || targetNick.toLowerCase() === socket.userNick.toLowerCase()) {
      sendLine(socket, 'FIND_ERR:Некорректный ник игрока');
      return;
    }

    const targetSock = getSocketByNick(targetNick);
    if (!targetSock) {
      sendLine(socket, 'FIND_ERR:Игрок не найден или не в сети');
      return;
    }

    if (targetSock.roomId || targetSock.inGame) {
      sendLine(socket, 'FIND_ERR:Игрок занят!');
      return;
    }

    const roomId = nextRoomId++;
    const room = {
      id: roomId,
      p1Socket: socket,
      p2Socket: targetSock,
      p1Nick: socket.userNick,
      p2Nick: targetSock.userNick,
      p1Ready: false,
      p2Ready: false
    };

    rooms.set(roomId, room);
    socket.roomId = roomId;
    targetSock.roomId = roomId;

    sendLobbyState(room);
    return;
  }

  if (cmd === 'READY') {
    if (!socket.roomId) return;
    const room = rooms.get(socket.roomId);
    if (!room) return;

    const isReady = (parts[1] || '0') === '1';
    if (room.p1Socket === socket) {
      room.p1Ready = isReady;
    } else if (room.p2Socket === socket) {
      room.p2Ready = isReady;
    }

    sendLobbyState(room);
    return;
  }

  if (cmd === 'START_GAME') {
    if (!socket.roomId) return;
    const room = rooms.get(socket.roomId);
    if (!room) return;

    if (room.p1Ready && room.p2Ready) {
      if (room.p1Socket) room.p1Socket.inGame = true;
      if (room.p2Socket) room.p2Socket.inGame = true;
      sendLine(room.p1Socket, 'MP_START');
      sendLine(room.p2Socket, 'MP_START');
    } else {
      sendLine(socket, 'FIND_ERR:Не все игроки готовы');
    }
    return;
  }

  if (cmd === 'LEAVE_LOBBY') {
    closeRoom(socket, true);
    return;
  }

  const isGameRelay =
    line.indexOf(',') > 0 ||
    cmd === 'TAKE' ||
    cmd === 'DRP';

  if (isGameRelay && socket.roomId && socket.inGame) {
    const room = rooms.get(socket.roomId);
    if (!room) return;
    const other = room.p1Socket === socket ? room.p2Socket : room.p1Socket;
    if (other && !other.destroyed && other.writable) {
      other.write(line + '\n');
    }
  }
}

loadUsers();

const server = net.createServer((socket) => {
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 15000);
  socket.setEncoding('utf8');
  socket.userNick = null;
  socket.roomId = null;
  socket.inGame = false;
  socket._cleaned = false;
  let buffer = '';

  clients.push(socket);
  console.log('[+] Подключился клиент. Всего:', clients.length);

  socket.on('data', (data) => {
    buffer += data.toString();
    if (buffer.length > 65536) {
      buffer = '';
    }
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const ln of lines) {
      handleLine(socket, ln);
    }
  });

  socket.on('error', (err) => {
    console.log('[-] Ошибка сокета у клиента:', err.message);
  });

  socket.on('end', () => cleanupClient(socket));
  socket.on('close', () => cleanupClient(socket));
});

server.listen(PORT, HOST, () => {
  console.log('Сервер запущен на ' + HOST + ':' + PORT + ', users:', USERS_FILE);
});
