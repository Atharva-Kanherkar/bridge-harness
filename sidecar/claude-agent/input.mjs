export function userContentBlocks(frame) {
  const content = frame?.message?.content;
  const blocks = Array.isArray(content) && content.length > 0
    ? content
    : [{ type: "text", text: typeof content === "string" ? content : "" }];
  const blank = blocks.every((part) => part?.type === "text" && !part?.text);
  return blank ? null : blocks;
}
