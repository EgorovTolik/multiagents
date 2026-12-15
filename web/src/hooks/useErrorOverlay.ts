import { useCallback, useEffect, useRef, useState } from "react";

export interface ErrorOverlayApi {
  errors: { id: number; text: string }[];
  /** Добавить ошибку с автоскрытием через timeoutMs (по умолчанию 5с). */
  push: (text: string) => void;
}

/**
 * WP-13: глобальный оверлей ошибок WS вынесен из App.
 * Уникальные id + Map активных таймеров (стиль Toast.tsx), чтобы удалять
 * конкретную ошибку, а не «плывущий» первый элемент.
 */
export function useErrorOverlay(timeoutMs = 5000): ErrorOverlayApi {
  const [errors, setErrors] = useState<{ id: number; text: string }[]>([]);
  const seqRef = useRef(0);
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    };
  }, []);

  const push = useCallback(
    (text: string) => {
      const errId = ++seqRef.current;
      setErrors((e) => [...e, { id: errId, text }]);
      const timer = setTimeout(() => {
        timersRef.current.delete(errId);
        setErrors((e) => e.filter((x) => x.id !== errId));
      }, timeoutMs);
      timersRef.current.set(errId, timer);
    },
    [timeoutMs]
  );

  return { errors, push };
}