'use strict';
// Local MQTT broker (MQTT over WebSocket) for offline development and tests.
// The game normally uses the public broker wss://broker.emqx.io:8084/mqtt; to use this one
// open the page with  ?broker=ws://localhost:8884
const http = require('http');
const aedesFactory = require('aedes');
const ws = require('websocket-stream');

function startBroker(port = Number(process.env.BROKER_PORT || 8884)) {
  const aedes = aedesFactory();
  const server = http.createServer();
  ws.createServer({ server }, aedes.handle);
  return new Promise((resolve) =>
    server.listen(port, () => resolve({ aedes, server, port, close: () => { aedes.close(); server.close(); } }))
  );
}

if (require.main === module) {
  startBroker().then(({ port }) => console.log(`Dev MQTT broker on ws://localhost:${port}`));
}
module.exports = { startBroker };
