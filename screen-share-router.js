// ============ 屏幕共享 + 语音交流 路由 ============
module.exports = function setupScreenShare(io) {
  const streams = new Map(); // roomId -> { hostSocketId, viewers: Set }

  io.on('connection', (socket) => {
    // 主播开始推流
    socket.on('screen:host:start', ({ room }) => {
      if (!room) return;
      streams.set(room, { hostSocketId: socket.id, viewers: new Set() });
      socket.join(room);
      socket.to(room).emit('screen:host:online', { room });
      console.log(`[ScreenShare] Host started in room ${room}, socket=${socket.id}`);
    });

    // 观众加入观看
    socket.on('screen:viewer:join', ({ room }) => {
      if (!room || !streams.has(room)) return socket.emit('screen:error', { msg: '直播间不存在或未开播' });
      const s = streams.get(room);
      s.viewers.add(socket.id);
      socket.join(room);
      socket.emit('screen:viewer:ready', { room, hostId: s.hostSocketId });
      socket.to(s.hostSocketId).emit('screen:viewer:joined', { viewerId: socket.id, count: s.viewers.size });
      console.log(`[ScreenShare] Viewer ${socket.id} joined room ${room}, total=${s.viewers.size}`);
    });

    // 转发屏幕画面帧（base64 / binary）
    socket.on('screen:frame', ({ room, data }) => {
      if (!room) return;
      socket.to(room).emit('screen:frame', { data });
    });

    // 转发语音数据（WebRTC 信令或 PCM chunk）
    socket.on('screen:audio', ({ room, data }) => {
      if (!room) return;
      socket.to(room).emit('screen:audio', { data });
    });

    // 双向文字聊天
    socket.on('screen:chat', ({ room, msg, nick }) => {
      if (!room || !msg) return;
      io.to(room).emit('screen:chat', { msg, nick, ts: Date.now() });
    });

    // 断开时清理
    socket.on('disconnect', () => {
      for (const [room, s] of streams) {
        if (s.hostSocketId === socket.id) {
          socket.to(room).emit('screen:host:offline', { room });
          streams.delete(room);
          console.log(`[ScreenShare] Host left room ${room}`);
        } else if (s.viewers.has(socket.id)) {
          s.viewers.delete(socket.id);
          socket.to(s.hostSocketId).emit('screen:viewer:left', { viewerId: socket.id, count: s.viewers.size });
        }
      }
    });
  });

  console.log('[ScreenShare] Router mounted');
};
