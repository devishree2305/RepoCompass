import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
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
