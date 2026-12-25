/*
 * One forwarding proxy per device. It tunnels only to the allowed hosts, which
 * keeps the browser's own background traffic out of the test, and drops every
 * connection while the device is offline. TLS stays end to end.
 */
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';

/**
 * @param {Set<string>} allowedHosts Shared with the harness, so a scenario can add a host.
 * @returns {Promise<object>}
 */
export async function startProxy(allowedHosts) {
  const sockets = new Set();
  const state = { online: true, tunnels: 0, refusedOffline: 0, blockedHosts: new Set() };
  const track = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };
  const server = http.createServer((_req, res) => res.writeHead(403).end());
  server.on('connection', track);
  server.on('connect', (req, client, head) => {
    const { hostname, port } = new URL(`http://${req.url}`);
    if (!allowedHosts.has(hostname)) {
      state.blockedHosts.add(hostname);
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    if (!state.online) {
      state.refusedOffline += 1;
      client.destroy();
      return;
    }
    const upstream = net.connect(Number(port) || 443, hostname, () => {
      state.tunnels += 1;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    track(upstream);
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cut = () => sockets.forEach((socket) => socket.destroy());
  return {
    port: server.address().port,
    state,
    setOnline(online) {
      state.online = online;
      if (!online) cut();
    },
    close() {
      cut();
      server.close();
    },
  };
}
