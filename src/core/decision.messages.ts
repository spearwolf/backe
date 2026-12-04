import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    answerComment: (label: string) => `Answer: ${label}`,
    notADecision: (id: string) => `Issue '${id}' is not a decision (props.kind is not 'decision')`,
    decisionSettled: (id: string, state: string) => `Decision '${id}' is already ${state}`,
    decisionUnknownOption: (key: string, keys: string) =>
      `Unknown option '${key}'; choose one of: ${keys}`,
    decisionFixed: (id: string) =>
      `Decision '${id}' of the Backstube only takes its options, no own answer`,
    decisionNeedsAnswer: 'Give an option or --own <text>, not both and not neither',
    decisionNoOptions: (id: string) => `Decision '${id}' has no options; answer with --own <text>`,
  },
  de: {
    answerComment: (label: string) => `Antwort: ${label}`,
    notADecision: (id: string) =>
      `Issue »${id}« ist keine Entscheidung (props.kind ist nicht »decision«)`,
    decisionSettled: (id: string, state: string) => `Entscheidung »${id}« ist schon ${state}`,
    decisionUnknownOption: (key: string, keys: string) =>
      `Unbekannte Option »${key}«; wähle eine von: ${keys}`,
    decisionFixed: (id: string) =>
      `Entscheidung »${id}« der Backstube nimmt nur ihre Optionen an, keine eigene Antwort`,
    decisionNeedsAnswer: 'Eine Option oder --own <text> angeben, nicht beides und nicht keins',
    decisionNoOptions: (id: string) =>
      `Entscheidung '${id}' hat keine Optionen; mit --own <text> antworten`,
  },
});
