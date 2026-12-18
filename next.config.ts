import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      ],
    }];
  },
  serverExternalPackages: ["typescript"],
  outputFileTracingIncludes: {
    "/*": [
      "./src/lib/analysis/typescript-parser-worker.cjs",
      "./src/lib/analysis/typescript-parser-core.cjs",
      "./node_modules/typescript/**/*",
    ],
  },
};

export default nextConfig;
