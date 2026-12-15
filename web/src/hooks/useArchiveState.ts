import { useCallback, useState } from "react";
import type { ArchiveInfo } from "../components/Sidebar";

export interface ArchiveStateApi {
  /** ctxId → состояние подготовки архива чата. */
  statuses: Record<string, ArchiveInfo>;
  setOne: (ctxId: string, info: ArchiveInfo) => void;
}

/** WP-13: состояние архивов вынесено из App. */
export function useArchiveState(): ArchiveStateApi {
  const [statuses, setStatuses] = useState<Record<string, ArchiveInfo>>({});

  const setOne = useCallback((ctxId: string, info: ArchiveInfo) => {
    setStatuses((s) => ({ ...s, [ctxId]: info }));
  }, []);

  return { statuses, setOne };
}