/**
 * The Slack app Bridge needs, for "Create app from a manifest". It asks for
 * nothing the bot does not use: no admin scope and no person's own token.
 */
export const SLACK_MANIFEST = {
  display_information: { name: "Bridge", description: "Answers questions and does approved work from Slack" },
  features: {
    app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    bot_user: { display_name: "Bridge", always_online: false },
    agent_view: {
      agent_description: "Answers questions about your projects and does approved work on your Mac.",
      suggested_prompts: [
        { title: "What changed today?", message: "What changed in the project today?" },
        { title: "What runs now?", message: "What is running in Bridge now?" },
        { title: "Explain some code", message: "Explain how a part of the code works. Ask me which part." },
        { title: "Fix a bug", message: "Help me fix a bug. Ask me what is wrong, then write a plan." },
      ],
    },
  },
  oauth_config: {
    scopes: {
      bot: ["app_mentions:read", "chat:write", "im:history", "channels:read", "channels:history", "groups:read", "groups:history", "users:read", "search:read.public", "assistant:write"],
    },
  },
  settings: {
    event_subscriptions: { bot_events: ["app_mention", "message.im", "message.channels", "message.groups", "agent_session_stopped"] },
    interactivity: { is_enabled: true },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
  },
} as const;
