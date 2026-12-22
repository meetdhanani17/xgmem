import type { NextConfig } from "next";

const config: NextConfig = {
  experimental: {
    // Document uploads go through a server action: up to 10 MB of file plus form overhead (FLASHMEMORY_UPLOAD_MAX_MB;
    // on Vercel the platform's own 4.5 MB request limit applies first, hence the default of 4).
    serverActions: { bodySizeLimit: "11mb" },
  },
};

export default config;
