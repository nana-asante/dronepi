// Only report state transitions to the local relay. Never send text or frames.
export function reportState(state) {
  if (!["localhost", "127.0.0.1"].includes(globalThis.location?.hostname)) return;
  fetch("/_f450/event", {method: "POST", body: state, keepalive: true}).catch(() => {});
}
