import {errorMonitor} from 'node:events';
import {appendFileSync} from 'node:fs';
import {Socket} from 'node:net';

// Loaded only in the Pi child. Cover both fetch and node:http, including
// connection failures that occur before an HTTP request reaches the server.
const port = Number(new URL(process.env.OLLAMA_HOST).port);
const log = event => appendFileSync(process.env.PI_SMOKE_CONNECTIONS, event + '\n');
const connect = Socket.prototype.connect;

Socket.prototype.connect = function (...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const options = typeof first === 'object' ? first : {port: first, host: second};
  if (options.host !== '127.0.0.1' || Number(options.port) !== port || options.path) {
    log('blocked');
    queueMicrotask(() => this.destroy(new Error('Pi smoke blocked a connection outside its Ollama endpoint')));
    return this;
  }
  log('attempt');
  this.once(errorMonitor, error => {
    if (error.code === 'ECONNREFUSED') log('refused');
  });
  return connect.apply(this, args);
};
