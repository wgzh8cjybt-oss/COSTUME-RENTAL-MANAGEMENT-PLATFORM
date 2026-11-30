import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["pg", "@prisma/adapter-pg", "onnxruntime-node", "sharp"],
  poweredByHeader: false,
};

export default nextConfig;
