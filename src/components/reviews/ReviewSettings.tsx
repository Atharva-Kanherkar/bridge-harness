import { useEffect, useState } from "react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { AdapterDescriptor } from "../../types";
import type { GithubRepository, ReviewerHarnessSettings, ReviewerSettings, ReviewJobSettings } from "../../protocol/generated/protocol";
import { NumberField, SavedFlash, SaveBar, Segmented, Select, SettingsBlockRow, SettingsGroup, SettingsRow, Switch, TextArea, TextButton, useSavedFlash } from "../settings/kit";
import { reviewHarnesses, type ReviewHarness } from "./reviewHarnesses";

const EFFORTS = ["low", "medium", "high", "xhigh"] as const;

/** The wire type leaves both fields optional (serde defaults); the form
 * always holds them. Every other field of the loaded record rides along
 * untouched, so a save never resets a setting this form does not show. */
type FormSettings = ReviewerSettings & { harnesses: NonNullable<ReviewerSettings["harnesses"]>; systemPrompt: string };
const normalize = (settings: ReviewerSettings): FormSettings => ({ ...settings, harnesses: settings.harnesses ?? {}, systemPrompt: settings.systemPrompt ?? "" });

/** The job settings with every field the form edits filled in. */
type JobForm = Required<Pick<ReviewJobSettings, "defaultHarnesses" | "fallbackHarnesses" | "maxConcurrentReviews" | "maxReviewWorktrees" | "postMode" | "secondOpinion" | "autoReview" | "autoReviewSelectedOnly" | "autoReviewRepositories" | "skipDraftPrs" | "incremental" | "handoff" | "hideRepeatDrops" | "followTasteRules">> & ReviewJobSettings;
const normalizeJobs = (settings: ReviewJobSettings): JobForm => ({
  ...settings,
  defaultHarnesses: settings.defaultHarnesses ?? [],
  fallbackHarnesses: settings.fallbackHarnesses ?? [],
  maxConcurrentReviews: settings.maxConcurrentReviews ?? 2,
  maxReviewWorktrees: settings.maxReviewWorktrees ?? 8,
  postMode: settings.postMode ?? "draft",
  secondOpinion: settings.secondOpinion ?? false,
  autoReview: settings.autoReview ?? "off",
  autoReviewSelectedOnly: settings.autoReviewSelectedOnly ?? false,
  autoReviewRepositories: settings.autoReviewRepositories ?? [],
  skipDraftPrs: settings.skipDraftPrs ?? true,
  incremental: settings.incremental ?? true,
  handoff: settings.handoff ?? "off",
  hideRepeatDrops: settings.hideRepeatDrops ?? true,
  followTasteRules: settings.followTasteRules ?? true,
});

const HANDOFF_TEXT: Record<JobForm["handoff"], string> = {
  off: "Reviews stay here and on GitHub.",
  drafted: "As soon as a review drafts, its findings go to the newest chat working on the pull request's branch, which starts on them. Nobody has triaged them yet, and the message says so.",
  posted: "When you post a review, what you posted (with your edits) goes to the newest chat working on the pull request's branch, which starts on them.",
};

const AUTO_REVIEW_TEXT: Record<JobForm["autoReview"], string> = {
  off: "Reviews start only when you ask from the GitHub pane.",
  mine: "Pull requests you opened are reviewed when they open or get new commits, two quiet minutes after the last push.",
  all: "Every open pull request is reviewed when it opens or gets new commits, two quiet minutes after the last push.",
};

/** `owner/name`, with the host in front when it is not github.com. */
const repositoryName = ({ host, owner, name }: GithubRepository) => `${host.toLowerCase() === "github.com" ? "" : `${host}/`}${owner}/${name}`;
/** GitHub names ignore case. */
const repositoryKey = (repository: GithubRepository) => repositoryName(repository).toLowerCase();

/** Which repositories auto-review watches: every one the person opened, or
 * only the ones listed here. */
