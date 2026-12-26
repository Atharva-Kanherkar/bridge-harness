/**
 * The Slack app Bridge needs, for "Create app from a manifest". It asks for
 * nothing the bot does not use: no admin scope and no person's own token.
 */
export const SLACK_MANIFEST = {
  display_information: { name: "Bridge", description: "Answers questions and does approved work from Slack" },
  features: {
    app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    bot_user: { display_name: "Bridge", always_online: false },
  },
  oauth_config: {
    scopes: {
      bot: ["app_mentions:read", "chat:write", "im:history", "channels:read", "channels:history", "groups:read", "groups:history", "users:read", "search:read.public"],
    },
  },
  settings: {
    event_subscriptions: { bot_events: ["app_mention", "message.im", "message.channels", "message.groups"] },
    interactivity: { is_enabled: true },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
  },
} as const;
