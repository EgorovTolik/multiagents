import { useCallback, useEffect } from "react";

/** Текст confirm при уходе по умолчанию (как в AgentEditor/SkillsPage). */
const DEFAULT_CONFIRM_TEXT =
  "Есть несохранённые изменения.\nЕсли вы уйдёте сейчас, внесённые данные будут потеряны.\n\nПродолжить?";

export interface DirtyFormGuard {
  /**
   * Обёртка «уходящего» действия (назад/смена сущности): при unsaved-изменениях
   * спрашивает confirm и выполняет action только после согласия; при чистом
   * состоянии — сразу. Семантика 1-в-1 со старыми guardedAction на страницах.
   */
  guard: (action: () => void) => void;
}

/**
 * L10/WP-R2e: dirty-guard формы — общая замена трём копиям блоков
 * beforeunload+confirm (AgentEditor / SettingsPage / SkillsPage).
 * Поведение 1-в-1: beforeunload preventDefault + returnValue (нативный диалог
 * браузера при закрытии вкладки) и confirm на внутриаппликативном уходе.
 * Логика saved-state/anyDirty на страницах не трогается — хук принимает уже
 * вычисленный флаг `dirty`.
 */
export function useDirtyFormGuard(
  dirty: boolean,
  confirmText: string = DEFAULT_CONFIRM_TEXT
): DirtyFormGuard {
  // Защита при закрытии вкладки/окна (слушатель живёт только пока форма грязная).
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // returnValue — по нему Chrome/Safari показывают нативный диалог подтверждения.
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  // Confirm на уходе — та же семантика, что у старого guardedAction на страницах.
  const guard = useCallback(
    (action: () => void) => {
      if (dirty && !window.confirm(confirmText)) return;
      action();
    },
    [dirty, confirmText]
  );

  return { guard };
}
