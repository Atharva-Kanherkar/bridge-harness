import { isDeepStrictEqual } from "node:util";

export function createDirectCall({ exactAction, request, writeFrame }) {
  let used = false;
  return async function handle(frame) {
    const id = typeof frame?.id === "string" && frame.id ? frame.id : null;
    const refuse = (error) => writeFrame({ type: "mcp_call_result", id, ok: false, error });
    if (!id) return refuse("a direct call needs an id");
    if (!exactAction) return refuse("this launch carries no approved call");
    if (used) return refuse("the approved call was already used");
    if (frame.tool !== exactAction.tool || !isDeepStrictEqual(frame.arguments, exactAction.arguments)) {
      return refuse("this call does not match the approved destination and payload");
    }
    used = true;
    let response;
    try {
      response = await request({
        subtype: "mcp_call",
        tool: exactAction.tool,
        arguments: exactAction.arguments,
        check_permissions: true,
        result_not_for_model: true,
      });
    } catch (error) {
      return refuse(String(error?.message ?? error));
    }
    const result = response?.response;
    if (!result || typeof result !== "object") return refuse("the harness returned no tool result");
    return writeFrame({ type: "mcp_call_result", id, ok: true, result });
  };
}
