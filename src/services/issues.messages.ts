import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    propertyRepeated: (key: string) => `Property '${key}' given more than once`,
    nothingToChange: 'Nothing to change',
    propertySetAndUnset: (key: string) => `Property '${key}' set and unset at the same time`,
    valueInAddAndRemove: (value: string, field: string) =>
      `'${value}' is in both add… and rm… (${field})`,
    notExpressibleAsOperation: 'This change cannot be expressed as an operation',
    editFileDirectly: 'edit the file directly and run backe commit',
    issueNotFound: (id: string) => `Issue '${id}' not found`,
    notADecision: (id: string) => `Issue '${id}' is not a decision (props.kind is not 'decision')`,
    decisionSettled: (id: string, state: string) => `Decision '${id}' is already ${state}`,
    decisionUnknownOption: (key: string, keys: string) =>
      `Unknown option '${key}'; choose one of: ${keys}`,
    decisionFixed: (id: string) =>
      `Decision '${id}' of the Backstube only takes its options, no own answer`,
    decisionNeedsAnswer: 'Give an option or --own <text>, not both and not neither',
    decisionNoOptions: (id: string) => `Decision '${id}' has no options; answer with --own <text>`,
    reasonEmpty: 'Reason is empty',
    invalidRef: (tail: string) => `Invalid ref '${tail}'`,
  },
  de: {
    propertyRepeated: (key: string) => `Property »${key}« mehrfach angegeben`,
    nothingToChange: 'Nichts zu ändern',
    propertySetAndUnset: (key: string) => `Property »${key}« gleichzeitig setzen und entfernen`,
    valueInAddAndRemove: (value: string, field: string) =>
      `»${value}« steht in add… und rm… (${field})`,
    notExpressibleAsOperation: 'Diese Änderung lässt sich nicht als Operation ausdrücken',
    editFileDirectly: 'Datei direkt bearbeiten und backe commit',
    issueNotFound: (id: string) => `Issue »${id}« nicht gefunden`,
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
    reasonEmpty: 'Begründung ist leer',
    invalidRef: (tail: string) => `Ungültiger Ref »${tail}«`,
  },
});