function AutoReviewRepositories({ selectedOnly, picked, busy, saved, onSelectedOnly, onPicked }: {
  selectedOnly: boolean;
  picked: GithubRepository[];
  busy: boolean;
  saved: boolean;
  onSelectedOnly: (selectedOnly: boolean) => void;
  onPicked: (picked: GithubRepository[]) => void;
}) {
  const [known, setKnown] = useState<GithubRepository[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!selectedOnly) return;
    let active = true;
    void bridgeApi.listReviewRepositories()
      .then(result => { if (active) { setKnown(result.repositories); setError(undefined); } })
      .catch(cause => { if (active) setError(friendlyError(cause, "Couldn't load your repositories.")); });
    return () => { active = false; };
  }, [selectedOnly]);
  const pickedKeys = new Set(picked.map(repositoryKey));
  const choices = (known ?? []).filter(repository => !pickedKeys.has(repositoryKey(repository)));
  const add = (key: string) => {
    const repository = choices.find(choice => repositoryKey(choice) === key);
    if (repository) onPicked([...picked, repository]);
  };
  return <>
    <SettingsRow label="Auto-review repositories" saved={saved}
      description={selectedOnly ? "Only the repositories below are reviewed on their own." : "Every repository you have opened in the GitHub pane or reviewed before."}
      control={<Segmented label="Auto-review repositories" disabled={busy} value={selectedOnly ? "selected" : "all"} onChange={value => onSelectedOnly(value === "selected")} options={[{ value: "all", label: "All I open" }, { value: "selected", label: "Only selected" }]} />} />
    {selectedOnly && <>
      {picked.map(repository => <SettingsRow key={repositoryKey(repository)} indent label={repositoryName(repository)}
        control={<TextButton tone="destructive" disabled={busy} ariaLabel={`Remove ${repositoryName(repository)}`} onClick={() => onPicked(picked.filter(other => other !== repository))}>Remove</TextButton>} />)}
      <SettingsRow indent label="Add a repository"
        description={error ? <span role="alert" className="text-destructive">{error}</span>
          : picked.length === 0 ? "None selected yet, so no pull request is reviewed on its own."
          : known && choices.length === 0 ? "Every GitHub repository in your projects is selected."
          : "From the projects you have in Bridge."}
        control={<Select label="Add a repository" width="w-72" disabled={busy || choices.length === 0} value="" placeholder={known || error ? "Choose a repository" : "Loading"} onChange={add} options={choices.map(repository => ({ value: repositoryKey(repository), label: repositoryName(repository) }))} />} />
    </>}
  </>;
}

/** Every harness that can review now (any connected one, ACP agents too),
 *  plus a stored pick that cannot, marked so it does not vanish. */
const harnessOptions = (choices: readonly ReviewHarness[], exclude: string[], none: string) => [
  { value: "", label: none },
  ...choices.filter(harness => !exclude.includes(harness.id)).map(harness => ({ value: harness.id, label: harness.available ? harness.label : `${harness.label} (unavailable)` })),
];

/** How review jobs run: when they post, on which harnesses, and how many at
 * once. Every behaviour here is opt-in and says what it does. */
