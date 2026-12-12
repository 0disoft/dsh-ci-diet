import type { Context } from "@deepseek-ai/cordis";

/** This transport belongs to the browser owner, never the model tool registry. */
export const REVIEW_CHANNEL = "/api";
export const REVIEW_ENDPOINT = "ci-diet-review";

type ServiceFactory = (rootForSession: (id: string) => string) => {
  execute(payload: unknown, subjectId: string, signal: AbortSignal): Promise<unknown>;
};

interface ReviewPeer {
  readonly id: string;
  readonly principal: { readonly kind: string };
}

interface Connection {
  readonly browserPeer: { readonly id: string };
  admit(request: Request): { peer: ReviewPeer } | { rejection: number };
  readonly fetch: { register(route: { path: string; methods: string[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => Promise<void> };
}

export function registerBrowserReview(ctx: Context, createService: ServiceFactory): void {
  // CLI-only / older hosts keep their tools even when the browser carrier is absent.
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["connection", "sessions", "webServer"], (scope) => {
    // DSH 0.3 creates a separate peer per browser login. Cordis requires
    // explicit injection of the authentication registry used by admit().
    if (scope.get("connection.authentication") !== undefined) {
      scope.inject(["connection", "sessions", "webServer", "connection.authentication", "deviceHub"], (host) => {
        const hub = host.get("deviceHub") as { hasPresence(peer: ReviewPeer): boolean };
        mountReview(host, createService, (peer) => hub.hasPresence(peer));
      });
    } else {
      const connection = scope.get("connection") as Connection;
      mountReview(scope, createService, (peer) => peer.id === connection.browserPeer.id);
    }
  });
}

function mountReview(scope: Context, createService: ServiceFactory, isBrowser: (peer: ReviewPeer) => boolean): void {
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
  // /api has one Gateway-owned RPC interceptor. Exact extension routes use
  // the public Fetch registry and retain Connection's Host/Origin/auth fence.
  scope.effect(() => connection.fetch.register({ path: REVIEW_CHANNEL + "/" + REVIEW_ENDPOINT, methods: ["POST"], requestBody: "buffered", async fetch(request) {
    const admission = connection.admit(request);
    if ("rejection" in admission || admission.peer.principal.kind !== "owner" || !isBrowser(admission.peer)) {
      return new Response("BROWSER_OWNER_REQUIRED", { status: 403 });
    }
    if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") return new Response("INVALID_REQUEST", { status: 415 });
    let envelope: { type?: unknown; rpcId?: unknown; method?: unknown; payload?: unknown };
    try { envelope = await request.json() as typeof envelope; }
    catch { return new Response("INVALID_REQUEST", { status: 400 }); }
    if (envelope === null || typeof envelope !== "object" || envelope.type !== "client-request" || envelope.method !== REVIEW_ENDPOINT
      || typeof envelope.rpcId !== "string" || envelope.rpcId.length === 0 || envelope.rpcId.length > 256) return new Response("INVALID_REQUEST", { status: 400 });
    let result: unknown;
    try { result = { ok: true, value: await service.execute(envelope.payload, "dsh-browser-owner", request.signal) }; }
    catch (error) { result = { ok: false, error: { code: "CI_DIET_REVIEW", message: error instanceof Error ? error.message : String(error), details: {} } }; }
    return Response.json({ type: "server-response", rpcId: envelope.rpcId, result });
  } }));
}
