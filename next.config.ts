import type { NextConfig } from "next";

// `pnpm dev` opened from another host name (the presenting laptop, a tailnet name) is refused its dev resources
// unless that origin is listed here; the page then never hydrates. Add names with DEV_ORIGINS=host1,host2.
const devOrigins = ["127.0.0.1", "myy", "nipsu", "chili", "*.ts.net", "*.local", "192.168.*.*", "10.*.*.*", "100.*.*.*", ...(process.env.DEV_ORIGINS?.split(",").map((s) => s.trim()).filter(Boolean) ?? [])];

const nextConfig: NextConfig = {
  serverExternalPackages: ["better-sqlite3"],
  turbopack: { root: import.meta.dirname },
  allowedDevOrigins: devOrigins,
  // The dev badge sat on top of the screen's bottom-left corner.
  devIndicators: false,
  // The workstation is a static page under public/; /workstation serves it.
  async rewrites() {
    return [{ source: "/workstation", destination: "/workstation/index.html" }];
  },
};

export default nextConfig;
