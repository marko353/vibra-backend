function emitVerificationUpdate(io, userId, payload, options = {}) {
  if (!io || !userId) return;
  const getRoomName = options.getRoomName || ((id) => `user:${id.toString()}`);
  const room = getRoomName(userId);
  io.to(room).emit("verification:status_updated", payload);
}

module.exports = { emitVerificationUpdate };