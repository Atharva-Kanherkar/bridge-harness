import { describe, expect, it } from "vitest";
import { appendAgentEventBatch } from "./agentEvents";
import { answeredPending, attachedWindowLabels, attachmentUris, compactionReasonLabel, delegationChildSessionId, deliveryNotes, undeliveredPending, userTurnWatermark, delegationFacet, foldWorkerDelegations, isInternalCompactionEnvelope, itemIdentity, mergeConversationProjections, projectSessionConversation, reasoningDisplayText, reduceConversation, selectActiveBranch, toolCallDisplay, workerResultSummary, type ConversationItem } from "./conversation";
import type { AgentEvent, SessionEntry } from "./types";
import { asWireKind } from "./transcript/wire";

const event = (id:number,kind:string,overrides:Partial<AgentEvent>={}):AgentEvent => ({ id,sessionId:"s",sequence:id,protocolVersion:1,kind:asWireKind(kind),itemId:null,role:null,status:null,title:null,text:null,data:{},providerMeta:{},createdAt:"now",...overrides });
const entry = (id:string,parentEntryId:string|null,kind:string,payload:Record<string,unknown>={},sequence=Number(id.replace(/\D/g,""))||1,overrides:Partial<SessionEntry>={}):SessionEntry => ({ id,sessionId:"s",parentEntryId,sequence,semanticSchemaVersion:2,kind,payload,providerEventId:null,contextVisibility:"eligible",tokenEstimate:null,createdAt:"now",...overrides });

