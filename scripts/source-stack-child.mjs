// A supervised listener drains its existing HTTP requests when its parent exits.
if (process.connected) {
  process.once('disconnect', () => {
    if (!process.emit('SIGTERM')) process.exit(1);
  });
}
