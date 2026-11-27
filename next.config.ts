import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    // Keep a page's render in the client router cache for 5 minutes, so
    // moving between tabs doesn't wait on the server or flash a skeleton
    // whenever more than a few seconds have passed. A write still purges this
    // (revalidatePath in every server action), and FreshnessWatcher covers
    // the other person's changes.
    staleTimes: { dynamic: 300, static: 300 },
  },
};

export default nextConfig;