describe("normalized conversation reducer",()=>{
  it("folds a restart-recovered canonical result into its worker panel", () => {
    const items = projectSessionConversation([
      entry("e1", null, "delegation.spawned", { text: "Review the code", data: { childSessionId: "child" } }),
      entry("e2", "e1", "worker.result", { childSessionId: "child", status: "failed", summary: "Worker process ended when Bridge restarted" }),
    ], "e2");
    expect(delegationFacet(items[1])).toBe("result");
    expect(items[1].text).toBe("Worker process ended when Bridge restarted");
    expect(foldWorkerDelegations(items)).toHaveLength(1);
  });

  it("assembles streaming assistant messages",()=>{const items=reduceConversation([event(1,"message.delta",{itemId:"m",role:"assistant",text:"hel"}),event(2,"message.delta",{itemId:"m",role:"assistant",text:"lo"}),event(3,"message.completed",{itemId:"m",role:"assistant",text:"hello",status:"completed"})]);expect(items).toHaveLength(1);expect(items[0].text).toBe("hello");expect(items[0].status).toBe("completed");});
  it("tracks approval resolution by normalized event id",()=>{const items=reduceConversation([event(7,"approval.requested",{title:"Approve command",status:"pending"}),event(8,"approval.resolved",{data:{requestEventId:7,decision:"accept"}})]);expect(items[0].type).toBe("approval");expect(items[0].status).toBe("accept");});
  it("keeps permissions and questions as distinct interaction types",()=>{
    const items=reduceConversation([
      event(7,"permission.requested",{title:"Run command",status:"pending",data:{actions:[{decision:"accept",label:"Allow once"}]}}),
      event(8,"permission.resolving",{status:"settling",data:{requestEventId:7,resolvedBy:"policy",reason:"Auto-approve provider permissions"}}),
      event(9,"question.requested",{title:"Choose target",status:"pending",data:{questions:[{id:"target",question:"Which target?"}]}}),
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({type:"permission",status:"settling",data:{resolvedBy:"policy"}});
    expect(items[1]).toMatchObject({type:"question",status:"pending"});
  });
  it("ignores unknown provider events without losing following items",()=>{const items=reduceConversation([event(1,"provider.unknown"),event(2,"message.completed",{itemId:"m",role:"assistant",text:"safe"})]);expect(items).toHaveLength(1);expect(items[0].text).toBe("safe");});
  it("reduces a tool lifecycle and streams command output",()=>{const items=reduceConversation([event(1,"command.started",{itemId:"c",title:"bun test",status:"inProgress",data:{type:"commandExecution"}}),event(2,"command.output_delta",{itemId:"c",text:"pass 1\n",status:"inProgress"}),event(3,"command.output_delta",{itemId:"c",text:"pass 2\n",status:"inProgress"}),event(4,"command.completed",{itemId:"c",title:"bun test",status:"completed",data:{type:"commandExecution",aggregatedOutput:"pass 1\npass 2\n"}})]);expect(items).toHaveLength(1);expect(items[0].status).toBe("completed");expect(items[0].data.aggregatedOutput).toContain("pass 2");});
  it("renders delegation spawn and result as delegation items",()=>{const items=reduceConversation([event(1,"delegation.spawned",{itemId:"spawn-x",role:"system",title:"Delegated to Claude · Fable",text:"do it",data:{model:"fable",modelLabel:"Fable",effort:"high",childSessionId:"x"}}),event(2,"delegation.result",{itemId:"result-x",role:"system",title:"Worker result",text:"done",data:{childSessionId:"x",delivered:true}})]);expect(items).toHaveLength(2);expect(items[0].type).toBe("delegation");expect(items[1].type).toBe("delegation");});
  it("ignores empty reasoning and empty message shells",()=>{
    const items=reduceConversation([
      event(1,"reasoning.delta",{itemId:"r",text:""}),
      event(2,"reasoning.completed",{itemId:"r",text:"",status:"completed"}),
      event(3,"message.delta",{itemId:"m",role:"assistant",text:"Hi"}),
      event(4,"message.completed",{itemId:"m",role:"assistant",text:"Hi there",status:"completed"})
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].text).toBe("Hi there");
  });
  it("anchors sequence-0 transient frames where they streamed, not above the turn",()=>{
    // Only persisted frames carry a forest sequence; deltas arrive with 0.
    // Sorting on that zero used to pull every streamed bubble above every
    // durably sequenced tool card, burying the reply at the top of the turn.
    const items=reduceConversation([
      event(0,"message.delta",{sequence:0,itemId:"m1",role:"assistant",status:"streaming",text:"Let me check the store."}),
      event(41,"tool.started",{itemId:"t1",title:"sqlite3 query",status:"inProgress"}),
      event(42,"tool.completed",{itemId:"t1",title:"sqlite3 query",status:"completed"}),
      event(0,"message.delta",{sequence:0,itemId:"m2",role:"assistant",status:"streaming",text:"Found it."}),
      event(43,"message.completed",{itemId:"m2",role:"assistant",status:"completed",text:"Found it."}),
    ]);
    expect(items.map(item=>[item.type,item.text||item.title])).toEqual([
      ["message","Let me check the store."],
      ["activity","sqlite3 query"],
      ["message","Found it."],
    ]);
  });
  it("anchors a straddling assistant reply before persisted frames that interleaved while a later chunk merged in",()=>{
    let buffer: AgentEvent[] = [];
    buffer = appendAgentEventBatch(buffer, [event(1,"user.message",{sequence:1,role:"user",status:"completed",text:"check the store"})]);
    buffer = appendAgentEventBatch(buffer, [event(0,"message.delta",{sequence:0,itemId:"m1",role:"assistant",status:"streaming",text:"Let me check the store."})]);
    buffer = appendAgentEventBatch(buffer, [event(41,"tool.started",{sequence:41,itemId:"t1",title:"sqlite3 query",status:"inProgress"})]);
    buffer = appendAgentEventBatch(buffer, [event(42,"tool.completed",{sequence:42,itemId:"t1",title:"sqlite3 query",status:"completed"})]);
    buffer = appendAgentEventBatch(buffer, [event(0,"message.delta",{sequence:0,itemId:"m1",role:"assistant",status:"streaming",text:" Found it."})]);
    buffer = appendAgentEventBatch(buffer, [event(43,"message.completed",{sequence:43,itemId:"m1",role:"assistant",status:"completed",text:"Let me check the store. Found it."})]);
    const items = reduceConversation(buffer);
    expect(items.map(item=>[item.type,item.text||item.title])).toEqual([
      ["message","check the store"],
      ["message","Let me check the store. Found it."],
      ["activity","sqlite3 query"],
    ]);
  });
  it("keeps an unanchored live window after history until a durable frame arrives",()=>{
    // A reload mid-turn reopens the subscription with nothing persisted yet in
    // the window. Those frames must not claim sequence 0 — the merge with the
    // durable projection would hoist them above the whole transcript.
    const streaming=reduceConversation([
      event(0,"message.delta",{sequence:0,itemId:"m",role:"assistant",status:"streaming",text:"Still going."}),
    ]);
    expect(streaming[0].sequence).toBeGreaterThan(1_000_000);
    const anchored=reduceConversation([
      event(0,"message.delta",{sequence:0,itemId:"m",role:"assistant",status:"streaming",text:"Still going."}),
      event(90,"tool.started",{itemId:"t9",title:"bun test",status:"inProgress"}),
    ]);
    expect(anchored.map(item=>item.type)).toEqual(["message","activity"]);
    expect(anchored[0].sequence).toBeLessThan(90);
  });
  it("hides worker result blocks without mutating raw events",()=>{
    const raw = "Finished the work.\n```bridge-worker-result\n{\"schemaVersion\":1,\"status\":\"completed\"}\n```\nReview the summary.";
    const source = event(1,"message.completed",{itemId:"worker-result",role:"assistant",text:raw,status:"completed"});
    const items = reduceConversation([source]);
    expect(items).toHaveLength(1);
    expect(items[0].text).toBe("Finished the work.\nReview the summary.");
    expect(items[0].text).not.toContain("bridge-worker-result");
    expect(source.text).toBe(raw);
  });
  it("strips any bridge fence on both live and durable paths",()=>{
    const raw = "Delegating now.\n```bridge-delegate\n{\"role\":\"implementation\"}\n```\nWatch the panel.";
    const live = reduceConversation([event(1,"message.completed",{itemId:"m",role:"assistant",text:raw,status:"completed"})]);
    const durable = projectSessionConversation([entry("e1",null,"assistant.message",{text:raw,role:"assistant"},1)],"e1");
    expect(live[0].text).toBe("Delegating now.\nWatch the panel.");
    expect(durable[0].text).toBe("Delegating now.\nWatch the panel.");
  });
  it("coalesces Codex summary-only reasoning into the same card",()=>{
    const items = reduceConversation([
      event(1,"reasoning.started",{itemId:"r",text:"",status:"inProgress"}),
      event(2,"reasoning.completed",{itemId:"r",text:"",status:"completed",data:{summary:"the rest of the thought"}}),
    ]);
    expect(items[0].text).toBe("the rest of the thought");
  });
  it("shares a stable identity across live and durable twins",()=>{
    const live = reduceConversation([event(9,"command.started",{itemId:"tool-1",status:"inProgress",data:{}})])[0];
    const durable = projectSessionConversation([entry("e1",null,"command.started",{itemId:"tool-1",status:"inProgress"},1)],"e1")[0];
    expect(live.data.itemId).toBeUndefined();
    expect(itemIdentity(live)).toBe("tool-1");
    expect(itemIdentity(durable)).toBe("tool-1");
    expect(live.identity).toBe(durable.identity);
    expect(live.eventId).not.toBe(durable.eventId);
  });
  it("draws one permission card when its live frame and stored entry both exist",()=>{
    // Claude sends the request under the tool's own item id, and the stored
    // payload carries that id at its top level while the live frame keeps it on
    // the envelope. Both have to land on the same identity, and neither on the
    // tool row's.
    const data = { requestId: "root-permission-1", command: "git status", interactionKind: "permission" };
    const live = reduceConversation([
      event(40,"tool.started",{itemId:"toolu_1",status:"inProgress",data:{tool_name:"Bash"}}),
      event(41,"permission.requested",{itemId:"toolu_1",title:"Run this command?",status:"settling",text:"git status",data}),
    ]);
    const durable = projectSessionConversation([
      entry("e8",null,"tool.started",{itemId:"toolu_1",status:"inProgress",data:{tool_name:"Bash"}},8),
      entry("e9","e8","permission.requested",{itemId:"toolu_1",title:"Run this command?",status:"settling",text:"git status",data},9),
    ], "e9");
    const merged = mergeConversationProjections(durable, live);
    expect(merged.filter(item => item.type === "permission")).toHaveLength(1);
    expect(merged.filter(item => item.type === "activity")).toHaveLength(1);
    const permission = merged.find(item => item.type === "permission")!;
    expect(permission.identity).not.toBe("toolu_1");
  });
  it("keeps two permissions apart when a restarted sidecar reuses a request id",()=>{
    const durable = projectSessionConversation([
      entry("e1",null,"permission.requested",{itemId:"toolu_1",title:"Run this command?",status:"allowed_once",data:{requestId:"root-permission-1"}},1),
    ], "e1");
    const live = reduceConversation([
      event(70,"permission.requested",{itemId:"toolu_2",title:"Run this command?",status:"pending",data:{requestId:"root-permission-1"}}),
    ]);
    expect(mergeConversationProjections(durable, live).filter(item => item.type === "permission")).toHaveLength(2);
  });
  it("folds unnamed streaming assistant chunks into the identified completion",()=>{
    const items = reduceConversation([
      event(0,"message.delta",{sequence:0,itemId:null,role:"assistant",status:"streaming",text:"Hi — "}),
      event(0,"message.delta",{sequence:0,itemId:null,role:"assistant",status:"streaming",text:"what would you like to work on in Bridge?"}),
      event(4,"message.completed",{itemId:"acp-message-1",role:"assistant",status:"completed",text:"Hi — what would you like to work on in Bridge?"}),
    ]);
    const assistant = items.filter(item => item.type === "message" && item.role === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0].text).toBe("Hi — what would you like to work on in Bridge?");
    expect(assistant[0].status).toBe("completed");
    expect(itemIdentity(assistant[0])).toBe("acp-message-1");
  });
  it("does not show the live unnamed stream beside its durable twin",()=>{
    const live = reduceConversation([
      event(0,"message.delta",{sequence:0,itemId:null,role:"assistant",status:"streaming",text:"Hi — what would you like to work on in Bridge?"}),
    ]);
    const durable = projectSessionConversation([
      entry("e2",null,"assistant.message",{itemId:"acp-message-1",text:"Hi — what would you like to work on in Bridge?",role:"assistant",status:"completed"},2),
    ], "e2");
    const merged = mergeConversationProjections(durable, live);
    const assistant = merged.filter(item => item.type === "message" && item.role !== "user");
    expect(assistant).toHaveLength(1);
    expect(assistant[0].text).toBe("Hi — what would you like to work on in Bridge?");
    expect(assistant[0].entryId).toBe("e2");
  });
  /**
   * One failure, read twice.
   *
   * An error frame carries no provider item id, so its live row keys on the
   * event id and its durable twin on the forest entry — ids from two different
   * spaces that can never agree. Once the forest caught up, every usage limit
   * and every sign-in failure was drawn a second time, which is how a single
   * exhausted provider came to look like a provider failing on a loop.
   */
  it("draws one failure once across the two projections",()=>{
    const text = "You've hit your usage limit. Try again at Sep 7th, 11:35 AM.";
    const live = reduceConversation([event(999,"error",{status:"failed",title:"Agent error",text,providerMeta:{adapter:"codex",bridgeEntryId:"e9"}})]);
    const durable = projectSessionConversation([
      entry("e9",null,"error",{title:"Agent error",text,status:"failed",providerMeta:{adapter:"codex"}},9),
    ], "e9");
    expect(live.filter(item=>item.type==="error")).toHaveLength(1);
    expect(durable.filter(item=>item.type==="error")).toHaveLength(1);
    const merged = mergeConversationProjections(durable, live).filter(item=>item.type==="error");
    expect(merged).toHaveLength(1);
    // The durable row is the survivor: it is the one the reader can branch from.
    expect(merged[0].entryId).toBe("e9");
    expect(merged[0].harness).toBe("codex");
  });
  it("keeps two distinct failures that happen to say the same thing",()=>{
    const text = "429 Too Many Requests";
    const live = reduceConversation([
      event(9,"error",{status:"failed",text,providerMeta:{bridgeEntryId:"e9"}}),
      event(11,"error",{status:"failed",text}),
    ]);
    const durable = projectSessionConversation([entry("e9",null,"error",{text,status:"failed"},9)], "e9");
    // One is the durable row's twin; the second retry is its own failure.
    expect(mergeConversationProjections(durable, live).filter(item=>item.type==="error")).toHaveLength(2);
  });
  /**
   * One harness compaction, read twice.
   *
   * A boundary has no item id either, so its live row was named by the event
   * and its stored row by the entry, and one compaction drew two dividers.
   */
  describe("a harness compaction across the two projections",()=>{
    const facts = { harness:"claude", trigger:"auto", preTokens:199_318, postTokens:18_246 };
    const compacted = (sequence:number, data:Record<string,unknown>, entryId?:string) =>
      event(sequence,"context.compacted",{status:"completed",title:"Context compacted",data,providerMeta:entryId ? {adapter:"claude",bridgeEntryId:entryId} : {adapter:"claude"}});
    const stored = (id:string, parent:string|null, sequence:number, data:Record<string,unknown>) =>
      entry(id,parent,"context.compacted",{status:"completed",title:"Context compacted",data},sequence);
    const dividers = (items:ConversationItem[]) => items.filter(item=>item.type==="context-compacted");

    it.each([["with token figures",facts],["without token figures",{harness:"codex"}]])("draws one divider %s",(_name,data)=>{
      const live = reduceConversation([compacted(185,data,"e185")]);
      const durable = projectSessionConversation([stored("e185",null,185,data)],"e185");
      expect(dividers(live)).toHaveLength(1);
      expect(dividers(durable)).toHaveLength(1);
      const merged = dividers(mergeConversationProjections(durable,live));
      expect(merged).toHaveLength(1);
      expect(merged[0].entryId).toBe("e185");
    });

    it("keeps two compactions that report the same figures",()=>{
      const live = reduceConversation([compacted(185,facts,"e185"),compacted(240,facts,"e240")]);
      const durable = projectSessionConversation([stored("e185",null,185,facts),stored("e240","e185",240,facts)],"e240");
      expect(dividers(mergeConversationProjections(durable,live)).map(item=>item.entryId)).toEqual(["e185","e240"]);
      // The second one is live only until the forest catches up.
      const behind = projectSessionConversation([stored("e185",null,185,facts)],"e185");
      expect(dividers(mergeConversationProjections(behind,live)).map(item=>item.entryId)).toEqual(["e185","e240"]);
    });
  });
  /**
   * Bridge's own bookkeeping, read twice: once replayed into the live window,
   * once from the forest. None of it has an item id, so the entry is its name.
   */
  it.each([
    ["compaction.requested",{reason:"manual"}],
    ["compaction.failed",{reason:"timed out",message:"It did not finish."}],
    ["compaction",{summary:"Saved the plan",reason:"manual",firstRetainedEntryId:"b"}],
    ["checkpoint",{summary:"Saved the plan",reason:"manual"}],
    ["branch.summary",{summary:"Kept the plan"}],
  ])("draws a stored %s once when the live window replays it",(kind,data)=>{
    const live = reduceConversation([event(41,kind,{data,providerMeta:{bridgeEntryId:"e41"}})]);
    const durable = projectSessionConversation([entry("e41",null,kind,data,41)],"e41");
    expect(durable).toHaveLength(1);
    expect(live).toHaveLength(1);
    expect(mergeConversationProjections(durable,live)).toHaveLength(1);
  });
  /**
   * One question, read twice.
   *
   * The live frame names the request (`requestId`) and the stored payload also
   * carries the tool id it is about (`itemId`), so the two copies used to get
   * different identities. Within three seconds of Claude asking, the forest
   * caught up and the merge drew a second card for the same question.
   */
  describe("an interaction across the two projections",()=>{
    const questionData = { tool_use_id:"toolu_q", tool_name:"AskUserQuestion", requestId:"root-permission-1", requestMethod:"claude.askUserQuestion", interactionKind:"question", questions:[{id:"0",question:"Which way?",options:[{label:"A"},{label:"B"}]}] };
    const toolData = { type:"tool_use", id:"toolu_q", name:"AskUserQuestion" };

    it("draws a question once, and not its tool call",()=>{
      const live = reduceConversation([
        event(12461,"question.requested",{itemId:"toolu_q",title:"Which way",status:"pending",data:questionData}),
        event(12463,"tool.started",{itemId:"toolu_q",title:"AskUserQuestion",status:"inProgress",data:toolData}),
      ]);
      const durable = projectSessionConversation([
        entry("e1",null,"question.requested",{itemId:"toolu_q",title:"Which way",status:"pending",data:questionData},12461),
        entry("e2","e1","tool.started",{itemId:"toolu_q",title:"AskUserQuestion",status:"inProgress",data:toolData},12463),
      ], "e2");
      const merged = mergeConversationProjections(durable, live);
      expect(merged.map(item=>item.type)).toEqual(["question"]);
      // The stored card survives: it is the one an answer after a reload finds.
      expect(merged[0]).toMatchObject({ entryId:"e1", eventId:12461 });
    });

    it("draws a permission once",()=>{
      const data = { tool_use_id:"toolu_p", tool_name:"Bash", requestId:"root-permission-2", interactionKind:"permission" };
      const live = reduceConversation([event(20,"permission.requested",{itemId:"toolu_p",title:"Run command",status:"pending",data})]);
      const durable = projectSessionConversation([entry("e20",null,"permission.requested",{itemId:"toolu_p",title:"Run command",status:"pending",data},20)], "e20");
      expect(mergeConversationProjections(durable, live).filter(item=>item.type==="permission")).toHaveLength(1);
    });

    it("keeps two questions whose request ids repeat after a restart",()=>{
      // Claude numbers requests per sidecar process, so a restarted chat asks
      // its next question as `root-permission-1` again.
      const older = entry("e5",null,"question.requested",{itemId:"toolu_old",title:"First",status:"answered",data:{...questionData,tool_use_id:"toolu_old"}},5);
      const durable = projectSessionConversation([older], "e5");
      const live = reduceConversation([event(9,"question.requested",{itemId:"toolu_new",title:"Second",status:"pending",data:{...questionData,tool_use_id:"toolu_new"}})]);
      const questions = mergeConversationProjections(durable, live).filter(item=>item.type==="question");
      expect(questions.map(item=>item.title)).toEqual(["First","Second"]);
    });
  });
  it("keeps a failure the forest has not caught up with yet",()=>{
    const live = reduceConversation([event(9,"error",{status:"failed",text:"boom"})]);
    expect(mergeConversationProjections([], live).filter(item=>item.type==="error")).toHaveLength(1);
  });
  it("keeps a new identical failure after the old live event leaves the window",()=>{
    const text = "429 Too Many Requests";
    const durable = projectSessionConversation([entry("e9",null,"error",{text,status:"failed"},9)], "e9");
    const live = reduceConversation([event(11,"error",{status:"failed",text})]);
    expect(mergeConversationProjections(durable, live).filter(item=>item.type==="error")).toHaveLength(2);
  });
  it("stamps an error row with the runtime that raised it",()=>{
    const items = reduceConversation([
      event(9,"error",{status:"failed",text:"429 Too Many Requests",providerMeta:{adapter:"opencode"}}),
    ]);
    expect(items[0].harness).toBe("opencode");
  });
  it("keeps two completed assistant replies that happen to share wording",()=>{
    const live = reduceConversation([
      event(1,"message.completed",{itemId:"m1",role:"assistant",status:"completed",text:"Done."}),
      event(2,"message.completed",{itemId:"m2",role:"assistant",status:"completed",text:"Done."}),
    ]);
    expect(live.filter(item => item.type === "message")).toHaveLength(2);
  });
  it("keeps the spawn objective when a result is stamped [worker result]",()=>{
    expect(workerResultSummary("[worker result] shipped")).toBe("shipped");
    expect(reasoningDisplayText(undefined, { summary: "Codex summary" })).toBe("Codex summary");
    const spawn = reduceConversation([event(1,"delegation.spawned",{itemId:"spawn-x",role:"system",text:"add rotation",data:{childSessionId:"x"}})])[0];
    const result = reduceConversation([event(2,"delegation.result",{itemId:"result-x",role:"system",text:"[worker result] done",data:{childSessionId:"x",delivered:true}})])[0];
    const folded = foldWorkerDelegations([spawn, result]);
    expect(folded[0].text).toBe("add rotation");
    expect(folded[0].data.delivered).toBe(true);
  });
  it("reduces Codex reasoning deltas and transitions to completed upon item/completed", () => {
    const items = reduceConversation([
      event(1, "reasoning.delta", { itemId: null, text: "Thinking step 1\n" }),
      event(2, "reasoning.delta", { itemId: null, text: "Thinking step 2\n" }),
      event(3, "reasoning.completed", { itemId: "reasoning-1", text: "", status: "completed" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe("reasoning");
    expect(items[0].status).toBe("completed");
    expect(items[0].text).toBe("Thinking step 1\nThinking step 2\n");
  });
  it("settles streaming reasoning to completed on turn.completed", () => {
    const items = reduceConversation([
      event(1, "reasoning.delta", { itemId: null, text: "Thinking deeply..." }),
      event(2, "turn.completed", { status: "completed" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe("reasoning");
    expect(items[0].status).toBe("completed");
    expect(items[0].text).toBe("Thinking deeply...");
  });
  it("keeps separate reasoning cards across turns when itemId is null", () => {
    const items = reduceConversation([
      event(1, "turn.started", { status: "working" }),
      event(2, "reasoning.delta", { itemId: null, text: "Turn 1 thoughts" }),
      event(3, "turn.completed", { status: "completed" }),
      event(4, "turn.started", { status: "working" }),
      event(5, "reasoning.delta", { itemId: null, text: "Turn 2 thoughts" }),
      event(6, "turn.completed", { status: "completed" }),
    ]);
    const reasoningItems = items.filter(i => i.type === "reasoning");
    expect(reasoningItems).toHaveLength(2);
    expect(reasoningItems[0].text).toBe("Turn 1 thoughts");
    expect(reasoningItems[0].status).toBe("completed");
    expect(reasoningItems[1].text).toBe("Turn 2 thoughts");
    expect(reasoningItems[1].status).toBe("completed");
  });

  /**
   * One thought, printed twice.
   *
   * Nearly every harness sends reasoning with no provider item id, so a thought's
   * live row keys on the live event id (`reasoning:41`) while its persisted twin
   * keys on the forest entry (`entry:e2`). The merge deduplicates on identity, so
   * it could not tell those were one row, kept both, and `coalesceThoughts` then
   * joined them into a single Thinking card whose body was the same paragraph
   * twice. Text is the one thing the two projections cannot word differently.
   */
  it("draws a thought once once the forest has caught up with it",()=>{
    const text = "Confirmed: while a turn is live, messages get miscategorized as tools.";
    const live = reduceConversation([
      event(0,"user.message",{sequence:1,role:"user",status:"completed",text:"go"}),
      event(41,"reasoning.completed",{itemId:null,text,status:"completed"}),
    ]);
    const durable = projectSessionConversation([
      entry("e1",null,"user.message",{text:"go",role:"user",status:"completed"},1),
      entry("e2","e1","reasoning.completed",{text,status:"completed"},41),
    ],"e2");
    // The two rows really are distinct as far as identity is concerned, which is
    // why this cannot be fixed by keying on it.
    expect(live.find(i=>i.type==="reasoning")?.identity).not.toBe(durable.find(i=>i.type==="reasoning")?.identity);
    const thoughts = mergeConversationProjections(durable,live).filter(item=>item.type==="reasoning");
    expect(thoughts).toHaveLength(1);
    // The durable row survives: it is the one the reader can branch from.
    expect(thoughts[0].entryId).toBe("e2");
  });

  it("does not double a thought the forest caught up with mid-stream",()=>{
    // A delta is never persisted, so the live row holds only the opening of a
    // body the forest already has whole, and the two cannot be compared for
    // equality until the stream lands. That is the three-second poll window.
    const live = reduceConversation([
      event(0,"user.message",{sequence:1,role:"user",status:"completed",text:"go"}),
      event(0,"reasoning.delta",{itemId:null,text:"Confirmed: while a turn is live, messages get misc"}),
    ]);
    const durable = projectSessionConversation([
      entry("e1",null,"user.message",{text:"go",role:"user",status:"completed"},1),
      entry("e2","e1","reasoning.completed",{text:"Confirmed: while a turn is live, messages get miscategorized as tools.",status:"completed"},41),
    ],"e2");
    const thoughts = mergeConversationProjections(durable,live).filter(item=>item.type==="reasoning");
    expect(thoughts).toHaveLength(1);
    expect(thoughts[0].text).toBe("Confirmed: while a turn is live, messages get miscategorized as tools.");
  });

  it("reconciles a named thought on its item id alone",()=>{
    // Codex names its reasoning, so the two identities already agree and the
    // text match is not what keeps this to one row.
    const text = "Reading the store first.";
    const live = reduceConversation([event(41,"reasoning.completed",{itemId:"reasoning-1",text,status:"completed"})]);
    const durable = projectSessionConversation([
      entry("e2",null,"reasoning.completed",{itemId:"reasoning-1",text,status:"completed"},41),
    ],"e2");
    expect(live[0].identity).toBe("reasoning-1");
    expect(mergeConversationProjections(durable,live).filter(item=>item.type==="reasoning")).toHaveLength(1);
  });

  it("keeps a new thought that no durable row says",()=>{
    // The match is on the whole body, so a thought the forest has not caught up
    // with, and any thought whose wording differs, is untouched.
    const live = reduceConversation([
      event(0,"user.message",{sequence:1,role:"user",status:"completed",text:"go"}),
      event(41,"reasoning.completed",{itemId:null,text:"A thought the forest has not seen yet",status:"completed"}),
    ]);
    const durable = projectSessionConversation([
      entry("e1",null,"user.message",{text:"go",role:"user",status:"completed"},1),
      entry("e2","e1","reasoning.completed",{text:"An earlier thought",status:"completed"},9),
    ],"e2");
    const thoughts = mergeConversationProjections(durable,live).filter(item=>item.type==="reasoning");
    expect(thoughts).toHaveLength(2);
    expect(thoughts.map(item=>item.text)).toEqual(["An earlier thought","A thought the forest has not seen yet"]);
  });

  it("keeps a new thought that only opens like the one before it",()=>{
    // The prefix match is scoped to the newest stored thought, and needs real
    // text to mean anything, so an old thought cannot swallow a new one that
    // begins the same way.
    const live = reduceConversation([
      event(0,"user.message",{sequence:1,role:"user",status:"completed",text:"go"}),
      event(41,"reasoning.completed",{itemId:null,text:"Let me check the store first, then decide.",status:"completed"}),
    ]);
    const durable = projectSessionConversation([
      entry("e1",null,"user.message",{text:"go",role:"user",status:"completed"},1),
      entry("e2","e1","reasoning.completed",{text:"Let me check the store first.",status:"completed"},9),
    ],"e2");
    const thoughts = mergeConversationProjections(durable,live).filter(item=>item.type==="reasoning");
    expect(thoughts).toHaveLength(2);
    expect(thoughts[1].text).toBe("Let me check the store first, then decide.");
  });

  it("keeps a streaming thought too short to be the stored one",()=>{
    const live = reduceConversation([
      event(0,"user.message",{sequence:1,role:"user",status:"completed",text:"go"}),
      event(0,"reasoning.started",{itemId:null,text:"Let me",status:"streaming"}),
    ]);
    const durable = projectSessionConversation([
      entry("e1",null,"user.message",{text:"go",role:"user",status:"completed"},1),
      entry("e2","e1","reasoning.completed",{text:"Let me check the store first.",status:"completed"},41),
    ],"e2");
    expect(mergeConversationProjections(durable,live).filter(item=>item.type==="reasoning")).toHaveLength(2);
  });

  /**
   * Dropping the doubled row is only half of it. The reader was watching the
   * live row, and a survivor keyed off the stored entry is a different key, so
   * `AnimatePresence` plays the card they were reading out while a new one
   * arrives. The row they are looking at has to be the row that takes its place.
   */
  it("keeps a thought on the identity the reader was already watching",()=>{
    const whole = "Confirmed: while a turn is live, messages get miscategorized as tools.";
    const opened = "Confirmed: while a turn is live, messages get misc";
    const durable = projectSessionConversation([
      entry("e1",null,"user.message",{text:"go",role:"user",status:"completed"},1),
      entry("e2","e1","reasoning.completed",{text:whole,status:"completed"},41),
    ],"e2");
    // Mid-thought: the live window holds only the opening of what the forest has
    // already stored whole.
    const streaming = reduceConversation([
      event(0,"user.message",{sequence:1,role:"user",status:"completed",text:"go"}),
      event(0,"reasoning.started",{itemId:null,text:opened,status:"streaming"}),
    ]);
    const watched = streaming.find(item=>item.type==="reasoning")!;
    const swapped = mergeConversationProjections(durable,streaming).find(item=>item.type==="reasoning")!;
    expect(swapped.text).toBe(whole);
    expect(swapped.identity).toBe(watched.identity);
  });

  it("keeps a settled thought on the identity it streamed under",()=>{
    const text = "Confirmed: while a turn is live, messages get miscategorized as tools.";
    const live = reduceConversation([
      event(0,"user.message",{sequence:1,role:"user",status:"completed",text:"go"}),
      event(41,"reasoning.completed",{itemId:null,text,status:"completed"}),
    ]);
    const durable = projectSessionConversation([
      entry("e1",null,"user.message",{text:"go",role:"user",status:"completed"},1),
      entry("e2","e1","reasoning.completed",{text,status:"completed"},41),
    ],"e2");
    const watched = live.find(item=>item.type==="reasoning")!;
    const swapped = mergeConversationProjections(durable,live).find(item=>item.type==="reasoning")!;
    expect(swapped.identity).toBe(watched.identity);
    // Still the stored row, which is the one the reader can branch from.
    expect(swapped.entryId).toBe("e2");
  });

  it("keeps an unnamed reply on the identity it streamed under",()=>{
    // The same seam on the path the review opened: a provider that only names a
    // message when it finishes leaves the live window holding unnamed deltas, and
    // the merge pairs those with the stored reply on text.
    const text = "Here is what I found in the store.";
    const live = reduceConversation([event(0,"message.delta",{itemId:null,role:"assistant",status:"streaming",text})]);
    const durable = projectSessionConversation([
      entry("e1",null,"user.message",{text:"where does it live?",role:"user",status:"completed"},1),
      entry("e2","e1","assistant.message",{itemId:"acp-message-1",text,role:"assistant",status:"completed"},7),
    ],"e2");
    const watched = live.find(item=>item.type==="message")!;
    const swapped = mergeConversationProjections(durable,live).find(item=>item.type==="message" && item.role!=="user")!;
    expect(watched.identity).not.toBe("acp-message-1");
    expect(swapped.identity).toBe(watched.identity);
    expect(swapped.entryId).toBe("e2");
  });
});

describe("session forest conversation projection",()=>{
  const root=entry("e1",null,"user.message",{text:"start"},1);
  const fork=entry("e2","e1","assistant.message",{text:"shared"},2);
  const left=entry("e3","e2","assistant.message",{text:"left"},3);
  const right=entry("e4","e2","assistant.message",{text:"right"},4);
  const rightTail=entry("e5","e4","assistant.message",{text:"right tail"},5);
  const forest=[rightTail,left,root,right,fork];

  it("selects the root-to-active-leaf path and excludes inactive descendants",()=>{
    expect(selectActiveBranch(forest,"e5").map(({id})=>id)).toEqual(["e1","e2","e4","e5"]);
    expect(projectSessionConversation(forest,"e3").map(({text})=>text)).toEqual(["start","shared","left"]);
  });

  it("preserves entry-derived keys when the selected leaf changes",()=>{
    const leftKeys=projectSessionConversation(forest,"e3").map(({key})=>key);
    const rightKeys=projectSessionConversation(forest,"e5").map(({key})=>key);
    expect(leftKeys.slice(0,2)).toEqual(["entry:e1","entry:e2"]);
    expect(rightKeys.slice(0,2)).toEqual(leftKeys.slice(0,2));
  });

  it("projects forest reasoning entries to type: reasoning with completed status", () => {
    const reasoningEntry = entry("r1", null, "reasoning.completed", {
      text: "Thought through the problem architecture thoroughly.",
      status: "completed",
    }, 1);
    const items = projectSessionConversation([reasoningEntry], "r1");
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe("reasoning");
    expect(items[0].status).toBe("completed");
    expect(items[0].title).toBe("Thought for a moment");
    expect(items[0].text).toBe("Thought through the problem architecture thoroughly.");
  });

  it("filters out empty historical reasoning entries", () => {
    const emptyReasoning = entry("r2", null, "reasoning.completed", { text: "" }, 1);
    const items = projectSessionConversation([emptyReasoning], "r2");
    expect(items).toHaveLength(0);
  });

  it("projects current and N-1 semantic event schemas equivalently",()=>{
    const current=entry("current",null,"assistant.message",{text:"stable"},1,{semanticSchemaVersion:2});
    const previous=entry("previous",null,"assistant.message",{text:"stable"},1,{semanticSchemaVersion:1});
    const currentItem=projectSessionConversation([current],"current")[0];
    const previousItem=projectSessionConversation([previous],"previous")[0];
    expect({...currentItem,key:"entry",entryId:"entry",identity:"id"}).toEqual({...previousItem,key:"entry",entryId:"entry",identity:"id"});
  });

  it("fails closed on an unsupported future semantic event schema",()=>{
    const future=entry("future",null,"assistant.message",{text:"do not guess"},1,{semanticSchemaVersion:3});
    expect(()=>projectSessionConversation([future],"future")).toThrow("Unsupported semantic event schema version 3");
  });

  it("renders a model switch with the fidelity it reports",()=>{
    const items=projectSessionConversation([
      entry("m1",null,"session.model_changed",{role:"system",status:"ready",title:"Chat model changed",text:"Chat runtime changed from codex/stub-fast to claude/opus. The next message starts a fresh provider session — carried forward: summary + 2 decisions + 3 files.",data:{previousHarness:"codex",harness:"claude",model:"opus",freshProviderSession:true,carriedContext:{summary:true,decisions:2,filesTouched:3,recentEntries:4}}},1),
    ],"m1");
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe("model-change");
    expect(items[0].title).toBe("Chat model changed");
    expect(items[0].text).toContain("carried forward: summary + 2 decisions + 3 files");
  });

  it("renders a carried handoff brief inside the new chat's transcript",()=>{
    const items=projectSessionConversation([
      entry("h1",null,"handoff.brief",{text:"Bridge checkpoint-restoration context (stored history, not native provider resume):\nuser.message: we chose the SQLite token store",sourceSessionId:"source",sourceHarness:"claude"},1),
      entry("h2","h1","user.message",{text:"what store did we pick?"},2),
    ],"h2");
    expect(items).toHaveLength(2);
    expect(items[0].type).toBe("activity");
    expect(items[0].title).toBe("Handoff brief");
    expect(items[0].text).toContain("SQLite token store");
    expect(items[1].text).toBe("what store did we pick?");
  });

  it("maps checkpoint, compaction, and branch summary entries to dedicated cards",()=>{
    const cards=[
      entry("e1",null,"checkpoint",{summary:"Saved state"},1),
      entry("e2","e1","compaction",{summary:"Reduced context"},2),
      entry("e3","e2","branch.summary",{summary:"Retained boundary"},3),
    ];
    const items=projectSessionConversation(cards,"e3");
    expect(items.map(({type})=>type)).toEqual(["checkpoint","compaction","branch-summary"]);
    expect(items.map(({text})=>text)).toEqual(["Saved state","Reduced context","Retained boundary"]);
  });

  it("folds durable approval resolution into the pending request card",()=>{
    const request=entry("e6",null,"approval.requested",{status:"pending",approvalId:"scope",approvalType:"delegation_path_scope",title:"Approve scope"},6);
    const resolved=entry("e7","e6","approval.resolved",{approvalId:"scope",requestEventId:6,decision:"accept"},7);
    const items=projectSessionConversation([resolved,request],"e7");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({type:"approval",eventId:6,status:"accept",title:"Approve scope"});
  });

  it("folds provider-shaped durable approval resolution data",()=>{
    const request=entry("e8",null,"approval.requested",{status:"pending",title:"Approve command"},8);
    const resolved=entry("e9","e8","approval.resolved",{status:"completed",data:{requestEventId:8,decision:"decline"}},9);
    const items=projectSessionConversation([request,resolved],"e9");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({eventId:8,status:"decline",title:"Approve command"});
  });

  it("folds durable permission resolution actor and failure into one card",()=>{
    const request=entry("e10",null,"permission.requested",{status:"pending",title:"Run command",data:{actions:[{decision:"accept",label:"Allow once"}]}},10);
    const resolved=entry("e11","e10","permission.resolved",{status:"failed",data:{requestEventId:10,decision:"accept",resolvedBy:"human",failure:"provider pipe closed"}},11);
    const items=projectSessionConversation([request,resolved],"e11");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({type:"permission",eventId:10,status:"failed",data:{resolvedBy:"human",failure:"provider pipe closed"}});
  });

  it("keeps raw provider entries collapsed and inspectable",()=>{
    const raw=entry("e2","e1","provider.unknown",{title:"provider frame",text:"opaque",providerMeta:{requestId:"r"}},2,{contextVisibility:"worker_raw"});
    const items=projectSessionConversation([root,raw],"e2");
    expect(items[1]).toMatchObject({key:"entry:e2",type:"raw",title:"provider frame",text:"opaque",data:{collapsed:true,inspectable:true}});
    expect(items[1].data.providerMeta).toEqual({requestId:"r"});
  });

  it("returns an empty projection when the active leaf is unavailable",()=>{
    expect(projectSessionConversation(forest,"missing")).toEqual([]);
    expect(projectSessionConversation(forest,null)).toEqual([]);
  });

  it("projects provider error entries as a top-level error item, not a folded activity",()=>{
    const err=entry("e2","e1","error",{status:"failed",text:"You've hit your usage limit. Try again later.",data:{error:{codexErrorInfo:"usageLimitExceeded"}}},2);
    const items=projectSessionConversation([root,err],"e2");
    expect(items[1]).toMatchObject({type:"error",status:"failed",text:"You've hit your usage limit. Try again later."});
  });

  it("falls back to a nested error message when the entry has no top-level text",()=>{
    const err=entry("e2","e1","error",{status:"failed",data:{error:{message:"rate limit exceeded"}}},2);
    expect(projectSessionConversation([root,err],"e2")[1]).toMatchObject({type:"error",text:"rate limit exceeded"});
  });
});

describe("worker delegation fold",()=>{
  const spawn = (childSessionId:string,sequence=1) => reduceConversation([event(sequence,"delegation.spawned",{itemId:`spawn-${childSessionId}`,role:"system",title:"Delegated to Implementation · strong",text:"add rotation",data:{childSessionId,modelLabel:"Fable",request:{objective:"add rotation"}}})])[0];
  const result = (childSessionId:string,sequence=2,data:Record<string,unknown>={}) => reduceConversation([event(sequence,"delegation.result",{itemId:`result-${sequence}`,role:"system",status:"completed",title:"Worker result",text:"done",data:{childSessionId,delivered:true,status:"completed",...data}})])[0];

  it("names each delegation facet from its own payload",()=>{
    expect(delegationFacet(spawn("x"))).toBe("spawn");
    expect(delegationFacet(result("x"))).toBe("result");
    expect(delegationFacet({...spawn("x"),data:{childBlocked:true}})).toBe("blocked");
    expect(delegationFacet({...spawn("x"),data:{willRetry:false}})).toBe("rejected");
    expect(delegationFacet({...spawn("x"),data:{steeredBy:"user",delivered:true}})).toBe("steered");
    expect(delegationChildSessionId(spawn("x"))).toBe("x");
    expect(delegationChildSessionId({...spawn("x"),data:{}})).toBeUndefined();
  });

  it("folds a worker result into the panel that spawned it",()=>{
    const folded = foldWorkerDelegations([spawn("x"), result("x")]);
    expect(folded).toHaveLength(1);
    // Both halves survive: the spawn's routing detail and the result's outcome.
    expect(folded[0].data.modelLabel).toBe("Fable");
    expect(folded[0].data.delivered).toBe(true);
    // The panel's text is the objective, and a result does not get to replace
    // it: the worker's own prose can run to paragraphs, and overwriting the ask
    // with it left a finished card that no longer said what it had been for.
    // The summary travels on the typed envelope, which is where the card reads
    // it from.
    expect(folded[0].text).toBe("add rotation");
    expect(folded[0].key).toBe(spawn("x").key);
  });

  it("fills an empty objective from the result rather than leaving the panel blank",()=>{
    const bare = {...spawn("x"), text: ""};
    const folded = foldWorkerDelegations([bare, result("x")]);
    expect(folded[0].text).toBe("done");
  });

  it("keeps each worker's panel separate",()=>{
    const folded = foldWorkerDelegations([spawn("x",1), spawn("y",2), result("y",3), result("x",4)]);
    expect(folded).toHaveLength(2);
    expect(folded.map(item => item.data.childSessionId)).toEqual(["x","y"]);
    expect(folded.every(item => item.data.delivered === true)).toBe(true);
  });

  it("leaves an orphan worker result visible",()=>{
    // Durable history truncated away the spawn, or the branch moved: the
    // outcome must still be readable rather than folded into nothing.
    const folded = foldWorkerDelegations([result("x")]);
    expect(folded).toHaveLength(1);
    expect(folded[0].data.delivered).toBe(true);
  });

  it("does not fold a steer, a block, or a rejection onto the panel",()=>{
    const steered = {...result("x",3),data:{childSessionId:"x",steeredBy:"user",delivered:true,label:"Implementation"}};
    const folded = foldWorkerDelegations([spawn("x"), steered]);
    expect(folded).toHaveLength(2);
    expect(folded[0].data.steeredBy).toBeUndefined();
  });

  it("carries a classified failure onto the panel so its retry action survives",()=>{
    const failed = result("x",2,{failureCause:"the worker stopped responding",failureClass:"stalled",canRetry:true});
    const folded = foldWorkerDelegations([spawn("x"), failed]);
    expect(folded).toHaveLength(1);
    expect(folded[0].data.failureCause).toBe("the worker stopped responding");
    expect(folded[0].data.canRetry).toBe(true);
  });

  it("passes non-delegation items through untouched",()=>{
    const items = reduceConversation([event(1,"message.completed",{itemId:"m",role:"assistant",text:"hi",status:"completed"})]);
    expect(foldWorkerDelegations(items)).toEqual(items);
  });

  it("folds a durable spawn together with a live result",()=>{
    const durable = projectSessionConversation([entry("e1",null,"delegation.spawned",{itemId:"spawn-x",title:"Delegated to Implementation",data:{childSessionId:"x"}},1)],"e1");
    const folded = foldWorkerDelegations([...durable, result("x",2)]);
    expect(folded).toHaveLength(1);
    expect(folded[0].entryId).toBe("e1");
    expect(folded[0].data.delivered).toBe(true);
  });
});

/* ── Tool-call display data ─────────────────────────────────────────────── */

const call = (overrides: Partial<ConversationItem> = {}): ConversationItem => ({
  key: "k", type: "activity", eventId: 1, sequence: 1, turn: 1, text: "", data: {}, ...overrides,
});

describe("toolCallDisplay", () => {
  it("reads a Claude bash call as a command", () => {
    const display = toolCallDisplay(call({ data: { name: "Bash", input: { command: "bun run test" } } }));
    expect(display.verb).toBe("run");
    expect(display.glyph).toBe("terminal");
    expect(display.command).toBe("bun run test");
  });

  it("splits a file path into a target and a path", () => {
    const display = toolCallDisplay(call({ data: { name: "Edit", input: { file_path: "src-tauri/src/lib.rs" } } }));
    expect(display.verb).toBe("edit");
    expect(display.target).toBe("lib.rs");
    expect(display.path).toBe("src-tauri/src/lib.rs");
  });

  it("names a write distinctly from an edit", () => {
    expect(toolCallDisplay(call({ data: { name: "Write", input: { file_path: "a/b.rs" } } })).done).toBe("Wrote");
  });

  it("reads a Codex command execution", () => {
    const display = toolCallDisplay(call({ title: "bun test", data: { type: "commandExecution", command: "bun test" } }));
    expect(display.verb).toBe("run");
    expect(display.command).toBe("bun test");
  });

  it("classifies read-only exploratory commands into read/search verbs", () => {
    const catDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "cat src/components/BridgeSidebar.tsx" } }));
    expect(catDisplay.verb).toBe("read");
    expect(catDisplay.doing).toBe("Reading");
    expect(catDisplay.done).toBe("Read");
    expect(catDisplay.target).toBe("BridgeSidebar.tsx");
    expect(catDisplay.path).toBe("src/components/BridgeSidebar.tsx");

    const headDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "head -n 20 package.json" } }));
    expect(headDisplay.verb).toBe("read");
    expect(headDisplay.target).toBe("package.json");

    const lsDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "ls -la src/auth" } }));
    expect(lsDisplay.verb).toBe("read");
    expect(lsDisplay.doing).toBe("Listing");
    expect(lsDisplay.done).toBe("Listed");
    expect(lsDisplay.target).toBe("auth");

    const grepDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "grep -rn \"TODO\" src" } }));
    expect(grepDisplay.verb).toBe("search");
    expect(grepDisplay.target).toBe("“TODO”");

    const rgDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "rg \"pattern\"" } }));
    expect(rgDisplay.verb).toBe("search");
    expect(rgDisplay.target).toBe("“pattern”");

    const findDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "find . -name \"*.rs\"" } }));
    expect(findDisplay.verb).toBe("search");

    const gitStatusDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "git status" } }));
    expect(gitStatusDisplay.verb).toBe("read");
    expect(gitStatusDisplay.doing).toBe("Checking");
    expect(gitStatusDisplay.target).toBe("git status");

    const gitDiffDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "git diff --stat" } }));
    expect(gitDiffDisplay.verb).toBe("read");
    expect(gitDiffDisplay.doing).toBe("Inspecting");
    expect(gitDiffDisplay.target).toBe("git diff");

    const gitLogDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "git log -5" } }));
    expect(gitLogDisplay.verb).toBe("read");
    expect(gitLogDisplay.doing).toBe("Viewing");
    expect(gitLogDisplay.target).toBe("git log");
  });

  it("keeps mutating commands as verb run", () => {
    expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "git commit -m \"fix\"" } })).verb).toBe("run");
    expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "git push origin main" } })).verb).toBe("run");
    expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "rm -rf /tmp/foo" } })).verb).toBe("run");
    expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "echo 'hello' > file.txt" } })).verb).toBe("run");
    expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "cat file.txt >> out.txt" } })).verb).toBe("run");
    expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "bun run check" } })).verb).toBe("run");
  });

  it("handles pipe and && chains in exploratory commands", () => {
    // A pipe is one step: the file it reads, with the filter as a note.
    const pipeDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "cat src/auth.rs | grep \"token\"" } }));
    expect(pipeDisplay.verb).toBe("read");
    expect(pipeDisplay.target).toBe("auth.rs");
    expect(pipeDisplay.steps).toBeUndefined();

    // A chain is named by its first step and says how many follow.
    const chainDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "git status && git diff" } }));
    expect(chainDisplay.verb).toBe("read");
    expect(`${chainDisplay.done} ${chainDisplay.target}`).toBe("Checked git status + 1 more step");
    expect(chainDisplay.steps).toHaveLength(2);

    // If any part of chain is mutating, whole chain is treated as run
    const mixedChain = toolCallDisplay(call({ data: { type: "commandExecution", command: "git status && rm -rf file.txt" } }));
    expect(mixedChain.verb).toBe("run");
  });

  it("handles quoted arguments with spaces and harmless arrow patterns", () => {
    const quotedDisplay = toolCallDisplay(call({ data: { type: "commandExecution", command: "cat \"my docs/notes.txt\"" } }));
    expect(quotedDisplay.verb).toBe("read");
    expect(quotedDisplay.target).toBe("notes.txt");
    expect(quotedDisplay.path).toBe("my docs/notes.txt");

    // grep "->" contains > inside quotes so it is not rejected as a shell redirect
    const arrowGrep = toolCallDisplay(call({ data: { type: "commandExecution", command: "grep \"->\" src/types.ts" } }));
    expect(arrowGrep.verb).toBe("search");
    expect(arrowGrep.target).toBe("“->”");
    expect(arrowGrep.path).toBe("src/types.ts");
  });

  describe("exit codes", () => {
    it("reads camelCase", () => {
      expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "x", exitCode: 0 } })).exitCode).toBe(0);
    });

    it("tolerates snake_case", () => {
      expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "x", exit_code: 2 } })).exitCode).toBe(2);
    });

    it("looks inside a nested provider state", () => {
      expect(toolCallDisplay(call({ data: { name: "Bash", state: { metadata: { exit: 127 } } } })).exitCode).toBe(127);
    });

    it("stays undefined when nothing reports one", () => {
      // The chip has to degrade to nothing rather than render "exit NaN".
      expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "x" } })).exitCode).toBeUndefined();
    });

    it("ignores an unparseable value", () => {
      expect(toolCallDisplay(call({ data: { type: "commandExecution", command: "x", exitCode: "boom" } })).exitCode).toBeUndefined();
    });
  });

  describe("patches", () => {
    const PATCH = "@@ -1,2 +1,2 @@\n-a\n+b";

    it("takes the diff a file change carries", () => {
      expect(toolCallDisplay(call({ type: "diff", data: { path: "a.rs", patch: PATCH } })).patch).toBe(PATCH);
    });

    it("joins per-file diffs in order", () => {
      const display = toolCallDisplay(call({
        type: "diff",
        data: { changes: [{ path: "a.rs", diff: PATCH }, { path: "b.rs", diff: "@@ -9 +9 @@\n+c" }] },
      }));
      expect(display.patch).toBe(`${PATCH}\n@@ -9 +9 @@\n+c`);
      expect(display.path).toBe("a.rs");
      expect(display.target).toBe("a.rs + 1 more");
    });

    it("names a pathless file change from the tool or type, not the word files", () => {
      const typed = toolCallDisplay(call({ type: "diff", data: { type: "fileChange" } }));
      expect(typed.target).toBe("fileChange");
      expect(typed.done).toBe("Edited");
      const tooled = toolCallDisplay(call({ type: "diff", data: { type: "tool", tool: "apply_patch" } }));
      expect(tooled.target).toBe("apply_patch");
    });

    it("lists a multi-file change from paths[]", () => {
      const display = toolCallDisplay(call({
        type: "diff",
        data: { paths: ["src/lib.rs", "src/main.rs"], patch: PATCH, additions: 2, deletions: 2 },
      }));
      expect(display.path).toBe("src/lib.rs");
      expect(display.target).toBe("lib.rs + 1 more");
      expect(display.additions).toBe(2);
    });

    it("falls back to the body when the body is unmistakably a diff", () => {
      expect(toolCallDisplay(call({ type: "diff", text: PATCH, data: { path: "a.rs" } })).patch).toBe(PATCH);
    });

    it("does not claim a patch from prose that merely has plus signs", () => {
      expect(toolCallDisplay(call({ type: "diff", text: "+1 more thing\n+another", data: {} })).patch).toBeUndefined();
    });

    it("never claims one for a read, whose output is only ever output", () => {
      const display = toolCallDisplay(call({ data: { name: "Read", input: { file_path: "a.rs" } }, text: PATCH }));
      expect(display.patch).toBeUndefined();
      expect(display.output).toBe(PATCH);
    });
  });

  describe("diffstat and duration", () => {
    it("surfaces numbers", () => {
      const display = toolCallDisplay(call({ type: "diff", data: { additions: 24, deletions: 3, durationMs: 400 } }));
      expect(display.additions).toBe(24);
      expect(display.deletions).toBe(3);
      expect(display.durationMs).toBe(400);
    });

    it("leaves them undefined when absent", () => {
      const display = toolCallDisplay(call({ type: "diff", data: {} }));
      expect(display.additions).toBeUndefined();
      expect(display.durationMs).toBeUndefined();
    });
  });

  describe("status", () => {
    it.each([
      ["inProgress", "running"],
      ["streaming", "running"],
      ["failed", "failed"],
      ["error", "failed"],
      ["completed", "completed"],
      [undefined, "idle"],
      ["pending", "idle"],
    ] as const)("reads %s as %s", (status, expected) => {
      expect(toolCallDisplay(call({ status, data: {} })).status).toBe(expected);
    });
  });

  it("reads a durable file change as an edit carrying its diff", () => {
    // The durable projection used to type `file_change.*` as plain activity, so
    // a patch replayed from history came back as a generic tool row with no
    // diff. The live reducer always typed it as one; both agree now.
    const patch = "@@ -1,2 +1,2 @@\n-a\n+b";
    const [item] = projectSessionConversation(
      [entry("e1", null, "file_change.completed", { status: "completed", title: "lib.rs", data: { path: "src/lib.rs", additions: 2, deletions: 1, patch } }, 1)],
      "e1",
    );
    expect(item.type).toBe("diff");
    const display = toolCallDisplay(item);
    expect(display.verb).toBe("edit");
    expect(display.target).toBe("lib.rs");
    expect(display.patch).toBe(patch);
  });

  // A maintenance reason is a wire value; a card that shows one to the reader is
  // showing plumbing. Switching models used to put `before_downgrade` on screen.
  it("says a compaction reason in English, and leaves an unknown one alone", () => {
    const [requested] = projectSessionConversation(
      [entry("e1", null, "compaction.requested", { reason: "before_downgrade", attempt: 0 }, 1)],
      "e1",
    );
    expect(requested.text).toBe("Before switching models");
    expect(requested.text).not.toContain("before_downgrade");
    expect(compactionReasonLabel("context_pressure")).toBe("Context was nearly full");
    // The host owns this set and may add to it: a raw value read once beats a
    // wrong value read confidently.
    expect(compactionReasonLabel("some_future_reason")).toBe("some_future_reason");
    expect(compactionReasonLabel(undefined)).toBe("");
  });

  it("projects classified compaction copy while retaining the diagnostic", () => {
    const [failed] = projectSessionConversation(
      [entry("e1", null, "compaction.failed", {
        reason: "checkpoint metadata does not match its controller request",
        message: "Bridge could not verify the provider's checkpoint, so no conversation history was replaced.",
        retryable: true,
      }, 1)],
      "e1",
    );
    expect(failed.status).toBe("failed");
    expect(failed.text).toContain("could not verify");
    expect(failed.text).not.toContain("metadata does not match");
    expect(failed.data.reason).toBe("checkpoint metadata does not match its controller request");
  });

  it("suppresses checkpoint output only when backend origin or persisted state identifies it", () => {
    const payload = JSON.stringify({
      schemaVersion: 1,
      summary: "Internal summary",
      decisions: [],
      filesTouched: [],
      sourceAgent: "session-1",
      firstRetainedEntryId: "retained-1",
      tokensBefore: 4200,
      reason: "before_downgrade",
    });
    const internal = { bridgeInternalOrigin: "compaction" };
    expect(isInternalCompactionEnvelope(payload, internal)).toBe(true);
    expect(isInternalCompactionEnvelope(`\`\`\`json\n${payload}\n\`\`\``, internal)).toBe(true);
    expect(reduceConversation([
      event(1, "message.completed", { itemId: "internal", role: "assistant", text: payload, data: internal }),
      event(2, "message.completed", { itemId: "safe", role: "assistant", text: '{"answer":42}' }),
    ]).map(item => item.text)).toEqual(['{"answer":42}']);

    const durable = projectSessionConversation([
      entry("e1", null, "compaction.requested", { reason: "before_downgrade" }, 1),
      entry("e2", "e1", "assistant.message", { role: "assistant", text: `\`\`\`json\n${payload}\n\`\`\`` }, 2),
      entry("e3", "e2", "compaction", { summary: "Compacted" }, 3),
      entry("e4", "e3", "assistant.message", { role: "assistant", text: '{"answer":42}' }, 4),
    ], "e4");
    expect(durable.filter(item => item.type === "message").map(item => item.text)).toEqual(['{"answer":42}']);
  });

  it("keeps a complete checkpoint-shaped answer from an ordinary turn", () => {
    const payload = JSON.stringify({
      schemaVersion: 1,
      summary: "Public example",
      decisions: [],
      filesTouched: [],
      sourceAgent: "example",
      firstRetainedEntryId: "entry-1",
      tokensBefore: 42,
      reason: "manual",
    });
    expect(isInternalCompactionEnvelope(payload)).toBe(false);
    expect(reduceConversation([
      event(1, "message.completed", { itemId: "public", role: "assistant", text: payload }),
    ]).map(item => item.text)).toEqual([payload]);
    expect(projectSessionConversation([
      entry("e1", null, "assistant.message", { role: "assistant", text: payload }, 1),
    ], "e1").map(item => item.text)).toEqual([payload]);
  });

  it("does not mistake a title echoed as the body for output", () => {
    expect(toolCallDisplay(call({ title: "bun test", text: "bun test", data: { type: "commandExecution" } })).output).toBeUndefined();
  });
});

