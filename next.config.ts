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
  serverExternalPackages: ["typescript", "web-tree-sitter", "tree-sitter-java"],
  outputFileTracingIncludes: {
    "/*": [
      "./src/lib/analysis/typescript-parser-worker.cjs",
      "./src/lib/analysis/typescript-parser-core.cjs",
      "./node_modules/typescript/**/*",
      "./src/lib/logic/java-parser-core.cjs",
      "./src/lib/logic/java-spring-core.cjs",
      "./src/lib/logic/java-parser-limits.cjs",
      "./src/lib/logic/java-parser-client.cjs",
      "./src/lib/logic/java-parser-worker.cjs",
      "./node_modules/web-tree-sitter/package.json",
      "./node_modules/web-tree-sitter/LICENSE",
      "./node_modules/web-tree-sitter/web-tree-sitter.cjs",
      "./node_modules/web-tree-sitter/web-tree-sitter.wasm",
      "./node_modules/tree-sitter-java/package.json",
      "./node_modules/tree-sitter-java/LICENSE",
      "./node_modules/tree-sitter-java/tree-sitter-java.wasm",
    ],
  },
};

export default nextConfig;
