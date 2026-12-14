export type PingAcknowledgement = {
  success: true;
  timestamp: number;
};

// No identity or role is accepted until server-side authentication is added.
export type SocketData = Record<string, never>;