describe("a turn sent without words", () => {
  const sent = (data: Record<string, unknown>, role = "user") => reduceConversation([event(1, "message.completed", { itemId: "u", role, text: "", status: "completed", data })]);
  it("stays in the transcript when it carried a window or an image", () => {
    const windows = [{ appName: "Safari", windowTitle: "Docs" }];
    expect(attachedWindowLabels(sent({ windows })[0].data)).toEqual(["Safari · Docs"]);
    expect(sent({ attachments: [{ mediaType: "image/png", dataUri: "data:image/png;base64,AAA" }] })).toHaveLength(1);
    expect(attachedWindowLabels({ text: "", data: { windows } })).toEqual(["Safari · Docs"]);
  });
  it("is still dropped when there is nothing to show", () => {
    expect(sent({})).toHaveLength(0);
    expect(sent({ windows: [null, {}] })).toHaveLength(0);
    expect(sent({ windows: [{ appName: "Safari" }] }, "assistant")).toHaveLength(0);
  });
});

describe("attachmentUris", () => {
  it("reads images a stored forest entry keeps under data, as after a reload or an import", () => {
    const uri = "data:image/png;base64,iVBORw0KGgo=";
    expect(attachmentUris({ text: "see this", data: { attachments: [{ mediaType: "image/png", dataUri: uri }] } })).toEqual([uri]);
    expect(attachmentUris({ data: "not an object" })).toEqual([]);
    expect(attachmentUris({ data: null })).toEqual([]);
  });
  it("extracts image data URIs from a persisted user turn payload", () => {
    expect(attachmentUris({
      delivery: "submitted",
      attachments: [{ mediaType: "image/png", dataUri: "data:image/png;base64,AAA" }],
    })).toEqual(["data:image/png;base64,AAA"]);
  });

  it("returns nothing when there are no attachments", () => {
    expect(attachmentUris({ delivery: "submitted" })).toEqual([]);
  });

  it("ignores malformed payloads instead of breaking the transcript row", () => {
    expect(attachmentUris({ attachments: "nope" })).toEqual([]);
    expect(attachmentUris({ attachments: [{ dataUri: "http://not-a-data-uri" }, null, {}] })).toEqual([]);
  });
});

