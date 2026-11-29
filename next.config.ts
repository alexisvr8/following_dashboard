import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Build autocontenido solo para Docker (`NEXT_OUTPUT=standalone`); en el Mac se usa `next start`.
  output: process.env.NEXT_OUTPUT === "standalone" ? "standalone" : undefined,
  // Abajo a la izquierda tapaba el botón Enviar del redactor de la cuenta.
  devIndicators: { position: "bottom-right" },
  // `pnpm dev` desde otro equipo de la red local (tablet): sin esto Next bloquea el HMR y los recursos de dev.
  allowedDevOrigins: ["192.168.*.*"],
  // Router Cache del navegador: una página/cuenta visitada hace < 2 min se muestra desde memoria al volver.
  // Siempre fresco igual: cada mutación y cada sync nueva (SyncStatus) hacen `router.refresh()`, que lo invalida.
  experimental: { staleTimes: { dynamic: 120 }, agentUpgrade: "security" },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
