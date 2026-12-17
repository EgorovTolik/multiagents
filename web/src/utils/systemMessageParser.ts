/**
 * Парсинг system-сообщений для визуального отображения (MessageRow).
 *
 * WP-G/L2: русские регулярки — хрупкий контракт форматирования серверных
 * system-сообщений («Передача: … → … — …», «❓ … задал вопрос пользователю: «…»»).
 * Протокол НЕ переписываем (зона сервера); регулярки вынесены сюда ИЗ MessageRow,
 * чтобы при смене формата правка была в одном месте.
 */

export interface ParsedSystemMessage {
  /** Верхняя строка-тип («Передача: X → Y», «❓ X задал вопрос…») или "" — нет разбора. */
  typePart: string;
  /** Отображаемый контент (может совпадать с исходным text). */
  contentPart: string;
}

export function parseSystemMessage(
  text: string,
  agentName: (id: string) => string
): ParsedSystemMessage {
  const fallback: ParsedSystemMessage = { typePart: "", contentPart: text };

  // Передачи между агентами: «Передача: <from> → <to> — <reason>»
  const handoffMatch = text.match(/^Передача:\s+(.+?)\s+→\s+(.+?)\s+—\s+(.*)$/);
  if (handoffMatch) {
    return {
      typePart: `Передача: ${agentName(handoffMatch[1])} → ${agentName(handoffMatch[2])}`,
      contentPart: handoffMatch[3],
    };
  }

  // Вопросы от агентов — ищем последнюю закрывающую кавычку
  const questionStartIdx = text.indexOf("задал вопрос пользователю:");
  if (questionStartIdx !== -1) {
    const agentMatch = text.match(/^❓\s+(.+?)\s+задал/);
    if (agentMatch) {
      let contentPart = text
        .substring(questionStartIdx + "задал вопрос пользователю:".length)
        .trim();
      // Извлекаем контент между первой « и последней »
      const quoteStart = text.indexOf("«", questionStartIdx);
      const quoteEnd = text.lastIndexOf("»");
      if (quoteStart !== -1 && quoteEnd !== -1 && quoteEnd > quoteStart) {
        contentPart = text.substring(quoteStart + 1, quoteEnd);
      }
      return {
        typePart: `❓ ${agentName(agentMatch[1])} задал вопрос пользователю`,
        contentPart,
      };
    }
  }

  return fallback;
}