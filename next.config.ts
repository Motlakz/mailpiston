import type { NextConfig } from "next";

const development = process.env.NODE_ENV === "development";

/**
 * What our own pages may load.
 *
 * Inline scripts stay allowed: Next streams its page data through them, and the
 * alternative is a nonce, which would make every static page render per request.
 * What this does stop is a page loading code from, sending data to, or being
 * framed by anywhere else.
 *
 * Images are open because a message shown in the reading pane inherits this
 * policy, and "Show pictures" has to be able to load what the sender linked.
 * The message's own, stricter policy is in `components/mail/email-body.tsx`.
 */
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${development ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  `connect-src 'self'${development ? " ws:" : ""}`,
  "frame-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  poweredByHeader: false,
  experimental: {
    // Going back to a page seen in the last 30 seconds reuses it instead of
    // rendering it again. Every write calls router.refresh(), which clears it.
    staleTimes: { dynamic: 30 },
  },
  async headers() {
    return [
      {
        // Pages only. API responses are not documents, and a stored attachment
        // served from there carries a policy stricter than this one.
        source: "/((?!api/).*)",
        headers: [
          { key: "Content-Security-Policy", value: contentSecurityPolicy },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