function ReviewJobSettingsGroup({ adapters }: { adapters: AdapterDescriptor[] }) {
  const [stored, setStored] = useState<JobForm>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [isFlashed, flash] = useSavedFlash();
  useEffect(() => {
    let active = true;
    void bridgeApi.getReviewJobSettings()
      .then(result => { if (active) setStored(normalizeJobs(result)); })
      .catch(cause => { if (active) setError(friendlyError(cause, "Couldn't load the review settings.")); });
    return () => { active = false; };
  }, []);
  const save = async (patch: Partial<JobForm>, key: string) => {
    if (!stored) return;
    setBusy(true); setError(undefined);
    try {
      setStored(normalizeJobs(await bridgeApi.saveReviewJobSettings({ ...stored, ...patch })));
      flash(key);
    } catch (cause) { setError(friendlyError(cause, "Couldn't save the review settings.")); }
    finally { setBusy(false); }
  };
  if (error && !stored) return <p role="alert" className="text-ui text-destructive">{error}</p>;
  if (!stored) return <SkeletonRows label="Loading review job settings" rows={4} trailing />;
  const [first = "", second = ""] = stored.defaultHarnesses;
  const [fallbackFirst = "", fallbackSecond = ""] = stored.fallbackHarnesses;
  const defaults = (next: string[]) => next.filter(Boolean);
  const choices = reviewHarnesses(adapters, [...stored.defaultHarnesses, ...stored.fallbackHarnesses]);
  return <SettingsGroup anchor="review-jobs" label="Review jobs" note="How a review runs once you start it from the GitHub pane. Nothing here posts on its own unless you turn on Post automatically.">
    {error && <p role="alert" className="px-1 text-ui text-destructive">{error}</p>}
    <SettingsRow label="When a review finishes" saved={isFlashed("postMode")}
      description={stored.postMode === "auto" ? "Bridge posts every finding as one comment review as soon as the reviewer is done." : "Findings wait in the pane: keep, drop or edit them, then post."}
      control={<Segmented label="When a review finishes" disabled={busy} value={stored.postMode} onChange={postMode => void save({ postMode }, "postMode")} options={[{ value: "draft", label: "Draft first" }, { value: "auto", label: "Post automatically" }]} />} />
    <SettingsRow label="Auto-review" saved={isFlashed("autoReview")}
      description={AUTO_REVIEW_TEXT[stored.autoReview]}
      control={<Segmented label="Auto-review" disabled={busy} value={stored.autoReview} onChange={autoReview => void save({ autoReview }, "autoReview")} options={[{ value: "off", label: "Off" }, { value: "mine", label: "My PRs" }, { value: "all", label: "All PRs" }]} />} />
    <AutoReviewRepositories selectedOnly={stored.autoReviewSelectedOnly} picked={stored.autoReviewRepositories} busy={busy} saved={isFlashed("autoReviewRepositories")}
      onSelectedOnly={autoReviewSelectedOnly => void save({ autoReviewSelectedOnly }, "autoReviewRepositories")}
      onPicked={autoReviewRepositories => void save({ autoReviewRepositories }, "autoReviewRepositories")} />
    <SettingsRow label="Skip draft PRs" saved={isFlashed("skipDraftPrs")}
      description={stored.autoReview === "off" ? "Applies once auto-review is on." : stored.skipDraftPrs ? "A draft is reviewed once it is marked ready for review." : "Drafts are reviewed like any other pull request."}
      control={<Switch label="Skip draft PRs" disabled={busy || stored.autoReview === "off"} checked={stored.skipDraftPrs} onChange={skipDraftPrs => void save({ skipDraftPrs }, "skipDraftPrs")} />} />
    <SettingsRow label="Remember earlier reviews" saved={isFlashed("incremental")}
      description={stored.incremental ? "A later review looks at the commits since the last posted review, remembers what was kept, dropped or resolved, and does not repeat it. Claude and Codex continue the same review session." : "Every review looks at the whole pull request."}
      control={<Switch label="Remember earlier reviews" disabled={busy} checked={stored.incremental} onChange={incremental => void save({ incremental }, "incremental")} />} />
    <SettingsRow label="Hide findings you keep dropping" saved={isFlashed("hideRepeatDrops")}
      description={stored.hideRepeatDrops ? "A finding like ones you dropped at least three times on two pull requests arrives hidden, with the reason, one click from coming back. It never posts unless you keep it, and critical or security findings are never hidden." : "Every finding shows in the draft."}
      control={<Switch label="Hide findings you keep dropping" disabled={busy} checked={stored.hideRepeatDrops} onChange={hideRepeatDrops => void save({ hideRepeatDrops }, "hideRepeatDrops")} />} />
    <SettingsRow label="Follow your taste rules" saved={isFlashed("followTasteRules")}
      description={stored.followTasteRules ? "The reviewer gets the rules you approved for the repository (Memory, Taste) and says which shaped a finding." : "The reviewer works without your taste rules."}
      control={<Switch label="Follow your taste rules" disabled={busy} checked={stored.followTasteRules} onChange={followTasteRules => void save({ followTasteRules }, "followTasteRules")} />} />
    <SettingsRow label="Send to the chat that wrote it" saved={isFlashed("handoff")}
      description={`${HANDOFF_TEXT[stored.handoff]}${stored.handoff === "off" ? "" : " At most three reviews of a pull request go to its chat in a day."}`}
      control={<Segmented label="Send reviews to the chat that wrote the pull request" disabled={busy} value={stored.handoff} onChange={handoff => void save({ handoff }, "handoff")} options={[{ value: "off", label: "Off" }, { value: "drafted", label: "When drafted" }, { value: "posted", label: "When posted" }]} />} />
    <SettingsRow label="Second opinion" saved={isFlashed("secondOpinion")}
      description="Default and automatic reviews run on the two harnesses you pick under Default reviewer, any two that can review. Findings both of them report are marked Both reviewers. Any single review can still ask for a second opinion from the Review menu."
      control={<Switch label="Second opinion" disabled={busy} checked={stored.secondOpinion} onChange={secondOpinion => void save(secondOpinion ? { secondOpinion } : { secondOpinion, defaultHarnesses: defaults([first]) }, "secondOpinion")} />} />
    <SettingsRow label="Default reviewer" saved={isFlashed("default")}
      description="Used when a review is started without picking a harness. Lists every connected harness that can review, ACP agents included. Automatic takes the first available of Claude, Codex and OpenCode."
      control={<div className="flex flex-wrap items-center justify-end gap-2">
        <Select label="Default reviewer" disabled={busy} value={first} onChange={value => void save({ defaultHarnesses: defaults([value, value === second ? "" : second]) }, "default")} options={harnessOptions(choices, [], "Automatic")} />
        {stored.secondOpinion && first && <Select label="Second reviewer" disabled={busy} value={second} onChange={value => void save({ defaultHarnesses: defaults([first, value]) }, "default")} options={harnessOptions(choices, [first], "No second reviewer")} />}
      </div>} />
    <SettingsRow label="Fallback reviewers" saved={isFlashed("fallback")}
      description="When a harness cannot review (signed out, out of usage, crashed), the review moves to these, in this order."
      control={<div className="flex flex-wrap items-center justify-end gap-2">
        <Select label="First fallback" disabled={busy} value={fallbackFirst} onChange={value => void save({ fallbackHarnesses: defaults([value, value === fallbackSecond ? "" : fallbackSecond]) }, "fallback")} options={harnessOptions(choices, [], "No fallback")} />
        {fallbackFirst && <Select label="Then" disabled={busy} value={fallbackSecond} onChange={value => void save({ fallbackHarnesses: defaults([fallbackFirst, value]) }, "fallback")} options={harnessOptions(choices, [fallbackFirst], "Nothing after")} />}
      </div>} />
    <SettingsRow label="Reviews at once" saved={isFlashed("concurrency")}
      description="How many reviews run at the same time, 1 to 4. Others wait in the queue."
      control={<NumberField label="Reviews at once" disabled={busy} min={1} max={4} value={stored.maxConcurrentReviews} onChange={maxConcurrentReviews => void save({ maxConcurrentReviews }, "concurrency")} />} />
    <SettingsRow label="Review checkouts" saved={isFlashed("worktrees")}
      description="How many PR checkouts reviews may keep on disk at once, 1 to 32. A review waits while they are all in use."
      control={<NumberField label="Review checkouts" disabled={busy} min={1} max={32} value={stored.maxReviewWorktrees} onChange={maxReviewWorktrees => void save({ maxReviewWorktrees }, "worktrees")} />} />
  </SettingsGroup>;
}

