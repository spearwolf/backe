import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    pathMissing: (path: string) => `${path} does not exist`,
    noCloneNoUrl: (path: string) => `${path} is not inside a git clone, and no --url was given`,
    noCloneNoUrlHint: 'backe repo add <path> in a clone, or backe repo add --url <url>',
  },
  de: {
    pathMissing: (path: string) => `${path} existiert nicht`,
    noCloneNoUrl: (path: string) => `${path} liegt in keinem Git-Clone, und --url fehlt`,
    noCloneNoUrlHint: 'backe repo add <pfad> in einem Clone, oder backe repo add --url <url>',
  },
});
