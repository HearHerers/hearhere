import type { NextConfig } from "next";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The streaming AudioWorklet is a static file loaded by URL, so browsers (and
// CDNs: Cloudflare serves /public with a 4h max-age) can keep an old copy after a
// deploy while the hashed JS bundle is new — mixing message protocols. Version
// its URL by content so the two always change together (#140).
const ringPlayerVersion = createHash("sha256")
  .update(readFileSync(join(process.cwd(), "public/worklets/ring-player.js")))
  .digest("hex")
  .slice(0, 12);

const nextConfig: NextConfig = {
  reactCompiler: true,
  env: {
    NEXT_PUBLIC_RING_PLAYER_VERSION: ringPlayerVersion,
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "i.scdn.co",
      },
      {
        protocol: "https",
        hostname: "is1-ssl.mzstatic.com",
      },
      {
        protocol: "https",
        hostname: "lastfm.freetls.fastly.net",
      },
      {
        protocol: "https",
        hostname: "static.qobuz.com",
      },
      {
        protocol: "https",
        hostname: "i.ytimg.com",
      },
    ],
  },
  // This is required to support PostHog trailing slash API requests
  skipTrailingSlashRedirect: true,
  allowedDevOrigins: ["local.beatsync.gg"],
};

export default nextConfig;
