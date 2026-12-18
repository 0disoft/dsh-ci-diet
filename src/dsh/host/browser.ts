import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@deepseek-ai/cordis";

/** This transport belongs to the interactive owner, never the model tool registry. */
export const REVIEW_CHANNEL = "/api";
export const REVIEW_ENDPOINT = "ci-diet-review";

type ServiceFactory = (rootForSession: (id: string) => string) => {
  execute(payload: unknown, subjectId: string, signal: AbortSignal): Promise<unknown>;
};

interface ReviewPeer {
  readonly id: string;
  readonly signal?: AbortSignal;
  readonly principal: { readonly kind: string };
}

interface Connection {
  readonly browserPeer: { readonly id: string };
  admit(request: Request | IncomingMessage): { peer: ReviewPeer } | { rejection: number };
  readonly fetch: { register(route: { path: string; methods: string[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => Promise<void> };
}

interface DeviceHub {
  hasPresence(peer: ReviewPeer): boolean;
  lookup?(peer: ReviewPeer): { kind: string } | undefined;
}

interface ReviewServer {
  register(route: {
    kind: "exact"; path: string; auth: "required";
    handler(req: IncomingMessage, res: ServerResponse, peer?: ReviewPeer): Promise<void>;
  }): () => void;
}

function isInteractiveOwner(connection: Connection, hub: DeviceHub, req: IncomingMessage, peer?: ReviewPeer): peer is ReviewPeer {
  if (peer?.principal?.kind !== "owner" || peer.signal?.aborted) return false;
  if (hub.hasPresence(peer) || hub.lookup?.(peer)?.kind === "desktop") return true;
  // Some desktop hosts keep the login outside DeviceHub. Require Harness to
  // authenticate the desktop session alone as the very same route owner.
  if (req.headers.authorization !== undefined || !/^dsh-desktop-session=[^;\s]+$/.test(req.headers.cookie ?? "")) return false;
  const admission = connection.admit(req);
  return "peer" in admission && admission.peer === peer;
}

export function registerBrowserReview(ctx: Context, createService: ServiceFactory): void {
  // CLI-only / older hosts keep their tools even when the browser carrier is absent.
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["connection", "sessions", "webServer"], (scope) => {
    // DSH 0.3 creates a separate peer per browser login. Cordis requires
    // explicit injection of the authentication registry used by admit().
    if (scope.get("connection.authentication") !== undefined) {
      scope.inject(["connection", "sessions", "webServer", "connection.authentication", "deviceHub"], (host) => {
        const hub = host.get("deviceHub") as DeviceHub;
        mountReview(host, createService, hub);
      });
    } else {
      mountReview(scope, createService);
    }
  });
}

function mountReview(scope: Context, createService: ServiceFactory, hub?: DeviceHub): void {
  const connection = scope.get("connection") as Connection;
  const sessions = scope.get("sessions") as { get(id: string): unknown };
  const service = createService((id) => {
    const session = sessions.get(id) as { header?: { cwd?: string } } | undefined;
    if (session === undefined) throw new Error("SESSION_NOT_FOUND");
    const directories = scope.get("workingDirectory") as { get(session: unknown): string } | undefined;
    const root = directories?.get(session) ?? session.header?.cwd;
    if (root === undefined) throw new Error("SESSION_WORKSPACE_UNAVAILABLE");
    return root;
  });
  const path = REVIEW_CHANNEL + "/" + REVIEW_ENDPOINT;
  const server = scope.get("webServer") as ReviewServer;
  // Fetch routes omit the authenticated peer. On 0.3 use the exact Host route
  // so the desktop and browser both retain their original login identity.
  if (hub && typeof server.register === "function") {
    scope.effect(() => server.register({ kind: "exact", path, auth: "required", async handler(req, res, peer) {
      if (req.method !== "POST") return void res.writeHead(405).end();
      if (!isInteractiveOwner(connection, hub, req, peer)) return void res.writeHead(403).end("BROWSER_OWNER_REQUIRED");
      if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") return void res.writeHead(415).end("INVALID_REQUEST");
      const closed = new AbortController();
      res.once("close", () => closed.abort());
      const signal = peer.signal ? AbortSignal.any([closed.signal, peer.signal]) : closed.signal;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        if ((size += bytes.length) > 1024 * 1024) return void res.writeHead(413).end();
        chunks.push(bytes);
      }
      if (signal.aborted) return;
      const response = await dispatch(Buffer.concat(chunks).toString("utf8"), signal);
      if (!res.destroyed) res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
    } }));
    return;
  }
  scope.effect(() => connection.fetch.register({ path, methods: ["POST"], requestBody: "buffered", async fetch(request) {
    const admission = connection.admit(request);
    if ("rejection" in admission || admission.peer.principal.kind !== "owner" ||
      !(hub ? hub.hasPresence(admission.peer) : admission.peer.id === connection.browserPeer.id)) {
      return new Response("BROWSER_OWNER_REQUIRED", { status: 403 });
    }
    if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") return new Response("INVALID_REQUEST", { status: 415 });
    return dispatch(await request.text(), request.signal);
  } }));

  async function dispatch(body: string, signal: AbortSignal) {
    let envelope: { type?: unknown; rpcId?: unknown; method?: unknown; payload?: unknown };
    try { envelope = JSON.parse(body); }
    catch { return new Response("INVALID_REQUEST", { status: 400 }); }
    if (envelope === null || typeof envelope !== "object" || envelope.type !== "client-request" || envelope.method !== REVIEW_ENDPOINT
      || typeof envelope.rpcId !== "string" || envelope.rpcId.length === 0 || envelope.rpcId.length > 256) return new Response("INVALID_REQUEST", { status: 400 });
    let result: unknown;
    try { result = { ok: true, value: await service.execute(envelope.payload, "dsh-browser-owner", signal) }; }
    catch (error) { result = { ok: false, error: { code: "CI_DIET_REVIEW", message: error instanceof Error ? error.message : String(error), details: {} } }; }
    return Response.json({ type: "server-response", rpcId: envelope.rpcId, result });
  }
}
