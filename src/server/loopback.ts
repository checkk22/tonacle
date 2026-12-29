const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** Serve only accepts loopback bind addresses. */
export function assertLoopbackHost(host: string): void {
  const normalized = host.trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(
      `refusing non-loopback http host: ${host} (allowed: 127.0.0.1, ::1, localhost)`,
    );
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

/** Allowed Host header values for the bound loopback listener (port-agnostic check separately). */
export function allowedHostHeaders(port: number): string[] {
  return [
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
    "127.0.0.1",
    "localhost",
    "[::1]",
  ];
}

export function allowedOrigins(port: number): string[] {
  return [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ];
}
