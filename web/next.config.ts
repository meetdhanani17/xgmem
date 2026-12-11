import type { NextConfig } from "next";

const config: NextConfig = {
  experimental: {
    // Document uploads go through a server action: up to 10 MB of file plus form overhead.
    serverActions: { bodySizeLimit: "11mb" },
  },
};

export default config;