describe("undeliveredPending", () => {
  const userTurn = (id: number, sessionId: string, text: string, createdAt = "now") =>
    event(id, "message.completed", { sessionId, itemId: `u${id}`, role: "user", text, createdAt });
  const row = (sessionId: string, text: string, after?: number) => ({ key: text, sessionId, text, ...(after === undefined ? {} : { after }) });
  const durable = (...texts: string[]) => reduceConversation(texts.map((text, index) => userTurn(index + 1, "main", text)));
  const noneSelected = { sessionId: undefined, durableRows: [] };

  // The field failure: an aside's pending "hi" checked against the selected
  // session's slice never reconciled, so the aside's startup row counted
  // forever under an already-answered reply.
  it("reconciles each row in its own session, never across sessions", () => {
    const pending = [row("aside-1", "hi"), row("main", "hi")];
    const delivered = undeliveredPending(pending, [userTurn(1, "aside-1", "hi")], noneSelected);
    expect(delivered).toEqual([row("main", "hi")]);
  });

  it("still reconciles the selected session through its durable rows alone", () => {
    const pending = [row("main", "what store did we pick?")];
    const delivered = undeliveredPending(pending, [], { sessionId: "main", durableRows: durable("what store did we pick?") });
    expect(delivered).toEqual([]);
    // The durable source belongs to the selected session only.
    const other = undeliveredPending([row("aside-1", "what store did we pick?")], [], { sessionId: "main", durableRows: durable("what store did we pick?") });
    expect(other).toHaveLength(1);
  });

  it("returns the same reference when nothing was delivered", () => {
    const pending = [row("aside-1", "hi")];
    expect(undeliveredPending(pending, [userTurn(1, "main", "hi")], noneSelected)).toBe(pending);
    expect(undeliveredPending([], [], noneSelected)).toEqual([]);
  });

  it("matches on trimmed text, like the optimistic rows it clears", () => {
    const delivered = undeliveredPending([row("s", "  hi  ")], [userTurn(1, "s", "hi")], noneSelected);
    expect(delivered).toEqual([]);
  });

  // The audit's F3: "continue" was already in the chat, so the new send
  // counted as delivered the moment it was made and its bubble never showed.
  it("does not count an earlier identical turn as the delivery of a repeat", () => {
    const earlier = Date.parse("2026-10-03T10:00:00.000Z");
    const pending = [row("s", "continue", earlier)];
    const live = [userTurn(1, "s", "continue", "2026-10-03T10:00:00.000Z")];
    expect(undeliveredPending(pending, live, noneSelected)).toBe(pending);
    const durableOld = reduceConversation(live);
    expect(undeliveredPending(pending, [], { sessionId: "s", durableRows: durableOld })).toBe(pending);
    const landed = [...live, userTurn(2, "s", "continue", "2026-10-03T10:05:00.000Z")];
    expect(undeliveredPending(pending, landed, noneSelected)).toEqual([]);
  });
});

