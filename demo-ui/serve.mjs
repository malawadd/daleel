process.env.HOST ??= '127.0.0.1';
process.env.PORT ??= '3000';
const host = process.env.HOST.includes(':') ? `[${process.env.HOST}]` : process.env.HOST;
process.env.ORIGIN ??= `http://${host}:${process.env.PORT}`;
await import('./build/index.js');
