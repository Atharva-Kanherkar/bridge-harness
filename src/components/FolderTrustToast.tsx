import { useState } from "react";
import { FolderLock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { friendlyError } from "../errors";
import type { FolderQuestion } from "../folderTrust";
import { ToastCard, ToastGroup } from "./ToastCard";

/** "CLAUDE.md, .claude/settings.json and 2 more". */
export function listFiles(files: readonly string[]): string {
  if (files.length > 3) return `${files.slice(0, 2).join(", ")} and ${files.length - 2} more`;
  return files.length > 1 ? `${files.slice(0, -1).join(", ")} and ${files[files.length - 1]}` : files[0] ?? "";
}

/** Asks once per project folder whether Claude may load its own files. */
export function FolderTrustToast({ question, onAnswer, onDismiss }: {
  question: FolderQuestion;
  onAnswer: (trusted: boolean) => Promise<void>;
  onDismiss: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const name = question.folder.split("/").filter(Boolean).pop() ?? question.folder;
  const answer = async (trusted: boolean) => {
    setBusy(true);
    setError("");
    try {
      await onAnswer(trusted);
    } catch (caught) {
      setError(friendlyError(caught, "Couldn't save this choice."));
      setBusy(false);
    }
  };
  return <ToastGroup label="Folder trust">
    <ToastCard
      toastKey={question.folder}
      durationMs={null}
      onDismiss={onDismiss}
      icon={<FolderLock size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" />}
      body={<>
        <span className="block text-ui font-medium leading-snug text-foreground">Do you trust {name}?</span>
        <span className="mt-0.5 block text-meta text-muted-foreground">
          Until you do, Claude skips its {listFiles(question.files)}. Project files can run commands on this Mac.
        </span>
        {error && <span role="alert" className="mt-0.5 block text-meta text-destructive">{error}</span>}
      </>}
      footer={<div className="mt-2 flex items-center gap-3 text-meta font-medium">
        <Button variant="link" size="inline" disabled={busy} onClick={() => void answer(true)}>Trust folder</Button>
        <Button variant="link" size="inline" disabled={busy} onClick={() => void answer(false)}>Keep skipping</Button>
      </div>}
    />
  </ToastGroup>;
}