describe("userTurnWatermark", () => {
  const turn = (id: number, text: string, createdAt: string, role = "user") =>
    reduceConversation([event(id, "message.completed", { itemId: `m${id}`, role, text, createdAt })])[0];

  it("is the newest stamp of a user turn with the same trimmed text across projections", () => {
    const live = [turn(1, "yes", "2026-10-03T10:00:00.000Z"), turn(2, "no", "2026-10-03T12:00:00.000Z")];
    const durable = [turn(3, " yes ", "2026-10-03T11:00:00.000Z")];
    expect(userTurnWatermark("yes", live, durable)).toBe(Date.parse("2026-10-03T11:00:00.000Z"));
  });

  it("ignores assistant rows, other text and unreadable stamps", () => {
    const rows = [turn(1, "yes", "2026-10-03T10:00:00.000Z", "assistant"), turn(2, "yes", "now"), turn(3, "yess", "2026-10-03T10:00:00.000Z")];
    expect(userTurnWatermark("yes", rows)).toBeUndefined();
    expect(userTurnWatermark("yes")).toBeUndefined();
  });
});

describe("deliveryNotes", () => {
  const user = (id: number, text: string, delivery?: string, queueId?: string) =>
    event(id, "message.completed", { itemId: `u${id}`, role: "user", text, ...(delivery ? { data: { delivery, ...(queueId ? { queueId } : {}) } } : {}) });
  const reply = (id: number, text: string, status = "completed") =>
    event(id, "message.completed", { itemId: `a${id}`, role: "assistant", text, status });
  const queue = (waiting: number | string[], removed: string[] = []) => ({
    waiting: typeof waiting === "number" ? Array.from({ length: waiting }, (_, index) => `legacy-${index}`) : waiting,
    removed: new Set(removed),
  });
  const notes = (events: AgentEvent[], waiting: number | string[], active: boolean, removed: string[] = []) =>
    // Keyed by row, so the order the notes were found in carries no meaning.
    [...deliveryNotes(reduceConversation(events), queue(waiting, removed), active)].map(([key, note]) => `${key}:${note}`).sort();

  it("labels the newest queued rows while their follow-ups still wait", () => {
    const events = [user(1, "start"), user(2, "then lint", "queued"), user(3, "then test", "queued")];
    expect(notes(events, 2, true)).toEqual(["u2:queued", "u3:queued"]);
    // The queue drains oldest first: one delivered, the older label goes.
    expect(notes(events, 1, true)).toEqual(["u3:queued"]);
    expect(notes(events, 0, true)).toEqual([]);
  });

  it("follows each row's own queue id when a later follow-up was sent first", () => {
    const events = [user(1, "start"), user(2, "then lint", "queued", "q-lint"), user(3, "then test", "queued", "q-test")];
    expect(notes(events, ["q-lint"], true)).toEqual(["u2:queued"]);
    expect(notes(events, ["q-test"], true)).toEqual(["u3:queued"]);
  });

  it("says a removed follow-up was not sent", () => {
    const events = [user(1, "then lint", "queued", "q-lint"), user(2, "then test", "queued", "q-test")];
    expect(notes(events, ["q-test"], true, ["q-lint"])).toEqual(["u1:removed", "u2:queued"]);
  });

  it("counts only the waiting ids no stamped row claims for older rows", () => {
    const events = [user(1, "old one", "queued"), user(2, "new one", "queued", "q-new")];
    expect(notes(events, ["q-new"], true)).toEqual(["u2:queued"]);
    expect(notes(events, ["q-old", "q-new"], true)).toEqual(["u1:queued", "u2:queued"]);
  });

  it("never labels more queued rows than there are", () => {
    expect(notes([user(1, "then lint", "queued")], 5, false)).toEqual(["u1:queued"]);
  });

  it("labels a steer only while the step runs and nothing has answered after it", () => {
    const steered = [user(1, "start"), reply(2, "working"), user(3, "use the old store", "steered")];
    expect(notes(steered, 0, true)).toEqual(["u3:steered"]);
    expect(notes(steered, 0, false)).toEqual([]);
    expect(notes([...steered, reply(4, "switching to the old store")], 0, true)).toEqual([]);
    // A reply still streaming has not answered yet.
    expect(notes([...steered, event(4, "message.delta", { itemId: "a4", role: "assistant", text: "swit" })], 0, true)).toEqual(["u3:steered"]);
  });

  it("leaves ordinary turns alone", () => {
    expect(notes([user(1, "hello"), reply(2, "hi")], 3, true)).toEqual([]);
  });
});

