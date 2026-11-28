import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

// Permite que `next dev` vea los bindings de Wrangler (.dev.vars) como process.env.
initOpenNextCloudflareForDev();

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  async redirects() {
    return [
      { source: "/negocio", destination: "/samjuro", permanent: false },
      { source: "/negocio/recuperar", destination: "/samjuro/recuperar", permanent: false },
    ];
  },
};

export default nextConfig;
