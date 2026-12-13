import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    agentUpgrade: "latest",
  },

  // Cache-Control and Vary rules live in vercel.json: see AGENTS.md. Security headers live here so
  // that next start serves them too. CSP is frame-ancestors only: a script or style policy could
  // break hydration, analytics or the shader. clipboard-write stays on for the copy buttons.
  headers: async () => [
    {
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        {
          key: "Permissions-Policy",
          value:
            "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), midi=(), display-capture=()",
        },
      ],
    },
  ],

  // The .md siblings. afterFiles so a real file in public/ is never shadowed; here because
  // src/proxy.ts skips dotted paths. Deepest real route is two segments; the third is headroom.
  rewrites: async () => ({
    beforeFiles: [],
    afterFiles: [
      { source: "/index.md", destination: "/md" },
      { source: "/:a.md", destination: "/md/:a" },
      { source: "/:a/:b.md", destination: "/md/:a/:b" },
      { source: "/:a/:b/:c.md", destination: "/md/:a/:b/:c" },
    ],
    fallback: [],
  }),
};

export default nextConfig;
