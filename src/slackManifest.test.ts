import { describe, expect, it } from "vitest";
import { SLACK_MANIFEST } from "./slackManifest";

describe("SLACK_MANIFEST", () => {
  it("shows Bridge as an agent with a short description and four prompts", () => {
    const agent = SLACK_MANIFEST.features.agent_view;
    expect(agent.agent_description.length).toBeGreaterThan(0);
    expect(agent.agent_description.length).toBeLessThanOrEqual(300);
    expect(agent.suggested_prompts).toHaveLength(4);
    for (const prompt of agent.suggested_prompts) {
      expect(prompt.title.trim()).not.toBe("");
      expect(prompt.message.trim()).not.toBe("");
    }
  });

  it("asks for the agent scope and Slack's Stop event", () => {
    expect(SLACK_MANIFEST.oauth_config.scopes.bot).toContain("assistant:write");
    expect(SLACK_MANIFEST.settings.event_subscriptions.bot_events).toContain("agent_session_stopped");
  });
});
