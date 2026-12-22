/**
 * The connections of the gRPC port. Anyone can open one without a key, so one
 * that no call with a valid key has used is the first to go: after a while, when
 * its address holds too many of them, and when the port is full. A client that
 * sends is therefore never locked out by ones that stay silent.
 */
import type net from 'node:net';

interface Connection {
  socket: net.Socket;
  address: string;
  timer?: NodeJS.Timeout;
}

export interface ConnectionLimits {
  maxConnections: number;
  /** Time a connection has to show a key. */
  authTimeoutMs: number;
  /**
   * Of one address, among the ones still without a key: a proxy in front has
   * the same address for everyone, and its connections carry keys at once.
   */
  maxUnknownPerAddress: number;
}

export class Connections {
  /** Both in the order they were opened. */
  private readonly unknown = new Map<net.Socket, Connection>();
  private readonly known = new Set<net.Socket>();
  private readonly byPeer = new Map<string, net.Socket>();
  private readonly perAddress = new Map<string, number>();

  constructor(private readonly limits: ConnectionLimits) {}

  get size(): number {
    return this.unknown.size + this.known.size;
  }

  /** False when there is no room for it: it has been closed. */
  accept(socket: net.Socket): boolean {
    const address = socket.remoteAddress ?? '';
    const peer = `${address}:${socket.remotePort}`;
    if ((this.perAddress.get(address) ?? 0) >= this.limits.maxUnknownPerAddress) {
      this.dropOldest((c) => c.address === address);
    }
    if (this.size >= this.limits.maxConnections && !this.dropOldest(() => true)) {
      socket.destroy();
      return false;
    }
    const connection: Connection = { socket, address };
    connection.timer = setTimeout(() => this.drop(socket), this.limits.authTimeoutMs);
    connection.timer.unref();
    this.unknown.set(socket, connection);
    this.byPeer.set(peer, socket);
    this.perAddress.set(address, (this.perAddress.get(address) ?? 0) + 1);
    socket.once('close', () => {
      this.forget(socket);
      this.known.delete(socket);
      if (this.byPeer.get(peer) === socket) this.byPeer.delete(peer);
    });
    return true;
  }

  /** A call with a valid key came from this peer. */
  authenticated(peer: string): void {
    const socket = this.byPeer.get(peer);
    if (!socket || !this.unknown.has(socket)) return;
    this.forget(socket);
    this.known.add(socket);
  }

  destroyAll(): void {
    for (const socket of [...this.unknown.keys(), ...this.known]) socket.destroy();
  }

  private forget(socket: net.Socket): void {
    const connection = this.unknown.get(socket);
    if (!connection) return;
    clearTimeout(connection.timer);
    this.unknown.delete(socket);
    const left = this.perAddress.get(connection.address)! - 1;
    if (left === 0) this.perAddress.delete(connection.address);
    else this.perAddress.set(connection.address, left);
  }

  private drop(socket: net.Socket): void {
    this.forget(socket);
    socket.destroy();
  }

  private dropOldest(which: (connection: Connection) => boolean): boolean {
    for (const connection of this.unknown.values()) {
      if (which(connection)) {
        this.drop(connection.socket);
        return true;
      }
    }
    return false;
  }
}
