// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { useResolvedChatDraft } from "./useChatDefaults";
import type { ChatDefaults, ResolvedChatSettings } from "./protocol/generated/protocol";

let host:HTMLDivElement;let root:ReturnType<typeof createRoot>;
beforeEach(()=>{(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;host=document.createElement("div");document.body.append(host);root=createRoot(host);});
afterEach(()=>{act(()=>root.unmount());host.remove();vi.restoreAllMocks();});
function settings(workspaceId:string):ResolvedChatSettings{return {workspaceId,projectId:workspaceId,revision:{application:0,project:1},target:{kind:"direct"},model:{harness:"codex",model:workspaceId},effort:null,access:"ask",createWorktree:false,activeTurnInput:"steer",sources:{}};}
function Harness({workspace,overrides={},enabled=true}:{workspace:string;overrides?:ChatDefaults;enabled?:boolean}){const result=useResolvedChatDraft(workspace,overrides,enabled);return <div>{result.loading?"loading":result.error??result.settings?.model.model}</div>;}
it("ignores a project response that arrives after a newer project's response",async()=>{
  let a!:(s:ResolvedChatSettings)=>void;let b!:(s:ResolvedChatSettings)=>void;
  const resolve=vi.spyOn(bridgeApi,"resolveChatSettings").mockImplementationOnce(()=>new Promise(r=>{a=r;})).mockImplementationOnce(()=>new Promise(r=>{b=r;}));
  await act(async()=>root.render(<Harness workspace="a"/>));await act(async()=>root.render(<Harness workspace="b"/>));
  expect(host.textContent).toBe("loading");await act(async()=>b(settings("b")));expect(host.textContent).toBe("b");
  await act(async()=>a(settings("a")));expect(host.textContent).toBe("b");expect(resolve).toHaveBeenCalledTimes(2);
});
it("revalidates explicit edits without accepting an old response for the same project",async()=>{
  let old!:(s:ResolvedChatSettings)=>void;
  vi.spyOn(bridgeApi,"resolveChatSettings").mockImplementationOnce(()=>new Promise(r=>{old=r;})).mockResolvedValueOnce(settings("new-model"));
  await act(async()=>root.render(<Harness workspace="a"/>));await act(async()=>root.render(<Harness workspace="a" overrides={{model:{harness:"codex",model:"new-model"}}}/>));
  await act(async()=>old(settings("old-model")));expect(host.textContent).toBe("new-model");
});
it("reports host validation failures without inventing a fallback",async()=>{
  vi.spyOn(bridgeApi,"resolveChatSettings").mockRejectedValue(new Error("Model is unavailable"));
  await act(async()=>root.render(<Harness workspace="a"/>));expect(host.textContent).toBe("Model is unavailable.");
});
it("does not resolve or launch anything when the draft surface is disabled",async()=>{
  const resolve=vi.spyOn(bridgeApi,"resolveChatSettings");const create=vi.spyOn(bridgeApi,"createConfiguredChatSession");
  await act(async()=>root.render(<Harness workspace="a" enabled={false}/>));expect(resolve).not.toHaveBeenCalled();expect(create).not.toHaveBeenCalled();
});
function Keeping({workspace,overrides={}}:{workspace:string;overrides?:ChatDefaults}){
  const result=useResolvedChatDraft(workspace,overrides,true);
  return <div data-testid="state">{`${result.loading?"loading":"settled"}|${result.settings?.model.model??""}`}</div>;
}
it("TestUseResolvedChatDraft_KeepsTheLastResolutionForTheSameProject",async()=>{
  let next!:(s:ResolvedChatSettings)=>void;
  vi.spyOn(bridgeApi,"resolveChatSettings").mockResolvedValueOnce(settings("kimi")).mockImplementationOnce(()=>new Promise(r=>{next=r;}));
  await act(async()=>root.render(<Keeping workspace="a"/>));
  await act(async()=>{});
  expect(host.textContent).toBe("settled|kimi");
  // A pick re-resolves the same project: the previous answer stays on screen.
  await act(async()=>root.render(<Keeping workspace="a" overrides={{model:{harness:"codex",model:"gpt"}}}/>));
  expect(host.textContent).toBe("loading|kimi");
  await act(async()=>next(settings("gpt")));
  expect(host.textContent).toBe("settled|gpt");
});
it("TestUseResolvedChatDraft_ClearsWhenTheProjectChanges",async()=>{
  vi.spyOn(bridgeApi,"resolveChatSettings").mockResolvedValueOnce(settings("kimi")).mockImplementationOnce(()=>new Promise(()=>{}));
  await act(async()=>root.render(<Keeping workspace="a"/>));
  await act(async()=>{});
  expect(host.textContent).toBe("settled|kimi");
  // Another project's defaults are a different question: do not paint them.
  await act(async()=>root.render(<Keeping workspace="b"/>));
  expect(host.textContent).toBe("loading|");
});
it("hands a send the answer for exactly these choices, and nothing for others",async()=>{
  let next!:(s:ResolvedChatSettings)=>void;
  vi.spyOn(bridgeApi,"resolveChatSettings").mockResolvedValueOnce(settings("a")).mockImplementationOnce(()=>new Promise(r=>{next=r;})).mockRejectedValueOnce(new Error("Model is unavailable"));
  const drew=vi.fn<(draft:ReturnType<typeof useResolvedChatDraft>)=>void>();
  function Held({overrides={}}:{overrides?:ChatDefaults}){drew(useResolvedChatDraft("a",overrides,true));return null;}
  const draft=()=>drew.mock.lastCall![0];
  const other:ChatDefaults={model:{harness:"codex",model:"b"}};
  await act(async()=>root.render(<Held/>));
  expect(draft().settingsFor("a",{})?.model.model).toBe("a");
  expect(draft().settingsFor("b",{}),"another project").toBeUndefined();
  expect(draft().settingsFor("a",other),"other choices").toBeUndefined();
  // While a pick is being resolved, the answer on screen is not its answer.
  await act(async()=>root.render(<Held overrides={other}/>));
  expect(draft().settings?.model.model).toBe("a");
  expect(draft().settingsFor("a",other)).toBeUndefined();
  await act(async()=>next(settings("b")));
  expect(draft().settingsFor("a",other)?.model.model).toBe("b");
  // A failed answer is not one to send with.
  await act(async()=>draft().reload());
  expect(draft().settingsFor("a",other)).toBeUndefined();
});
