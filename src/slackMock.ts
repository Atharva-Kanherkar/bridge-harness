// The Slack bot outside the desktop app (the dev server, component tests): it
// connects at once, and its owner "sends the code" a few seconds later.
import type { ConnectSlackParams, SetSlackChannelParams, SetSlackPersonParams, SetSlackTeamKeyParams, SlackDirectory, SlackStatus } from "./protocol/generated/protocol";

const OFF: SlackStatus = { state: "off", canSave: true, teamKey: false };
const DIRECTORY: SlackDirectory = {
  channels: [{ id: "C1", name: "engineering" }, { id: "C2", name: "general" }],
  people: [{ id: "U2", name: "Kim Park" }, { id: "U3", name: "Noor Haddad" }],
};

let status: SlackStatus = OFF;
let linking: ReturnType<typeof setTimeout> | undefined;

export const mockSlackStatus = (): SlackStatus => status;
export const mockSlackDirectory = (): SlackDirectory => DIRECTORY;

export function mockConnectSlack({ appToken, botToken }: ConnectSlackParams, changed: () => void): SlackStatus {
  if (!appToken.startsWith("xapp-")) throw "The app token starts with xapp-. Copy it again from the Slack app's settings.";
  if (!botToken.startsWith("xoxb-")) throw "The bot token starts with xoxb-. Copy it again from the Slack app's settings.";
  status = { ...status, state: "connected", workspace: { id: "T1", name: "Acme", botName: "bridge" }, ...(status.owner ? {} : { linkCode: "K7QF-2MXP" }) };
  clearTimeout(linking);
  if (!status.owner) {
    linking = setTimeout(() => {
      status = { ...status, owner: { id: "U1", name: "Sam Rivera" }, linkCode: undefined };
      changed();
    }, 6_000);
  }
  return status;
}

export function mockDisconnectSlack(): SlackStatus {
  clearTimeout(linking);
  return (status = OFF);
}

export function mockSetSlackChannel({ channelId, projectId }: SetSlackChannelParams): SlackStatus {
  const others = (status.channels ?? []).filter(channel => channel.id !== channelId);
  const name = DIRECTORY.channels.find(channel => channel.id === channelId)?.name ?? channelId;
  return (status = { ...status, channels: projectId ? [...others, { id: channelId, name, projectId }] : others });
}

export function mockSetSlackPerson({ personId, allowed }: SetSlackPersonParams): SlackStatus {
  const others = (status.people ?? []).filter(person => person.id !== personId);
  const person = DIRECTORY.people.find(candidate => candidate.id === personId);
  return (status = { ...status, people: allowed && person ? [...others, person] : others });
}

export function mockSetSlackTeamKey({ key }: SetSlackTeamKeyParams): SlackStatus {
  if (key && !key.startsWith("sk-ant-api")) throw "A Claude API key starts with sk-ant-api. Create one in the Claude Console.";
  return (status = { ...status, teamKey: Boolean(key) });
}
