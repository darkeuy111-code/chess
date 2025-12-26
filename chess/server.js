import express from "express";
import http from "http";
import { Server } from "socket.io";
import { Chess } from "chess.js";

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: "*" }
});

app.get("/", (_, res) => res.send("ok"));

const rooms = new Map(); // roomId -> {game, players:{w,b}, names, spectators:Set, chat:[]}
const ROOM_ID_RE = /^[a-zA-Z0-9_-]{3,24}$/;

function ensureRoom(roomId){
  if(!rooms.has(roomId)){
    rooms.set(roomId, {
      game: new Chess(),
      players: { w:null, b:null },
      names: {},
      spectators: new Set(),
      chat: []
    });
  }
  return rooms.get(roomId);
}
function roleOf(room, sid){
  if(room.players.w === sid) return "w";
  if(room.players.b === sid) return "b";
  if(room.spectators.has(sid)) return "spectator";
  return "none";
}
function snapshot(roomId){
  const r = rooms.get(roomId);
  if(!r) return null;
  const g = r.game;

  const status =
    g.isCheckmate() ? "checkmate" :
    g.isStalemate() ? "stalemate" :
    g.isDraw() ? "draw" :
    g.isCheck() ? "check" : "playing";

  return {
    roomId,
    fen: g.fen(),
    pgn: g.pgn(),
    turn: g.turn(),
    status,
    players: {
      w: r.players.w ? { name: r.names[r.players.w] || "White" } : null,
      b: r.players.b ? { name: r.names[r.players.b] || "Black" } : null
    },
    spectatorsCount: r.spectators.size,
    chat: r.chat.slice(-50)
  };
}
function broadcast(roomId){
  const s = snapshot(roomId);
  if(s) io.to(roomId).emit("room:update", s);
}
function cleanup(roomId){
  const r = rooms.get(roomId);
  if(!r) return;
  if(!r.players.w && !r.players.b && r.spectators.size===0) rooms.delete(roomId);
}

io.on("connection", (socket)=>{
  socket.data.nick = "anon";
  socket.data.roomId = null;

  socket.on("user:setNick", (nick)=>{
    const clean = String(nick||"").trim().slice(0,18) || "anon";
    socket.data.nick = clean;
    const roomId = socket.data.roomId;
    if(roomId && rooms.has(roomId)){
      rooms.get(roomId).names[socket.id] = clean;
      broadcast(roomId);
    }
  });

  socket.on("room:join", ({roomId, prefer}={})=>{
    roomId = String(roomId||"").trim();
    prefer = (prefer==="b") ? "b" : (prefer==="w" ? "w" : "auto");

    if(!ROOM_ID_RE.test(roomId)){
      socket.emit("room:error", "Room ID 3-24 karakter (harf/sayı/_/-).");
      return;
    }

    // leave old
    if(socket.data.roomId){
      socket.leave(socket.data.roomId);
    }

    const room = ensureRoom(roomId);
    room.names[socket.id] = socket.data.nick;

    socket.data.roomId = roomId;
    socket.join(roomId);

    // seat selection
    let role = "spectator";
    const seat = (s)=> room.players[s] === null;

    if(prefer==="w" && seat("w")) { room.players.w = socket.id; role="w"; }
    else if(prefer==="b" && seat("b")) { room.players.b = socket.id; role="b"; }
    else if(seat("w")) { room.players.w = socket.id; role="w"; }
    else if(seat("b")) { room.players.b = socket.id; role="b"; }
    else { room.spectators.add(socket.id); role="spectator"; }

    socket.emit("room:joined", { role, snapshot: snapshot(roomId) });
    broadcast(roomId);
  });

  socket.on("room:leave", ()=>{
    const roomId = socket.data.roomId;
    if(!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);

    if(room.players.w===socket.id) room.players.w=null;
    if(room.players.b===socket.id) room.players.b=null;
    room.spectators.delete(socket.id);
    delete room.names[socket.id];

    socket.leave(roomId);
    socket.data.roomId=null;

    broadcast(roomId);
    cleanup(roomId);
  });

  socket.on("game:new", ()=>{
    const roomId = socket.data.roomId;
    if(!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const r = roleOf(room, socket.id);
    if(r!=="w" && r!=="b") return;

    room.game.reset();
    broadcast(roomId);
  });

  socket.on("game:move", ({from,to,promotion}={})=>{
    const roomId = socket.data.roomId;
    if(!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);

    const r = roleOf(room, socket.id);
    if(r!=="w" && r!=="b"){
      socket.emit("game:illegal", "Spectator hamle yapamaz.");
      return;
    }
    if(room.game.turn() !== r){
      socket.emit("game:illegal", "Sıra sende değil.");
      return;
    }

    const mv = room.game.move({
      from: String(from||""),
      to: String(to||""),
      promotion: promotion ? String(promotion) : undefined
    });

    if(!mv){
      socket.emit("game:illegal", "Yasak hamle.");
      return;
    }
    broadcast(roomId);
  });

  socket.on("chat:send", ({text}={})=>{
    const roomId = socket.data.roomId;
    if(!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);

    const msg = String(text||"").trim();
    if(!msg) return;
    const entry = { from: socket.data.nick||"anon", text: msg.slice(0,220), ts: Date.now() };
    room.chat.push(entry);
    room.chat = room.chat.slice(-200);
    io.to(roomId).emit("chat:new", entry);
  });

  socket.on("disconnect", ()=>{
    const roomId = socket.data.roomId;
    if(!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);

    if(room.players.w===socket.id) room.players.w=null;
    if(room.players.b===socket.id) room.players.b=null;
    room.spectators.delete(socket.id);
    delete room.names[socket.id];

    broadcast(roomId);
    cleanup(roomId);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, ()=> console.log("listening on", PORT));
