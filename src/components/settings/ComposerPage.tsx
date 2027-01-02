// Composer: the inline typeahead, what Escape does, and how chat search may use a model.
//
// It used to sit at the bottom of Role models, under six worker profiles, which
// is nowhere near where anyone looks for a composer behavior. Its own page is
// short on purpose: a page that exists is findable, and the rail search now
// answers "where is the suggestion model" without anyone having to guess.
//
// Both controls persist on change. There is no text on this page, so there is
// no save bar.

import { useEffect, useState } from "react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { AdapterDescriptor } from "../../types";
import type { ChatSearchSettings, SuggestionSettings, SuggestionSettingsSnapshot } from "../../protocol/generated/protocol";
import { HarnessMark } from "../harnessMarks";
import { useEscapeStopBehavior } from "../../escapeStopSettings";
import { PAGES } from "./sections";
import { Segmented, Select, SettingsGroup, SettingsPage, SettingsRow, Switch, useSavedFlash } from "./kit";

// Stands for "no pinned model": the host then picks the cheapest one.
const DEFAULT_SEARCH_MODEL = "default";

export function ComposerPage({ adapters, onChange, onError }: {
  adapters: AdapterDescriptor[];
  onChange: (snapshot: SuggestionSettingsSnapshot) => void;
  onError: (message: string) => void;
}) {
  const [draft, setDraft] = useState<SuggestionSettings>();
  const [busy, setBusy] = useState(false);
  const [isFlashed, flash] = useSavedFlash();
  const [escapeStop, setEscapeStop] = useEscapeStopBehavior();
  const [search, setSearch] = useState<ChatSearchSettings>();

  useEffect(() => {
    let active = true;
    bridgeApi.getSuggestionSettings()
      .then(snapshot => { if (active) setDraft(structuredClone(snapshot.settings)); })
      .catch(error => onError(friendlyError(error, "Couldn't load the suggestion settings.")));
    bridgeApi.chatSearchSettings()
      .then(settings => { if (active) setSearch(settings); })
      .catch(error => onError(friendlyError(error, "Couldn't load the chat search settings.")));
    return () => { active = false; };
  }, [onError]);

  const persistSearch = async (next: ChatSearchSettings, key: string) => {
    setSearch(next);
    setBusy(true);
    try {
      setSearch(await bridgeApi.saveChatSearchSettings(next));
      flash(key);
    } catch (error) {
      onError(friendlyError(error, "Couldn't save the chat search settings."));
    } finally {
      setBusy(false);
    }
  };

  // Every write goes through here, so the row can only claim "Saved" after the
  // host has actually stored it.
  const persist = async (next: SuggestionSettings, key: string) => {
    setDraft(next);
    setBusy(true);
    try {
      const snapshot = await bridgeApi.saveSuggestionSettings(next);
      setDraft(structuredClone(snapshot.settings));
      onChange(snapshot);
      flash(key);
    } catch (error) {
      onError(friendlyError(error, "Couldn't save the suggestion settings."));
    } finally {
      setBusy(false);
    }
  };

  const options = adapters
    .filter(adapter => adapter.available)
    .flatMap(adapter => adapter.models.map(model => ({
      value: `${adapter.id}:${model.id}`,
      label: `${adapter.label} · ${model.label}`,
      lead: <HarnessMark harness={adapter.id} size={12} />,
    })));

  // The deep stage answers without tools, which only Claude can enforce.
  const claude = adapters.find(adapter => adapter.id === "claude");
  const searchModel = search?.model ?? DEFAULT_SEARCH_MODEL;
  const searchOptions = [
    { value: DEFAULT_SEARCH_MODEL, label: "Cheapest (Haiku)" },
    ...(claude?.models ?? []).map(model => ({ value: model.id, label: model.label, lead: <HarnessMark harness="claude" size={12} /> })),
  ];
  if (!searchOptions.some(option => option.value === searchModel)) {
    searchOptions.push({ value: searchModel, label: searchModel });
  }
  const deepOn = search?.deepSearch !== false;

  return <SettingsPage
    title={PAGES.composer.label}
    description={PAGES.composer.description}
  >
    <SettingsGroup anchor="inline-suggestions" label="Inline suggestions">
      {!draft
        ? <SkeletonRows label="Loading inline suggestions" rows={2} trailing framed={false} />
        : <>
            <SettingsRow
              label="Enabled"
              description="Ghost-text continuations of your draft, accepted with Tab. Your draft text is sent to the model only while this is on."
              saved={isFlashed("enabled")}
              control={<Switch
                label="Inline suggestions"
                checked={draft.enabled}
                disabled={busy}
                onChange={next => void persist({ ...draft, enabled: next }, "enabled")}
              />}
            />
            <SettingsRow
              anchor="suggestion-model"
              label="Suggestion model"
              description={draft.enabled ? "Kept separate from your chat model, because this one runs on every keystroke." : "Turn suggestions on to choose it. Kept separate from your chat model, because this one runs on every keystroke."}
              saved={isFlashed("model")}
              control={<Select
                label="Suggestion model"
                value={`${draft.provider}:${draft.model}`}
                disabled={busy || !draft.enabled}
                options={options.some(option => option.value === `${draft.provider}:${draft.model}`)
                  ? options
                  : [{ value: `${draft.provider}:${draft.model}`, label: `${draft.provider}:${draft.model}` }, ...options]}
                onChange={value => {
                  const separator = value.indexOf(":");
                  const provider = separator === -1 ? value : value.slice(0, separator);
                  const model = separator === -1 ? "" : value.slice(separator + 1);
                  void persist({ ...draft, provider, model }, "model");
                }}
              />}
            />
          </>}
    </SettingsGroup>
    <SettingsGroup label="Keyboard">
      <SettingsRow
        anchor="escape-to-stop"
        label="Stop with Esc"
        description="How many times to press Esc in the message box to stop the agent. The Stop button always takes one click."
        control={<Segmented
          label="Stop with Esc"
          value={escapeStop}
          options={[{ value: "confirm", label: "Press twice" }, { value: "stop", label: "Press once" }, { value: "ignore", label: "Do nothing" }]}
          onChange={setEscapeStop}
        />}
      />
    </SettingsGroup>
    <SettingsGroup anchor="search-deeper" label="Chat search" note="The sidebar search finds chats from what was said in them">
      {!search
        ? <SkeletonRows label="Loading chat search" rows={2} trailing framed={false} />
        : <>
            <SettingsRow
              label="Search deeper"
              description={claude?.available === false
                ? "Runs on Claude Code, which is unavailable right now. Search still works from the index."
                : "When the index is unsure, Enter asks a small Claude model to pick from short cards of your chats. It sees titles and snippets, never whole chats, and has no tools."}
              saved={isFlashed("deepSearch")}
              control={<Switch
                label="Search deeper"
                checked={deepOn}
                disabled={busy}
                onChange={next => void persistSearch({ ...search, deepSearch: next }, "deepSearch")}
              />}
            />
            <SettingsRow
              anchor="search-model"
              label="Search model"
              description="A search spends about one to two thousand tokens, so the smallest model is the default."
              saved={isFlashed("searchModel")}
              control={<Select
                label="Search model"
                value={searchModel}
                disabled={busy || !deepOn}
                options={searchOptions}
                onChange={value => void persistSearch({ ...search, model: value === DEFAULT_SEARCH_MODEL ? null : value }, "searchModel")}
              />}
            />
          </>}
    </SettingsGroup>
  </SettingsPage>;
}
