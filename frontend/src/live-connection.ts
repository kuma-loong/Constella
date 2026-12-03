// Each connection owns its listeners; retired sockets can never publish stale data.
export function connectLive(options: {
  message: (data: string) => void;
  state: (state: "connecting" | "live" | "offline" | "error") => void;
  // HTTP can distinguish an expired Access session from an opaque WS handshake failure.
  recover: (manual: boolean) => Promise<boolean | void> | boolean | void;
  refresh?: (manual: boolean) => void;
  interval: () => number;
}) {
  let socket: WebSocket | null = null;
  let reconnectTimer = 0;
  let stopped = false;
  let blocked = false;
  let failures = 0;
  let lastMessage = Date.now();
  let lastCheck = Date.now();
  let lastResume = -Infinity;
  let received = false;
  let recovery: Promise<void> | null = null;
  let invalidMessage = false;
  const available = () => !stopped && !blocked && !document.hidden && navigator.onLine;

  function retire() {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    const old = socket;
    socket = null;
    old?.close();
  }
  function schedule(code = 1006) {
    retire();
    options.state("offline");
    if (!available()) return;
    const delay = code === 4403 ? 30_000 : Math.min(30_000, 1200 * 2 ** Math.min(failures++, 5));
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = 0;
      connect();
      void probe(false);
    }, delay);
  }
  function connect() {
    if (!available() || socket) return;
    lastMessage = Date.now();
    received = false;
    invalidMessage = false;
    const protocol = location.protocol === "https:" ? "wss" : "ws";
    const query = typeof DecompressionStream === "function" ? "?encoding=gzip&mode=delta" : "?mode=delta";
    const current = new WebSocket(`${protocol}://${location.host}/ws/cluster${query}`);
    socket = current;
    const active = () => !stopped && socket === current;
    options.state("connecting");
    let latestFrame = 0;
    let deliveredFrame = 0;
    current.addEventListener("message", async event => {
      if (!active() || !available()) return;
      lastMessage = Date.now();
      const frame = ++latestFrame;
      try {
        // An older manager still sends text when a client requests gzip.
        const text = typeof event.data === "string" ? event.data : await new Response(
          (event.data as Blob).stream().pipeThrough(new DecompressionStream("gzip")),
        ).text();
        if (!active() || !available() || frame < deliveredFrame) return;
        deliveredFrame = frame;
        options.message(text);
        received = true;
        invalidMessage = false;
        failures = 0;
        options.state("live");
      } catch {
        if (!active() || frame < deliveredFrame) return;
        options.state("error");
        if (!invalidMessage) void probe(false);
        invalidMessage = true;
      }
    });
    current.addEventListener("close", event => {
      if (active()) schedule(event.code);
    });
    current.addEventListener("error", () => {
      if (active()) schedule();
    });
  }
  function probe(manual: boolean) {
    if (recovery && !manual) return recovery;
    // Automatic probes share work; manual refresh replaces the pending HTTP request.
    const current = Promise.resolve().then(() => {
      if (stopped || recovery !== current) return;
      return options.recover(manual);
    }).then(result => {
      if (stopped || recovery !== current) return;
      if (result === false) {
        blocked = true;
        retire();
        options.state("offline");
      }
    }).catch(() => {
      // HTTP transport errors must not gate the independent WebSocket retry loop.
    }).finally(() => { if (recovery === current) recovery = null; });
    recovery = current;
    return recovery;
  }
  function resume(manual: boolean) {
    if (manual) blocked = false;
    if (!available()) return;
    const now = Date.now();
    if (!manual && now - lastResume < 1000) return;
    lastResume = lastCheck = now;
    // A manual data refresh must not interrupt a healthy socket/slow handshake.
    if (!manual) retire();
    window.clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    connect();
    options.refresh?.(manual);
    void probe(manual);
  }
  const recover = () => resume(false);
  function visibility() {
    if (document.hidden) retire();
    else recover();
  }
  function offline() {
    retire();
    options.state("offline");
  }
  function check() {
    const now = Date.now();
    const slept = now - lastCheck > 10_000;
    lastCheck = now;
    if (!available()) return;
    if (slept) { recover(); return; }
    if (reconnectTimer) return;
    // A tunnel handshake has its own deadline, independent of telemetry cadence.
    const timeout = received ? Math.max(15_000, options.interval() * 3000) : 30_000;
    if (socket && now - lastMessage > timeout) schedule();
    else if (!socket) schedule();
  }
  const timer = window.setInterval(check, 3000);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("online", recover);
  window.addEventListener("offline", offline);
  window.addEventListener("focus", check);
  window.addEventListener("pageshow", check);
  connect();
  return {
    recover: () => resume(true),
    dispose() {
      stopped = true;
      retire();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", recover);
      window.removeEventListener("offline", offline);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
    },
  };
}
