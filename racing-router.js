// ============ P2P Racing Game - Signaling Only ============
// 仅做 WebRTC 信令中继与房间管理，不存储游戏状态
module.exports = function setupRacingRouter(io) {
  const ns = io.of('/racing-game');
  const rooms = new Map(); // roomId -> Set<socketId>

  ns.on('connection', (socket) => {
    let currentRoom = null;

    socket.on('join_room', ({ room }) => {
      if (!room || typeof room !== 'string') return;
      const rid = room.slice(0, 64);
      // 离开旧房间
      if (currentRoom) {
        socket.leave(currentRoom);
        const old = rooms.get(currentRoom);
        if (old) {
          old.delete(socket.id);
          if (old.size === 0) rooms.delete(currentRoom);
          else ns.to(currentRoom).emit('player_left', { id: socket.id });
        }
      }
      currentRoom = rid;
      socket.join(rid);
      if (!rooms.has(rid)) rooms.set(rid, new Set());
      rooms.get(rid).add(socket.id);

      // 通知房间内已有玩家列表
      const peers = [...rooms.get(rid)].filter(id => id !== socket.id);
      socket.emit('room_joined', { room: rid, peers, playerId: socket.id });
      // 通知其他人有新玩家
      socket.to(rid).emit('player_joined', { id: socket.id });
      // 广播人数
      ns.to(rid).emit('player_count', { count: rooms.get(rid).size });
    });

    // WebRTC 信令转发：offer / answer / ice-candidate
    socket.on('rtc_offer', ({ to, offer }) => {
      if (currentRoom && to) ns.to(to).emit('rtc_offer', { from: socket.id, offer });
    });
    socket.on('rtc_answer', ({ to, answer }) => {
      if (currentRoom && to) ns.to(to).emit('rtc_answer', { from: socket.id, answer });
    });
    socket.on('rtc_ice', ({ to, candidate }) => {
      if (currentRoom && to) ns.to(to).emit('rtc_ice', { from: socket.id, candidate });
    });

    socket.on('disconnect', () => {
      if (currentRoom) {
        const s = rooms.get(currentRoom);
        if (s) {
          s.delete(socket.id);
          if (s.size === 0) rooms.delete(currentRoom);
          else {
            ns.to(currentRoom).emit('player_left', { id: socket.id });
            ns.to(currentRoom).emit('player_count', { count: s.size });
          }
        }
      }
    });
  });
};
