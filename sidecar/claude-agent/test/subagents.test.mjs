import test from "node:test";
import assert from "node:assert/strict";
import { stopFrame, stopTaskFrame } from "../subagents.mjs";
import { buildOptions } from "../options.mjs";

test("stop_task addresses one task through the parent query", async () => {
  const ids=[];
  await stopTaskFrame({stopTask: async id => ids.push(id)}, {type:"stop_task",task_id:"child-task"});
  assert.deepEqual(ids,["child-task"]);
  await assert.rejects(stopTaskFrame({stopTask: async id => ids.push(id)}, {task_id:""}));
  assert.deepEqual(ids,["child-task"]);
});
test("a refused process Stop is the process's failure, not a subagent's", async () => {
  const frames=[];
  const refuse={stopTask: async () => { throw new Error("Task is not running"); }};
  await stopFrame(refuse, {type:"stop_background_task",task_id:"b1"}, frame => frames.push(frame));
  await stopFrame(refuse, {type:"stop_task",task_id:"agent"}, frame => frames.push(frame));
  assert.deepEqual(frames,[
    {type:"system",subtype:"background_task_stop_failed",task_id:"b1",error:"Task is not running"},
    {type:"system",subtype:"subagent_stop_failed",task_id:"agent",error:"Task is not running"},
  ]);
  const ids=[];
  await stopFrame({stopTask: async id => ids.push(id)}, {type:"stop_background_task",task_id:"b2"}, frame => frames.push(frame));
  assert.deepEqual(ids,["b2"]);
  assert.equal(frames.length,2);
});
test("child prose and per-task Stop are enabled without progress model calls", () => {
  const options=buildOptions({sessionId:"s",writeMode:"Full"});
  assert.equal(options.forwardSubagentText,true);
  assert.equal(options.perTaskStopAffordance,true);
  assert.notEqual(options.agentProgressSummaries,true);
});

test("child approvals wait for the matching parent-channel response", async () => {
  const { childPermissions } = await import("../subagents.mjs");
  const frames=[];
  const permissions=childPermissions(frame => frames.push(frame), "parent-session");
  const abort=new AbortController();
  const answer=permissions.canUseTool("Read",{path:"/tmp/test"},{agentID:"task-child",toolUseID:"tool",signal:abort.signal});
  assert.equal(frames[0].request.agentID,"task-child");
  assert.equal(frames[0].request.allowSession,false,"nothing to persist, so no session button");
  permissions.respond({response:{request_id:frames[0].request_id,response:{behavior:"allow"}}});
  assert.deepEqual(await answer,{behavior:"allow",updatedInput:{path:"/tmp/test"}});
  const cancelled=permissions.canUseTool("Read",{},{agentID:"task-child",signal:abort.signal});
  abort.abort();
  assert.equal((await cancelled).behavior,"deny");
});

test("a root query's approval reaches the host instead of a local denial", async () => {
  const { childPermissions } = await import("../subagents.mjs");
  const frames=[];
  const permissions=childPermissions(frame => frames.push(frame), "worker-session");
  const answer=permissions.canUseTool("Bash",{command:"cargo --version"},{toolUseID:"tool",signal:new AbortController().signal});
  assert.equal(frames.length,1,"the request must be written to Rust, not answered locally");
  assert.match(frames[0].request_id,/^root-permission-/);
  assert.equal(frames[0].session_id,"worker-session");
  assert.equal(frames[0].request.agentID,undefined,"a root query has no SDK child identity");
  assert.equal(frames[0].request.tool_name,"Bash");
  permissions.respond({response:{request_id:frames[0].request_id,response:{behavior:"allow",decision:"accept"}}});
  assert.deepEqual(await answer,{behavior:"allow",updatedInput:{command:"cargo --version"}});
});

