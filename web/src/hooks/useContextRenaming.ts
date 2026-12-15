import { useCallback, useState } from "react";

export interface ContextRenamingApi {
  /** ctxId контекста в режиме переименования (или null). */
  renamingCtx: string | null;
  renameValue: string;
  setRenameValue: (v: string) => void;
  startRename: (ctxId: string, currentName: string) => void;
  cancel: () => void;
}

/** WP-13: состояние inline-переименования чата вынесено из App. */
export function useContextRenaming(): ContextRenamingApi {
  const [renamingCtx, setRenamingCtx] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const startRename = useCallback((ctxId: string, currentName: string) => {
    setRenamingCtx(ctxId);
    setRenameValue(currentName);
  }, []);

  const cancel = useCallback(() => setRenamingCtx(null), []);

  return { renamingCtx, renameValue, setRenameValue, startRename, cancel };
}