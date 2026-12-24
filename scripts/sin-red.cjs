/**
 * Se carga antes de cada prueba (`scripts/probar.mjs`): solo deja conectar con esta
 * misma máquina. Así ninguna prueba puede tocar el Sheet, WhatsApp, Supabase ni
 * mandar un correo, aunque alguien la escriba mal (24-12-2026).
 */
const net = require("node:net");
const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0", "::", ""]);
const conectar = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof o === "object" && o !== null ? (o.path ? "" : String(o.host ?? "")) : typeof args[1] === "string" ? args[1] : "";
  if (!LOCAL.has(host.replace(/^\[|\]$/g, ""))) {
    const err = new Error(`[sin-red] prueba intentando conectar con ${host}`);
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return conectar.apply(this, args);
};
