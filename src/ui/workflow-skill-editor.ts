import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { callServerJson, type createStudioApp } from "./rpc.js";

type StudioApp = ReturnType<typeof createStudioApp>;
type SkillFile = {
  app: StudioApp;
  visit: string;
  workflowId: string;
  relPath: string;
  readOnly: boolean;
  read: AbortController;
};
type SkillDraft = {
  file: SkillFile;
  content: string;
  loaded: boolean;
  saving: boolean;
};

export function useWorkflowSkillEditor(
  visit: string,
  appRef: { current: StudioApp | null },
  onStatus: (message: string) => void,
  messages: { saved: (path: string) => string; missingReadback: string },
) {
  const [draft, setDraft] = useState<SkillDraft>();
  const active = useRef<SkillDraft>();
  const currentVisit = useRef(visit);
  currentVisit.current = visit;

  const publish = (next?: SkillDraft) => {
    active.current = next;
    setDraft(next);
  };
  const close = () => {
    active.current?.file.read.abort();
    publish();
  };
  const owns = (file: SkillFile) => appRef.current === file.app &&
    file.visit === currentVisit.current && active.current?.file === file;

  useLayoutEffect(() => {
    const old = active.current;
    if (old && old.file.visit !== visit) close();
  }, [visit]);
  useLayoutEffect(() => () => {
    active.current?.file.read.abort();
    active.current = undefined;
  }, []);

  const open = async (workflowId: string, relPath: string, readOnly: boolean) => {
    const app = appRef.current;
    if (!app || !visit || visit !== currentVisit.current) return;
    active.current?.file.read.abort();
    const file: SkillFile = { app, visit, workflowId, relPath, readOnly, read: new AbortController() };
    publish({ file, content: "", loaded: false, saving: false });
    try {
      const reply = await callServerJson<{ content?: unknown }>(
        app, "comfyui_ui_workflow_action", { action: "read_skill", workflowId, relPath }, file.read.signal,
      );
      if (!owns(file)) return;
      if (typeof reply.content !== "string") throw Error(messages.missingReadback);
      publish({ file, content: reply.content, loaded: true, saving: false });
    } catch (error) {
      if (owns(file) && !file.read.signal.aborted) onStatus(error instanceof Error ? error.message : String(error));
    }
  };
  const edit = (content: string) => {
    const current = active.current;
    if (current && owns(current.file) && current.loaded && !current.file.readOnly && !current.saving)
      publish({ ...current, content });
  };
  const save = async () => {
    const current = active.current;
    if (!current || !owns(current.file) || !current.loaded || current.file.readOnly || current.saving) return;
    const { file, content } = current;
    const writing = { ...current, saving: true };
    publish(writing);
    try {
      // If queued at the concurrency cap, navigation may retire this approval
      // before it reaches the host. Already-dispatched writes are not undone.
      const reply = await callServerJson<{ ok?: unknown }>(
        file.app, "comfyui_ui_workflow_action",
        { action: "save_skill", workflowId: file.workflowId, relPath: file.relPath, content },
        undefined, () => {
          if (!owns(file) || active.current !== writing) throw Error("Retired workflow Skill save.");
        },
      );
      if (!owns(file)) return;
      if (reply.ok !== true) throw Error(messages.missingReadback);
      onStatus(messages.saved(file.relPath));
    } catch (error) {
      if (owns(file)) onStatus(error instanceof Error ? error.message : String(error));
    } finally {
      if (owns(file) && active.current === writing) publish(current);
    }
  };
  return { draft: draft?.file.visit === visit ? draft : undefined, open, close, edit, save };
}