/** The Reviews app's Settings: each reviewer's model and effort, how review
 * jobs run, and the reviewer instructions. Global rather than per workspace:
 * they are preferences about the reviewer, not about a repository. An empty
 * model or effort falls through to the Reviewer model profile, then the
 * harness default. */
export function ReviewSettings({ adapters }: { adapters: AdapterDescriptor[] }) {
  // `stored` is what the host kept; `prompt` is the unsaved instructions text.
  // A select writes the stored record with its harness entry replaced, so a
  // half-written prompt never rides along with it.
  const [stored, setStored] = useState<FormSettings>();
  const [prompt, setPrompt] = useState<string>();
  const [defaultPrompt, setDefaultPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [isFlashed, flash] = useSavedFlash();
  useEffect(() => {
    let active = true;
    void bridgeApi.reviewerSettings()
      .then(result => { if (active) { setStored(normalize(result.settings)); setDefaultPrompt(result.defaultSystemPrompt); } })
      .catch(cause => { if (active) setError(friendlyError(cause, "Couldn't load the reviewer settings.")); });
    return () => { active = false; };
  }, []);
  const save = async (next: FormSettings, key: string) => {
    setBusy(true); setError(undefined);
    try {
      const result = await bridgeApi.saveReviewerSettings(next);
      setStored(normalize(result.settings)); setDefaultPrompt(result.defaultSystemPrompt);
      flash(key);
      return true;
    } catch (cause) { setError(friendlyError(cause, "Couldn't save the reviewer settings.")); return false; }
    finally { setBusy(false); }
  };
  const changeHarness = (id: string, patch: Partial<ReviewerHarnessSettings>, key: string) => {
    if (!stored) return;
    void save({ ...stored, harnesses: { ...stored.harnesses, [id]: { model: null, effort: null, ...stored.harnesses[id], ...patch } } }, key);
  };
  if (error && !stored) return <p role="alert" className="text-ui text-destructive">{error}</p>;
  if (!stored) return <SkeletonRows label="Loading reviewer settings" rows={3} trailing />;
  const draftPrompt = prompt ?? stored.systemPrompt;
  const reviewers = reviewHarnesses(adapters, Object.keys(stored.harnesses));
  return <div data-reviewer-settings className="space-y-6">
    {error && <p role="alert" className="text-ui text-destructive">{error}</p>}
    <SettingsGroup anchor="reviewer" label="Reviewers" note="Every connected harness that can review, ACP agents included, with the model and effort it reviews with. Every review on that harness uses them, whether you start it from the GitHub pane or it starts on its own. A blank model or effort falls back to the Reviewer model profile, then the harness default.">
      {reviewers.length === 0 && <p className="px-1 py-2 text-ui text-muted-foreground">No harness can review right now. Sign in to one, or add an agent in Settings.</p>}
      {reviewers.map(harness => {
        const adapter = adapters.find(item => item.id === harness.id);
        const entry = stored.harnesses[harness.id] ?? { model: null, effort: null };
        const models = adapter?.models ?? [];
        // A stored model the catalog no longer lists stays selectable rather
        // than silently vanishing from the control.
        const options = [{ value: "", label: "Harness default" }, ...models.map(model => ({ value: model.id, label: model.label }))];
        if (entry.model && !models.some(model => model.id === entry.model)) options.push({ value: entry.model, label: `${entry.model} (not in catalog)` });
        return <SettingsRow key={harness.id} label={harness.label} saved={isFlashed(harness.id)} description={harness.available ? undefined : "Unavailable right now"} control={<div className="flex flex-wrap items-center justify-end gap-2">
          <Select label={`${harness.label} reviewer model`} disabled={busy} value={entry.model ?? ""} onChange={value => changeHarness(harness.id, { model: value || null }, harness.id)} options={options} />
          <Select label={`${harness.label} reviewer effort`} disabled={busy} width="w-36" value={entry.effort ?? ""} onChange={value => changeHarness(harness.id, { effort: (value || null) as ReviewerHarnessSettings["effort"] }, harness.id)} options={[{ value: "", label: "Profile default" }, ...EFFORTS.map(effort => ({ value: effort, label: effort }))]} />
        </div>} />;
      })}
    </SettingsGroup>
    <ReviewJobSettingsGroup adapters={adapters} />
    <SettingsGroup label="Reviewer instructions" note="Leave empty to use Bridge's default review instructions, shown as the placeholder. {number} expands to the pull request number. The reviewer reads the PR offline and never touches GitHub: Bridge posts one comment review, and never approves, merges or closes.">
      <SettingsBlockRow action={<span className="flex items-center gap-2">{isFlashed("prompt") && <SavedFlash />}<TextButton disabled={busy || draftPrompt === ""} onClick={() => setPrompt("")}>Use default</TextButton></span>}>
        <TextArea label="Reviewer instructions" disabled={busy} value={draftPrompt} placeholder={defaultPrompt} rows={6} onChange={setPrompt} />
      </SettingsBlockRow>
    </SettingsGroup>
    <SaveBar
      dirty={prompt !== undefined && prompt !== stored.systemPrompt}
      saving={busy}
      label="Unsaved reviewer instructions"
      onDiscard={() => setPrompt(undefined)}
      onSave={() => void save({ ...stored, systemPrompt: draftPrompt }, "prompt").then(ok => { if (ok) setPrompt(undefined); })}
    />
  </div>;
}