describe("answeredPending", () => {
  const turn = (id: number, text: string, createdAt: string) =>
    reduceConversation([event(id, "message.completed", { itemId: `m${id}`, role: "user", text, createdAt })])[0];
  const at = (iso: string) => Date.parse(iso);

  it("answers a repeat only with a turn newer than the one it repeats", () => {
    const old = turn(1, "yes", "2026-10-03T10:00:00.000Z");
    const pending = [{ text: "yes", after: at("2026-10-03T10:00:00.000Z") }];
    expect(answeredPending(pending, [old]).size).toBe(0);
    expect([...answeredPending(pending, [old, turn(2, "yes", "2026-10-03T10:00:01.000Z")])]).toEqual([0]);
  });

  it("lets one turn answer one send, in send order", () => {
    const pending = [{ text: "yes" }, { text: "yes" }];
    expect([...answeredPending(pending, [turn(1, "yes", "2026-10-03T10:00:00.000Z")])]).toEqual([0]);
    expect([...answeredPending(pending, [turn(1, "yes", "2026-10-03T10:00:00.000Z"), turn(2, "yes", "2026-10-03T10:00:01.000Z")])]).toEqual([0, 1]);
  });

  it("keeps matching on text alone for a send with no earlier identical turn", () => {
    expect([...answeredPending([{ text: "  hi " }], [turn(1, "hi", "2026-10-03T10:00:00.000Z")])]).toEqual([0]);
  });

  it("lets a turn with no readable stamp answer, as text matching did", () => {
    expect([...answeredPending([{ text: "yes", after: at("2026-10-03T10:00:00.000Z") }], [turn(1, "yes", "now")])]).toEqual([0]);
  });

  it("does not let an older turn be claimed ahead of a newer one a later send needs", () => {
    const pending = [{ text: "yes" }, { text: "yes", after: at("2026-10-03T10:00:00.000Z") }];
    const rows = [turn(1, "yes", "2026-10-03T10:00:00.000Z"), turn(2, "yes", "2026-10-03T10:00:05.000Z")];
    expect([...answeredPending(pending, rows)].sort()).toEqual([0, 1]);
  });

  it("ignores assistant rows with the same text", () => {
    const assistant = reduceConversation([event(1, "message.completed", { itemId: "a1", role: "assistant", text: "yes", createdAt: "2026-10-03T10:00:00.000Z" })]);
    expect(answeredPending([{ text: "yes" }], assistant).size).toBe(0);
  });
});