test("Allow for session carries the SDK's scoped update; Allow once does not", async () => {
  const { childPermissions } = await import("../subagents.mjs");
  const frames=[];
  const permissions=childPermissions(frame => frames.push(frame), "s");
  const suggestions=[{
    type:"addRules",
    rules:[{toolName:"Bash",ruleContent:"cargo --version"}],
    behavior:"allow",
    destination:"localSettings",
  }];
  const session=permissions.canUseTool("Bash",{command:"cargo --version"},{
    toolUseID:"t1",suggestions,signal:new AbortController().signal,
  });
  assert.equal(frames[0].request.allowSession,true);
  permissions.respond({response:{request_id:frames[0].request_id,response:{behavior:"allow",decision:"acceptForSession"}}});
  assert.deepEqual(await session,{
    behavior:"allow",
    updatedInput:{command:"cargo --version"},
    updatedPermissions:[{
      type:"addRules",
      rules:[{toolName:"Bash",ruleContent:"cargo --version"}],
      behavior:"allow",
      destination:"session",
    }],
  });

  const once=permissions.canUseTool("Bash",{command:"cargo --version"},{
    toolUseID:"t2",suggestions,signal:new AbortController().signal,
  });
  permissions.respond({response:{request_id:frames[1].request_id,response:{behavior:"allow",decision:"accept"}}});
  assert.deepEqual(await once,{behavior:"allow",updatedInput:{command:"cargo --version"}});
});

test("a closed permission channel denies its waiters instead of hanging them", async () => {
  const { childPermissions } = await import("../subagents.mjs");
  const permissions=childPermissions(()=>{},"s");
  const waiting=permissions.canUseTool("Bash",{command:"cargo --version"},{toolUseID:"t",signal:new AbortController().signal});
  permissions.close();
  assert.equal((await waiting).behavior,"deny");
  assert.equal((await permissions.canUseTool("Bash",{}, {signal:new AbortController().signal})).behavior,"deny");
});

test("a briefing run keeps its own gate, so reviewed reads still run", async () => {
  const { childPermissions, withChildPermissions } = await import("../subagents.mjs");
  const briefing={allowedTools:["mcp__notion__search"],allowedServers:["notion"],deniedBuiltins:["Task"]};
  const options=withChildPermissions(buildOptions({sessionId:"s",cwd:"/tmp",briefing}),childPermissions(()=>{},"s"));
  const signal=new AbortController().signal;
  assert.equal((await options.canUseTool("mcp__notion__search",{},{signal,toolUseID:"t"})).behavior,"allow");
  assert.equal((await options.canUseTool("mcp__notion__create_page",{},{signal,toolUseID:"t",agentID:"task"})).behavior,"deny");
  const direct=childPermissions(()=>{},"s");
  assert.equal(withChildPermissions(buildOptions({sessionId:"s",writeMode:"Shared"}),direct).canUseTool,direct.canUseTool);
});

test("AskUserQuestion answers reach Claude as updatedInput, never as a bare allow", async () => {
  const { childPermissions } = await import("../subagents.mjs");
  const frames=[];
  const permissions=childPermissions(frame => frames.push(frame), "s");
  const input={questions:[{question:"Which database?",header:"Database",multiSelect:false,options:[{label:"Postgres",description:""},{label:"SQLite",description:""}]}]};
  const answered=permissions.canUseTool("AskUserQuestion",input,{toolUseID:"q",signal:new AbortController().signal});
  assert.equal(frames[0].request.tool_name,"AskUserQuestion");
  permissions.respond({response:{request_id:frames[0].request_id,response:{behavior:"allow",decision:"accept",answers:{"Which database?":"SQLite",bad:7},annotations:{"Which database?":{preview:"db"}}}}});
  assert.deepEqual(await answered,{behavior:"allow",updatedInput:{...input,answers:{"Which database?":"SQLite"},annotations:{"Which database?":{preview:"db"}}}});

  const declined=permissions.canUseTool("AskUserQuestion",input,{toolUseID:"q2",signal:new AbortController().signal});
  permissions.respond({response:{request_id:frames[1].request_id,response:{behavior:"deny",decision:"decline",message:"The user declined to answer these questions."}}});
  assert.deepEqual(await declined,{behavior:"deny",message:"The user declined to answer these questions."});
});
