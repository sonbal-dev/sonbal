// Realtime (design 8 section 6): what a connector implements to stream over WebSocket, and what the hub hands back.
import type { ConnectorContext } from "../connectors/api.js";

/** One (channel, key) the upstream is asked to send, e.g. ("trade", "KRW-BTC"). */
export interface RtPair { channel: string; key: string }

/** An event as the adapter parses it. */
export interface RtParsed { channel: string; key?: string; fields: Record<string, unknown> }

/** What one upstream message meant. */
export interface RtParseResult {
  events?: RtParsed[];
  /** Messages to send back at once (a PING echo, a pong). */
  reply?: string[];
  /** The upstream refused something (a registration, the login): kept on the subscriptions of that channel. */
  error?: { message: string; channel?: string; key?: string };
}

export interface RtChannel {
  name: string;
  description: string;
  /** What a key is, e.g. "6-digit stock code" or "market code such as KRW-BTC". */
  keys: string;
  /** A channel of the account's own orders and fills: needs account=<profile> and the keys. */
  account?: boolean;
  /** Keys are not used (an account stream): subscribe with keys ["*"]. */
  keyless?: boolean;
}

/** An open link, as the adapter sees it during open(). */
export interface RtLink {
  send(text: string): void;
  /** Waits for the next message the predicate accepts (the login answer); rejects after timeoutMs. */
  waitFor(accept: (text: string) => boolean, timeoutMs: number): Promise<string>;
}

export interface RtEndpoint {
  url: string;
  headers?: Record<string, string>;
  /** Pairs with the same group share one connection (per connector and profile); default the url. */
  group?: string;
}

export interface RealtimeAdapter {
  channels: RtChannel[];
  limits?: {
    /** Connections per profile the provider allows. */
    sessions?: number;
    /** Pairs one connection may carry. */
    perSession?: number;
  };
  /** Notes shown by describe (e.g. KIS: the official address is unencrypted ws://). */
  notes?: string;
  /** The connection group of a channel without connecting (when endpoint() is costly, e.g. it issues a key). */
  group?(channel: string): string;
  /** Where to connect for a channel; called on every (re)connect, so a fresh JWT or key goes in each time. */
  endpoint(channel: string, ctx: ConnectorContext): Promise<RtEndpoint>;
  /** After the socket opens, before any subscription (a LOGIN, an approval key). */
  open?(link: RtLink, ctx: ConnectorContext): Promise<void>;
  /** Messages that add `add` to a connection now carrying `all` (all includes add). */
  subscribe(add: RtPair[], all: RtPair[], ctx: ConnectorContext): Promise<string[]> | string[];
  /** Messages that drop `remove`, leaving `rest`; none means the hub closes the connection when rest is empty. */
  unsubscribe?(remove: RtPair[], rest: RtPair[], ctx: ConnectorContext): Promise<string[]> | string[];
  /** `memo`: per-connection state the adapter keeps between messages (KIS: the AES key and iv of a registration). */
  parse(text: string, memo: Record<string, unknown>): RtParseResult;
  /** A keepalive the client must send. */
  ping?: { everyMs: number; message: string };
  /** Something to do on a timer while connected (Binance listenKey keepalive); a throw reconnects. */
  keepalive?: { everyMs: number; /** Only connections of these channels (default all). */ channels?: string[]; run(ctx: ConnectorContext): Promise<void> };
}

/** The socket the hub drives; the default uses the ws package, tests pass their own. */
export interface RtSocket {
  send(text: string): void;
  close(): void;
  on(event: "open", f: () => void): void;
  on(event: "message", f: (text: string) => void): void;
  on(event: "close", f: (reason: string) => void): void;
  on(event: "error", f: (e: Error) => void): void;
}
export type RtConnect = (url: string, headers: Record<string, string>) => RtSocket;

/** One event in a subscription's buffer. */
export interface RtEvent {
  seq: number;
  at: number;
  kind: "data" | "gap" | "error";
  channel?: string;
  key?: string;
  fields?: Record<string, unknown>;
  /** gap: when the link went down and came back, and why. */
  from?: number;
  to?: number;
  reason?: string;
}