describe("reused provider itemId collision resilience", () => {
  it("keeps live reasoning and assistant prose separate when both share one provider itemId", () => {
    const items = reduceConversation([
      event(1, "user.message", { sequence: 1, role: "user", status: "completed", text: "analyze" }),
      event(0, "reasoning.delta", { sequence: 0, itemId: "step-5", text: "Checking the tree." }),
      event(2, "reasoning.completed", { sequence: 2, itemId: "step-5", text: "Checking the tree.", status: "completed" }),
      event(0, "message.delta", { sequence: 0, itemId: "step-5", role: "assistant", status: "streaming", text: "Here is the answer." }),
      event(3, "message.completed", { sequence: 3, itemId: "step-5", role: "assistant", status: "completed", text: "Here is the answer." }),
    ]);
    expect(items.filter(item => item.type === "reasoning").map(item => item.text)).toEqual(["Checking the tree."]);
    expect(items.filter(item => item.type === "message" && item.role === "assistant").map(item => item.text)).toEqual(["Here is the answer."]);
  });

  it("does not let a durable thought swallow a live assistant message with the same itemId", () => {
    const durable = projectSessionConversation([
      entry("e1", null, "user.message", { text: "analyze", role: "user", status: "completed" }, 1),
      entry("e2", "e1", "reasoning.completed", { itemId: "step-5", text: "Checking the tree.", status: "completed" }, 2),
    ], "e2");
    const live = reduceConversation([
      event(1, "user.message", { sequence: 1, role: "user", status: "completed", text: "analyze" }),
      event(2, "reasoning.completed", { sequence: 2, itemId: "step-5", text: "Checking the tree.", status: "completed" }),
      event(0, "message.delta", { sequence: 0, itemId: "step-5", role: "assistant", status: "streaming", text: "Here is the answer." }),
    ]);
    const merged = mergeConversationProjections(durable, live);
    expect(merged.filter(item => item.type === "reasoning").map(item => item.text)).toEqual(["Checking the tree."]);
    expect(merged.filter(item => item.type === "message" && item.role === "assistant").map(item => item.text)).toEqual(["Here is the answer."]);
  });

  it("keeps later-turn live and durable thoughts/replies separate when a restarted process reuses step-5", () => {
    const live = reduceConversation([
      event(10, "user.message", { sequence: 10, role: "user", status: "completed", text: "turn 1" }),
      event(11, "reasoning.completed", { sequence: 11, itemId: "step-5", text: "thought 1", status: "completed" }),
      event(12, "message.completed", { sequence: 12, itemId: "step-5", role: "assistant", text: "reply 1", status: "completed" }),
      event(20, "user.message", { sequence: 20, role: "user", status: "completed", text: "turn 2" }),
      event(21, "reasoning.completed", { sequence: 21, itemId: "step-5", text: "thought 2", status: "completed" }),
      event(0, "message.delta", { sequence: 0, itemId: "step-5", role: "assistant", status: "streaming", text: "reply 2" }),
      event(22, "message.completed", { sequence: 22, itemId: "step-5", role: "assistant", text: "reply 2", status: "completed" }),
    ]);
    expect(live.filter(item => item.type === "reasoning").map(item => item.text)).toEqual(["thought 1", "thought 2"]);
    expect(live.filter(item => item.type === "message" && item.role === "assistant").map(item => item.text)).toEqual(["reply 1", "reply 2"]);

    const durable = projectSessionConversation([
      entry("e10", null, "user.message", { text: "turn 1", role: "user", status: "completed" }, 10),
      entry("e11", "e10", "reasoning.completed", { itemId: "step-5", text: "thought 1", status: "completed" }, 11),
      entry("e12", "e11", "assistant.message", { itemId: "step-5", text: "reply 1", role: "assistant", status: "completed" }, 12),
      entry("e20", "e12", "user.message", { text: "turn 2", role: "user", status: "completed" }, 20),
      entry("e21", "e20", "reasoning.completed", { itemId: "step-5", text: "thought 2", status: "completed" }, 21),
      entry("e22", "e21", "assistant.message", { itemId: "step-5", text: "reply 2", role: "assistant", status: "completed" }, 22),
    ], "e22");
    expect(durable.filter(item => item.type === "reasoning").map(item => item.text)).toEqual(["thought 1", "thought 2"]);
    expect(durable.filter(item => item.type === "message" && item.role === "assistant").map(item => item.text)).toEqual(["reply 1", "reply 2"]);
  });

  it("does not drop a new turn's live reply or teleport its durable copy back to an earlier turn with the same itemId", () => {
    const turn1Entries = [
      entry("e720", null, "user.message", { itemId: "u720", text: "earlier question", role: "user", status: "completed" }, 720),
      entry("e726", "e720", "assistant.message", { itemId: "step-5", text: "earlier reply", role: "assistant", status: "completed" }, 726),
    ];
    const turn2Start = entry("e2020", "e726", "user.message", { itemId: "u2020", text: "latest question", role: "user", status: "completed" }, 2020);
    const turn2Tool = entry("e2025", "e2020", "tool.completed", { itemId: "call_1", title: "Read file", status: "completed" }, 2025);
    const turn2Reply = entry("e2027", "e2025", "assistant.message", { itemId: "step-5", text: "latest 4438-char reply", role: "assistant", status: "completed" }, 2027);

    // 1. Before turn 2's reply lands in the forest (even when turn 2's user message is still live-only):
    const durableBeforeTurn2 = projectSessionConversation(turn1Entries, "e726");
    const liveTurn2Streaming = reduceConversation([
      event(2020, "user.message", { sequence: 2020, itemId: "u2020", role: "user", status: "completed", text: "latest question" }),
      event(2025, "tool.completed", { sequence: 2025, itemId: "call_1", title: "Read file", status: "completed" }),
      event(0, "message.delta", { sequence: 0, itemId: "step-5", role: "assistant", status: "streaming", text: "latest 4438-char reply" }),
    ]);
    const mergedLiveOnly = mergeConversationProjections(durableBeforeTurn2, liveTurn2Streaming);
    expect(mergedLiveOnly.map(item => [item.type, item.text || item.title])).toEqual([
      ["message", "earlier question"],
      ["message", "earlier reply"],
      ["message", "latest question"],
      ["activity", "Read file"],
      ["message", "latest 4438-char reply"],
    ]);

    // 2. Once turn 2's durable reply lands while live still holds turn 1's step-5 anchor:
    const durableWithTurn2 = projectSessionConversation([...turn1Entries, turn2Start, turn2Tool, turn2Reply], "e2027");
    const liveHoldingOldAnchor = reduceConversation([
      event(720, "user.message", { sequence: 720, itemId: "u720", role: "user", status: "completed", text: "earlier question" }),
      event(726, "message.completed", { sequence: 726, itemId: "step-5", role: "assistant", status: "completed", text: "earlier reply" }),
    ]);
    const mergedAfterCatchup = mergeConversationProjections(durableWithTurn2, liveHoldingOldAnchor);
    expect(mergedAfterCatchup.map(item => [item.type, item.text || item.title])).toEqual([
      ["message", "earlier question"],
      ["message", "earlier reply"],
      ["message", "latest question"],
      ["activity", "Read file"],
      ["message", "latest 4438-char reply"],
    ]);
    expect(mergedAfterCatchup.at(-1)?.sequence).toBe(2027);
  });

  it("pairs same-turn duplicate itemIds one-to-one without dropping an extra live message or mis-anchoring", () => {
    const durable = projectSessionConversation([
      entry("e1", null, "user.message", { itemId: "u1", text: "go", role: "user", status: "completed" }, 1),
      entry("e2", "e1", "assistant.message", { itemId: "step-5", text: "first part", role: "assistant", status: "completed" }, 2),
      entry("e3", "e2", "tool.completed", { itemId: "call_1", title: "Inspect", status: "completed" }, 3),
      entry("e4", "e3", "assistant.message", { itemId: "step-5", text: "second part", role: "assistant", status: "completed" }, 4),
    ], "e4");
    const live = reduceConversation([
      event(1, "user.message", { sequence: 1, itemId: "u1", role: "user", status: "completed", text: "go" }),
      event(0, "message.delta", { sequence: 0, itemId: "step-5", role: "assistant", status: "streaming", text: "first part" }),
    ]);
    const merged = mergeConversationProjections(durable, live);
    expect(merged.map(item => [item.type, item.text || item.title])).toEqual([
      ["message", "go"],
      ["message", "first part"],
      ["activity", "Inspect"],
      ["message", "second part"],
    ]);
    expect(merged.at(-1)?.sequence).toBe(4);
  });

  it("does not let an earlier turn's unnamed reply hide a later turn with the same text", () => {
    const durable = projectSessionConversation([
      entry("e1", null, "user.message", { text: "first", role: "user", status: "completed" }, 1),
      entry("e2", "e1", "assistant.message", { text: "Done.", role: "assistant", status: "completed" }, 2),
      entry("e3", "e2", "user.message", { text: "second", role: "user", status: "completed" }, 3),
    ], "e3");
    const live = reduceConversation([
      event(3, "user.message", { sequence: 3, role: "user", status: "completed", text: "second" }),
      event(0, "message.delta", { sequence: 0, itemId: null, role: "assistant", status: "streaming", text: "Done." }),
    ]);
    const merged = mergeConversationProjections(durable, live);
    expect(merged.filter(item => item.type === "message" && item.role === "assistant").map(item => item.text)).toEqual(["Done.", "Done."]);
  });

  it("still deduplicates a tool or delegation updated across a turn boundary", () => {
    const durable = projectSessionConversation([
      entry("e1", null, "user.message", { text: "start worker", role: "user", status: "completed" }, 1),
      entry("e2", "e1", "delegation.updated", { itemId: "worker-1", title: "Worker", text: "running", status: "running" }, 2),
      entry("e3", "e2", "user.message", { text: "status?", role: "user", status: "completed" }, 3),
    ], "e3");
    const live = reduceConversation([
      event(3, "user.message", { sequence: 3, role: "user", status: "completed", text: "status?" }),
      event(4, "delegation.updated", { sequence: 4, itemId: "worker-1", title: "Worker", text: "running", status: "running" }),
    ]);
    const merged = mergeConversationProjections(durable, live);
    expect(merged.filter(item => item.type === "delegation")).toHaveLength(1);
  });
});
