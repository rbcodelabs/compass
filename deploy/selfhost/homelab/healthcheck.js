// Container health check for the app (mounted at /healthcheck.js by the Quadlet unit): exit 0 only if /api/health answers 2xx.
fetch("http://127.0.0.1:3000/api/health", { signal: AbortSignal.timeout(10000) })
  .then((response) => process.exit(response.ok ? 0 : 1))
  .catch(() => process.exit(1))
