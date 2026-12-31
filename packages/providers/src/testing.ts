/**
 * Script text for a stand-in CLI: `mcpCall(url, token, name, input)` calls one tool over MCP the
 * way a real CLI does, initializing first, and resolves to the tool's text.
 */
export const MCP_CALL = `
const mcpCall = async (url, token, name, input) => {
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json",
        accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error("MCP " + method + " answered " + res.status + " " + text);
    const json = text.startsWith("{") ? text : text.split("\\n").find((l) => l.startsWith("data: ")).slice(6);
    return JSON.parse(json).result;
  };
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
  const result = await rpc("tools/call", { name, arguments: input });
  return (result.isError ? "error: " : "ok: ") + result.content[0].text;
};
`;
