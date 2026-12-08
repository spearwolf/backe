import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    answerComment: (label: string) => `Answer: ${label}`,
    notADecision: (id: string) => `Issue '${id}' is not a decision`,
    decisionSettled: (id: string, state: string) => `Decision '${id}' is already ${state}`,
    decisionUnknownOption: (key: string, keys: string) =>
      `Unknown option '${key}'; choose one of: ${keys}`,
    decisionFixed: (id: string) =>
      `Decision '${id}' of the Backstube only takes its options, no own answer`,
    decisionNeedsAnswer: 'Give an option or --own <text>, not both and not neither',
    decisionNoOptions: (id: string) => `Decision '${id}' has no options; answer with --own <text>`,
    decisionOwnNotAllowed: (id: string) =>
      `Decision '${id}' takes no own answer; choose one of its options`,
    decisionSingleChoice: (id: string) =>
      `Decision '${id}' takes exactly one option; several only with decision.multi`,
    decisionRepeatedOption: (key: string) => `Option '${key}' is given more than once`,
  },
  de: {
    answerComment: (label: string) => `Antwort: ${label}`,
    notADecision: (id: string) => `Issue »${id}« ist keine Entscheidung`,
    decisionSettled: (id: string, state: string) => `Entscheidung »${id}« ist schon ${state}`,
    decisionUnknownOption: (key: string, keys: string) =>
      `Unbekannte Option »${key}«; wähle eine von: ${keys}`,
    decisionFixed: (id: string) =>
      `Entscheidung »${id}« der Backstube nimmt nur ihre Optionen an, keine eigene Antwort`,
    decisionNeedsAnswer: 'Eine Option oder --own <text> angeben, nicht beides und nicht keins',
    decisionNoOptions: (id: string) =>
      `Entscheidung '${id}' hat keine Optionen; mit --own <text> antworten`,
    decisionOwnNotAllowed: (id: string) =>
      `Entscheidung »${id}« nimmt keine eigene Antwort; wähle eine ihrer Optionen`,
    decisionSingleChoice: (id: string) =>
      `Entscheidung »${id}« nimmt genau eine Option; mehrere nur mit decision.multi`,
    decisionRepeatedOption: (key: string) => `Option »${key}« ist mehrfach angegeben`,
  },
});
