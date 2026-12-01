import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: false,
  // The e2e production build goes elsewhere so it never replaces a normal one.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  // Always defined, so builds without it inline '' and drop the hooks' code.
  env: { NEXT_PUBLIC_E2E_HOOKS: process.env.NEXT_PUBLIC_E2E_HOOKS ?? '' },
};

export default nextConfig;
