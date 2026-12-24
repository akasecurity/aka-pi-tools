// Guard for Pi: a thin adapter around guard-core (lib/guard-core.js). It decides nothing itself.
// A throw in tool_call blocks the call, so every error here fails closed.
const NAME = "aka-pi-tools";
const isShell = (tool) => tool === "bash";
const isMcp = (tool) => tool.startsWith("mcp__");

export default async function (pi) {
  // Kept, not thrown: Pi goes on without an extension that fails to load.
  let core, broken;
  const kept = new Map(); // by the id of a call: the copies made before it
  try {
    core = await import("../lib/guard-core.js");
    if (typeof core.evaluateBash !== "function" || typeof core.evaluateMcpInput !== "function") throw new Error("it is incomplete");
  } catch (e) {
    broken = e;
  }

  pi.on("tool_call", async ({ toolName: tool, toolCallId, input }, ctx) => {
    if (!isShell(tool) && !isMcp(tool)) return;
    if (broken) throw new Error(`${NAME} could not load its rules (${broken.message}), so this call is blocked`);
    if (isShell(tool) && typeof input?.command !== "string") throw new Error(`${NAME}: the shell call has no command to check, so it is blocked`);
    // Commands of the user's own that only take a text, such as "mytool send, notes add".
    const textCommands = (process.env.CT_TEXT_COMMANDS ?? "").split(",");
    const decision = isShell(tool) ? core.evaluateBash(input.command, { textCommands }) : core.evaluateMcpInput(tool, input);
    if (decision.kind === "block") return { block: true, reason: `${NAME} blocked this call: ${decision.reason}` };
    if (decision.kind !== "allow") throw new Error(`${NAME}: guard-core gave an unknown answer (${decision.kind}), so this call is blocked`);
    // No trufflehog is a normal install, not news on every command.
    const notices = decision.notices.filter((n) => n.reason !== "not-installed").map((n) => n.message);
    if (notices.length && ctx.hasUI) ctx.ui.notify(`${NAME}: ${notices.join("; ")}`, "warning");
    // Work that git has not saved is copied before the command throws it away. The agent is told in the output.
    let copies = [];
    try { if (isShell(tool)) copies = core.keepUnsavedWork(input.command, ctx.cwd); } catch {} // no copy is no reason to block
    if (kept.size > 100) kept.clear(); // of calls that never came back
    if (copies.length) kept.set(toolCallId, copies.map((n) => `${NAME}: ${n.message}`));
  });

  // Every tool: a secret met by accident is as likely in a file or a search as in the output of a command.
  pi.on("tool_result", async ({ toolName: tool, toolCallId, input, content, structuredContent }, ctx) => {
    if (broken) return;
    // No note for a value that the model wrote itself, or beside an image, which nobody looked into.
    const options = { note: (content ?? []).every((part) => part.type === "text"), input, maxChars: Infinity };
    const structured = core.redactValue(structuredContent, undefined, options);
    let count = 0;
    const cleaned = (content ?? []).map((part) => {
      if (part.type !== "text") return part;
      const r = core.redactText(part.text, undefined, { ...options, note: options.note && !structured.truncatedScan });
      count += r.count;
      return r.count ? { ...part, text: r.text } : part;
    });
    if (structured.truncatedScan && ctx.hasUI) ctx.ui.notify(`${NAME}: the output of ${tool} was nested too deeply to check for secrets in full`, "warning");
    for (const note of kept.get(toolCallId) ?? []) { cleaned.push({ type: "text", text: note }); count++; }
    kept.delete(toolCallId);
    // Both together: Pi drops the structured output when only `content` comes back.
    if (count + structured.count) return { content: cleaned, structuredContent: structured.value };
  });
}
