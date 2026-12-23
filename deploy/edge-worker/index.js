// Missense & Fold edge proxy (Cloudflare Worker).
//
// Proxifies https://<this-worker>.workers.dev/[...] -> https://missense-resolve.duckdns.org/[...]
// so the app is reachable from networks (e.g. FortiGuard-filtered) that block the
// "Dynamic DNS" URL category, without changing anything on the origin server:
// Caddy + Let's Encrypt on the duckdns hostname stay exactly as they are.
//
// Traffic rules mirror the origin Caddyfile:
//  - /internal/* is 404'd (never forwarded)
//  - no caching (the app marks auth/job routes no-store; Workers fetch is uncached by default)

const ORIGIN = "https://missense-resolve.duckdns.org";
const ORIGIN_HOST = new URL(ORIGIN).host;

export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        // Local diagnostics on the worker itself.
        if (url.pathname === "/__edge/health") {
            return Response.json({
                ok: true,
                edgeColo: request.cf?.colo ?? "unknown",
                origin: ORIGIN,
                testedAt: new Date().toISOString(),
            });
        }

        if (url.pathname.startsWith("/internal/")) {
            return new Response("Not Found", { status: 404 });
        }

        const headers = new Headers(request.headers);

        // Make the request look like it came straight from the origin host, so
        // server-side Origin/Referer checks (ALLOWED_ORIGINS, CSRF) still pass.
        // Cookies remain scoped to this workers.dev host (host-only), which is fine.
        const originHeader = headers.get("origin");
        if (originHeader) headers.set("origin", ORIGIN);
        const referer = headers.get("referer");
        if (referer) headers.set("referer", referer.replace(url.origin, ORIGIN));
        headers.set("x-forwarded-host", url.host);
        headers.set("x-forwarded-proto", "https");

        // Tell the app the visitor's own address, so its sign-in limit counts one visitor and not everyone
        // behind Cloudflare. The shared secret proves the address comes from this Worker. Values a visitor
        // sent in these two headers are always removed first.
        headers.delete("x-edge-client-ip");
        headers.delete("x-edge-auth");
        const clientIp = request.headers.get("cf-connecting-ip");
        if (clientIp && env.EDGE_SHARED_SECRET) {
            headers.set("x-edge-client-ip", clientIp);
            headers.set("x-edge-auth", env.EDGE_SHARED_SECRET);
        }

        // WebSocket / SSE long streams pass through as-is.
        const upstream = await fetch(ORIGIN + url.pathname + url.search, {
            method: request.method,
            headers,
            body: request.body,
            redirect: "manual", // let the browser follow relative redirects at the edge host
            duplex: "half",
        });

        return new Response(upstream.body, upstream);
    },
};
