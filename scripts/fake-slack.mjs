/** A stand-in for Slack's Web API and Socket Mode connection. */
export function fakeSlack(users = { "ada@example.com": "U-ADA", "bob@example.com": "U-BOB" }, beforePost) {
  const calls = [];
  const sockets = [];
  let sent = 0;
  return {
    calls, sockets,
    named: (method) => calls.filter((call) => call.method === method),
    async request(url, init) {
      const method = String(url).split("/").pop();
      const args = Object.fromEntries(new URLSearchParams(init.body ?? ""));
      calls.push({ method, token: init.headers.Authorization.replace("Bearer ", ""), args });
      const reply = (body) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
      if (method === "apps.connections.open") return reply({ ok: true, url: "wss://slack.test/socket" });
      if (method === "users.lookupByEmail") {
        const id = users[args.email];
        return reply(id ? { ok: true, user: { id } } : { ok: false, error: "users_not_found" });
      }
      if (method === "chat.postMessage") {
        const channel = `D-${args.channel}`;
        const ts = String(++sent);
        Object.assign(calls.at(-1), { channel, ts });
        if (beforePost) await beforePost(args);
        return reply({ ok: true, channel, ts });
      }
      return reply({ ok: true });
    },
    socket(url) {
      const socket = { url, sent: [], closed: false, send(data) { this.sent.push(JSON.parse(data)); }, close() { this.closed = true; } };
      sockets.push(socket);
      return socket;
    },
    /** Deliver a button click the way Slack does over Socket Mode. */
    click(message, action, user) {
      const buttons = JSON.parse(message.args.blocks).find(({ type }) => type === "actions").elements;
      const button = buttons.find(({ action_id }) => action_id === action);
      sockets.at(-1).onmessage({ data: JSON.stringify({
        envelope_id: "envelope-1", type: "interactive",
        payload: {
          type: "block_actions", user: { id: user },
          container: { channel_id: message.channel, message_ts: message.ts },
          actions: [{ action_id: button.action_id, value: button.value }],
        },
      }) });
    },
  };
}
